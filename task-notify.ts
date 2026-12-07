// pi-task-notify — wake an idle pi session when an external task finishes.
//
// Two signals, same effect (a "[task-notify] ..." user message that starts a turn):
//   1. POST http://127.0.0.1:<port>/notify?token=<t> with a text body
//   2. Drop a file into the session's spool dir (done*.json = {label, note})
//
// Plus a live "waiting on" widget (ctx.ui.setWidget); notify_url({label}) registers a task and
// task_track updates/inspects it; webhook wakes auto-complete matching labels.
//
// Core (startNotifier/formatSignal/formatFileSignal/parseWake) has zero pi
// imports so test.ts can run it standalone; pi glue lives in the default export.

import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { createServer, type RequestListener, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const PREFIX = "[task-notify]";
const BODY_CAP = 2048;
const BASE_PORT = 7799;
const PORT_TRIES = 50;
const STATE_ROOT = join(homedir(), ".local", "state", "pi-notify");
const WIDGET_ID = "task-notify";
const DONE_TTL_MS = 60_000; // finished entries linger in the widget for a minute
const TICK_MS = 120; // spinner cadence
const SPIN_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const STALE_RESTORE_MS = 24 * 60 * 60 * 1000;
type TaskStatus = "waiting" | "done" | "failed";

export interface TrackedTask {
  label: string;
  status: TaskStatus;
  startedAt: number;
  note?: string;
}

/** Waiting tasks unconfirmed for over a day restore as failed — the watcher is almost certainly gone. */
export function restoredTask(t: TrackedTask, now: number): TrackedTask {
  if (t.status !== "waiting" || now - t.startedAt < STALE_RESTORE_MS) return t;
  return { ...t, status: "failed", note: "stale: never confirmed (>24h) — check the task's log if still relevant" };
}

export interface Notifier {
  /** Full webhook URL including the session token. */
  webhook: string;
  /** Drop a file here to signal completion without HTTP. */
  spoolDir: string;
  /** Durable per-session dir (token/port/tasks.json) — survives /reload and restart. */
  durableDir: string;
  close(): Promise<void>;
}

export function formatFileSignal(raw: string, filename?: string): string {
  if (filename?.endsWith(".json")) {
    try {
      const { label, note } = JSON.parse(raw.trim() || "{}") as { label?: string; note?: string };
      const text = [label, note].filter(Boolean).join(": ");
      if (text) return `${PREFIX} ${text}`;
    } catch {
      // unparseable json → fall through to filename signal
    }
    return `${PREFIX} ${filename}`;
  }
  const body = raw.trim();
  if (body) return `${PREFIX} ${body.slice(0, BODY_CAP)}`;
  return `${PREFIX} ${filename ?? "task done"}`;
}

/** Pull "<label>, exit=N" out of a "[task-notify] ..." wake message. */
export function parseWake(prompt: string): { label: string; exit: number } | null {
  const m = /^\[task-notify\]\s*(.+)/.exec(prompt);
  if (!m) return null;
  const body = m[1].trim();
  const ex = /exit[=\s]+(\d+)/.exec(body);
  const label = body.split(/[,:]/)[0].trim();
  if (!label) return null;
  return { label, exit: ex ? Number.parseInt(ex[1], 10) : 0 };
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

export type Fg = (role: "accent" | "muted" | "dim" | "success" | "error", text: string) => string;

/** Widget lines with theme roles applied — pure so test.ts can check the hierarchy. */
export function widgetLines(fg: Fg, all: TrackedTask[], frame: number, now: number): string[] {
  const spin = SPIN_FRAMES[frame % SPIN_FRAMES.length];
  const lines: string[] = [];
  const waiting = all.filter((t) => t.status === "waiting");
  const finished = all.filter((t) => t.status !== "waiting");
  if (waiting.length > 0) {
    lines.push(`${fg("accent", spin)} ${fg("muted", "waiting on")} ${fg("accent", String(waiting.length))}`);
    for (const t of waiting) {
      const dur = fg("dim", fmtDuration(now - t.startedAt));
      const note = t.note ? ` ${fg("dim", `— ${t.note}`)}` : "";
      lines.push(`  ${fg("accent", spin)} ${t.label}  ${dur}${note}`);
    }
  }
  for (const t of finished) {
    const mark = t.status === "done" ? fg("success", "✓") : fg("error", "✗");
    lines.push(`${mark} ${t.label} ${fg("dim", `(${t.note ?? t.status})`)}`);
  }
  return lines;
}

/** Rebuilds its string on render, like pi's internal ThemedText — survives theme switches. */
class LiveText extends Text {
  private build: () => string;
  private stale = true;
  constructor(build: () => string) {
    super("", 0, 0);
    this.build = build;
  }
  override invalidate() {
    super.invalidate();
    this.stale = true;
  }
  override render(width: number): readonly string[] {
    if (this.stale) {
      this.stale = false;
      this.setText(this.build());
    }
    return super.render(width);
  }
}
/**
 * Block foreground sleep-poll commands while a wake is armed (agent-side discipline the model lacks).
 * Returns the block reason, or null to allow.
 */
export function shouldBlockPoll(cmd: string, waitingLabels: string[]): string | null {
  if (waitingLabels.length === 0) return null;
  if (!/\bsleep\s+\d+/.test(cmd)) return null;
  if (cmd.includes("TASKNOTIFY_ALLOW")) return null; // escape hatch
  // Backgrounding a watcher (nohup / trailing &) is the CORRECT pattern — allow it.
  // Strip && and fd-redirects so `2>&1` / `&& echo` don't read as backgrounding.
  const bare = cmd.replace(/&&/g, " ").replace(/\d*>&\S*/g, " ");
  if (/nohup/.test(cmd) || /(^|\s)&(\s|$)/.test(bare)) return null;
  return (
    `task-notify: wake armed for ${waitingLabels.map((l) => `'${l}'`).join(", ")} — polling is what task-notify replaces. ` +
    "Do NOT sleep/check; END YOUR TURN now, the wake message will start your next turn. " +
    "(If this sleep is genuinely unrelated to tracked tasks, prefix the command with TASKNOTIFY_ALLOW=1.)"
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function listenOnce(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onErr = (err: Error) => {
      server.off("listening", onUp);
      reject(err);
    };
    const onUp = () => {
      server.off("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onUp);
    server.listen(port, "127.0.0.1");
  });
}

export interface NotifierHandlers {
  /** A completion signal — injected as a "[task-notify] ..." user message. */
  wake(text: string): void;
  /** A progress signal — updates the widget note only, never wakes the agent. */
  progress(label: string, note: string): void;
}

export async function startNotifier(
  sessionLabel: string,
  handlers: NotifierHandlers,
): Promise<Notifier> {
  // Durable dir survives /reload and restart: same token + preferred port, so an
  // already-running watcher's curl lands on the NEW extension instance.
  const durableDir = join(STATE_ROOT, sessionLabel);
  const dir = join(durableDir, `runtime-${process.pid}`);
  const spoolDir = join(dir, "spool");
  await mkdir(spoolDir, { recursive: true });
  const tokenFile = join(durableDir, "token");
  let token = "";
  try {
    token = (await readFile(tokenFile, "utf8")).trim();
  } catch {}
  if (!token) {
    token = randomBytes(8).toString("hex");
    await writeFile(tokenFile, token);
  }

  const drain = async (filename: string) => {
    const file = join(spoolDir, filename);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      await sleep(100); // writer may still be mid-write
      try {
        raw = await readFile(file, "utf8");
      } catch {
        return; // vanished before we could read it
      }
    }
    await unlink(file).catch(() => {});
    if (filename.startsWith("progress")) {
      // progress*.json = {label, note} — widget-only update, no wake
      try {
        const { label, note } = JSON.parse(raw.trim() || "{}") as { label?: string; note?: string };
        if (label) {
          handlers.progress(label, note ?? "");
          return;
        }
      } catch {}
      return; // unparseable progress file — ignore, never wake on it
    }
    handlers.wake(formatFileSignal(raw, filename));
  };
  const watcher = watch(spoolDir, (_event, filename) => {
    if (filename && !filename.startsWith(".")) void drain(filename);
  });
  // A concurrent session shutdown may delete our dir; degrade quietly to webhook-only.
  watcher.on("error", () => {});

  const handler: RequestListener = (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/notify" && url.pathname !== "/progress") {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.get("token") !== token) {
      res.writeHead(404).end();
      return;
    }
    const isProgress = url.pathname === "/progress";
    if (!isProgress && req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      if (body.length < BODY_CAP) body += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (isProgress) {
        // POST body or ?note= — widget-only note update, never wakes the agent
        const label = (url.searchParams.get("label") ?? "").trim();
        if (!label) {
          res.writeHead(400, { "Content-Type": "text/plain" }).end("missing label param");
          return;
        }
        const note = (body.trim() || url.searchParams.get("note") || "").slice(0, BODY_CAP);
        handlers.progress(label, note);
        res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
        return;
      }
      const text = body.trim();
      if (!text) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end("empty body");
        return;
      }
      handlers.wake(`${PREFIX} ${text.slice(0, BODY_CAP)}`);
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
    });
  };
  const server = createServer(handler);
  const portFile = join(durableDir, "port");
  let savedPort = 0;
  try {
    savedPort = Number.parseInt((await readFile(portFile, "utf8")).trim(), 10) || 0;
  } catch {}
  const candidates = [...new Set([savedPort, ...Array.from({ length: PORT_TRIES }, (_, i) => BASE_PORT + i)])]
    .filter((p) => p > 0);
  let port = 0;
  for (const p of candidates) {
    try {
      await listenOnce(server, p);
      port = p;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
  }
  if (!port) throw new Error(`pi-task-notify: no free port near ${BASE_PORT}`);
  await writeFile(portFile, String(port));

  const close = async () => {
    watcher.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true }); // runtime only — durable (token/port/tasks) persists for restart
  };

  return { webhook: `http://127.0.0.1:${port}/notify?token=${token}`, spoolDir, durableDir, close };
}

export default async function taskNotify(pi: ExtensionAPI) {
  const { Type } = await import("@sinclair/typebox"); // aliased to pi's bundled typebox
  let current: Notifier | null = null;
  let ui: ExtensionContext["ui"] | null = null;
  let tick: ReturnType<typeof setInterval> | null = null;
  const tasks = new Map<string, TrackedTask>();

  let widgetShown = false;
  let frame = 0;
  let widgetText: LiveText | null = null;
  let tuiRef: TUI | null = null;
  const render = () => {
    try {
      if (!ui) return;
      if (tasks.size === 0) {
        if (widgetShown) {
          ui.setWidget(WIDGET_ID, undefined);
          widgetShown = false;
          widgetText = null;
        }
        return;
      }
      if (!widgetShown) {
        // Theme-aware component: rebuilt from live state on every render, so the spinner
        // animates and theme switches restyle it without re-registering the widget.
        ui.setWidget(WIDGET_ID, (tui, theme) => {
          tuiRef = tui;
          const fg: Fg = (role, text) => theme.fg(role, text);
          widgetText = new LiveText(
            () => widgetLines(fg, [...tasks.values()], frame, Date.now()).join("\n"),
          );
          return widgetText;
        });
        widgetShown = true;
        return;
      }
      widgetText?.invalidate();
      tuiRef?.requestRender();
    } catch {
      // ui gone (session shutting down); next render is guarded the same way
    }
  };

  /** Persist tracker to the durable dir so /reload and restart restore waiting tasks. */
  const persist = () => {
    if (!current) return;
    const file = join(current.durableDir, "tasks.json");
    const all = [...tasks.values()];
    if (all.length === 0) rm(file, { force: true }).catch(() => {});
    else writeFile(file, JSON.stringify(all, null, 2)).catch(() => {});
  };

  const applyProgress = (label: string, note: string) => {
    const existing = tasks.get(label);
    if (existing && existing.status !== "waiting") return; // never resurrect finished tasks
    if (existing) tasks.set(label, { ...existing, note });
    else tasks.set(label, { label, status: "waiting", startedAt: Date.now(), note });
    render();
    persist();
  };

  const expireLater = (key: string) => {
    setTimeout(() => {
      if (tasks.get(key)?.status !== "waiting") {
        tasks.delete(key);
        render();
        persist(); // keep tasks.json in step so an empty tracker really empties it
      }
    }, DONE_TTL_MS);
  };

  /** Mark a task done/failed by label (exact key, else fuzzy contains match). */
  const complete = (label: string, exit: number, note?: string) => {
    const key = tasks.has(label)
      ? label
      : [...tasks.keys()].find((k) => label.includes(k) || k.includes(label));
    const status: TaskStatus = exit === 0 ? "done" : "failed";
    if (key) {
      const t = tasks.get(key)!;
      tasks.set(key, { ...t, status, note: note ?? `exit=${exit}` });
      expireLater(key);
    } else {
      // untracked task still finished — flash it in the widget
      tasks.set(label, { label, status, startedAt: Date.now(), note: note ?? `exit=${exit}` });
      expireLater(label);
    }
    render();
    persist();
  };

  const listText = () => {
    const all = [...tasks.values()];
    if (all.length === 0) return "tracker empty";
    return all
      .map((t) =>
        t.status === "waiting"
          ? `⏳ ${t.label} ${fmtDuration(Date.now() - t.startedAt)}${t.note ? ` — ${t.note}` : ""}`
          : `${t.status === "done" ? "✓" : "✗"} ${t.label} (${t.note ?? t.status})`,
      )
      .join("\n");
  };

  pi.registerCommand("tasks", {
    description: "Inspect or clear the 'waiting on' tracker (/tasks, /tasks clear, /tasks done|fail <label>)",
    getArgumentCompletions: (prefix: string) => {
      const subs = ["list", "clear", "done", "fail"].filter((s) => s.startsWith(prefix));
      return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => {
      const [sub, ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (!sub || sub === "list") {
        ctx.ui?.notify(listText(), "info");
        return;
      }
      if (sub === "clear") {
        tasks.clear();
        render();
        persist();
        ctx.ui?.notify("tracker cleared", "info");
        return;
      }
      const label = rest.join(" ");
      if ((sub === "done" || sub === "fail") && label) {
        complete(label, sub === "done" ? 0 : 1);
        ctx.ui?.notify(`${sub}: ${label}`, "info");
        return;
      }
      ctx.ui?.notify("usage: /tasks [list] | /tasks clear | /tasks done|fail <label>", "info");
    },
  });

  pi.registerTool({
    name: "notify_url",
    label: "Notify URL",
    description:
      "Wake this session when a backgrounded task finishes. REQUIRED before backgrounding any long-running command "+
      "(build, tests, deploy, watching a process). Call it with the task's label: it registers the task in the "+
      "'waiting on' widget AND returns the webhook + a ready-to-paste curl tail. Background the command with that tail "+
      "appended (`; curl -s -m 5 '<webhook>' -d '<label>, exit=$?'`), then END your turn — do not poll; the wake message starts your next turn.",
    parameters: Type.Object({
      label: Type.String({ description: "Short task label, e.g. 'npm tests' — used in the widget and the wake payload" }),
      note: Type.Optional(Type.String({ description: "Initial status note, e.g. 'building image'" })),
    }),
    async execute(_id, params) {
      if (!current) throw new Error("task-notify not started yet");
      const { label, note } = params;
      tasks.set(label, { label, status: "waiting", startedAt: Date.now(), note });
      render();
      persist();
      // --retry bridges brief pi restarts: the watcher's curl keeps trying while pi comes back
      const curlExample = `curl -s -m 5 --retry 5 --retry-delay 30 --retry-all-errors '${current.webhook}' -d '${label}, exit=$?'`;
      const progressUrl = current.webhook.replace("/notify?", "/progress?");
      const progressExample = `curl -s '${progressUrl}&label=${encodeURIComponent(label)}' -d '3/7 done'`;
      return {
        content: [
          { type: "text", text: JSON.stringify({ tracked: label, webhook: current.webhook, progressUrl, spoolDir: current.spoolDir, curlExample, progressExample, progressHint: "your running task can POST live updates to progressUrl (body = status note); it updates the widget without waking the agent" }, null, 2) },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "task_track",
    label: "Task Tracker",
    description:
      "Update/inspect the session's 'waiting on' widget. Normally you don't need this to start tracking — notify_url({label}) does that. " +
      "add: track a task with no webhook; update: change its note; done/failed: mark it finished yourself (only if no webhook will fire); " +
      "list: show current state; clear: empty the tracker. Webhook wakes auto-complete matching labels.",
    parameters: Type.Object({
      action: Type.Union(
        [Type.Literal("add"), Type.Literal("update"), Type.Literal("done"), Type.Literal("failed"), Type.Literal("list"), Type.Literal("clear")],
        { description: "What to do" },
      ),
      label: Type.Optional(Type.String({ description: "Task label, e.g. 'npm tests'" })),
      note: Type.Optional(Type.String({ description: "Status note, e.g. 'building image'" })),
    }),
    async execute(_id, params) {
      const { action, label, note } = params;
      if (action === "list") return { content: [{ type: "text", text: listText() }], details: {} };
      if (action === "clear") {
        tasks.clear();
        render();
        persist();
        return { content: [{ type: "text", text: "tracker cleared" }], details: {} };
      }
      if (!label) throw new Error(`action '${action}' requires a label`);
      if (action === "add") {
        tasks.set(label, { label, status: "waiting", startedAt: Date.now(), note });
        render();
        persist();
        return { content: [{ type: "text", text: `tracking '${label}'` }], details: {} };
      }
      if (action === "update") {
        const t = tasks.get(label);
        if (!t) throw new Error(`no tracked task '${label}' — use action 'add' first`);
        tasks.set(label, { ...t, note: note ?? t.note });
        render();
        persist();
        return { content: [{ type: "text", text: `updated '${label}'` }], details: {} };
      }
      complete(label, action === "done" ? 0 : 1, note);
      return { content: [{ type: "text", text: `${action}: ${label}` }], details: {} };
    },
  });

  pi.on("before_agent_start", async (event) => {
    // Fallback auto-complete: wakes complete at signal time (see wake handler below); this
    // only catches wake text that reaches a run start by another route (e.g. pasted by hand).
    const wake = parseWake(event.prompt ?? "");
    if (wake) complete(wake.label, wake.exit);
  });

  // Discourage sleep-polling while a wake is armed — task-notify replaces exactly that.
  pi.on("tool_call", async (event) => {
    if (!isToolCallEventType("bash", event)) return;
    const waiting = [...tasks.values()].filter((t) => t.status === "waiting").map((t) => t.label);
    const reason = shouldBlockPoll(String((event.input as { command?: string })?.command ?? ""), waiting);
    if (reason) return { block: true, reason };
  });
  pi.on("session_start", async (_event, ctx) => {
    await current?.close();
    if (tick) clearInterval(tick);
    if (ctx.hasUI) {
      ui = ctx.ui;
      tick = setInterval(() => {
        frame++;
        render();
      }, TICK_MS);
    }
    const sessionFile = ctx.sessionManager.getSessionFile();
    const label = ((sessionFile ? basename(sessionFile).replace(/\.[^.]+$/, "") : `ephemeral-${process.pid}`))
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 64);
    current = await startNotifier(label, {
      wake: (text) => {
        // Complete at SIGNAL time, not turn time: a wake arriving mid-turn is pulled as a
        // follow-up inside the same run, so before_agent_start never fires for it.
        const w = parseWake(text);
        if (w) complete(w.label, w.exit);
        try {
          void pi.sendUserMessage(text, { deliverAs: "followUp" }); // queue if a wake turn is already running
        } catch {
          // session already going down; the task's log file has the results
        }
      },
      progress: applyProgress,
    });
    // Restore tasks tracked before a /reload or restart (watchers may still be running).
    try {
      const saved = JSON.parse(await readFile(join(current.durableDir, "tasks.json"), "utf8")) as TrackedTask[];
      for (const t of saved) {
        if (t.status !== "waiting") continue;
        const r = restoredTask(t, Date.now()); // >24h unconfirmed watchers are dead, restore failed
        tasks.set(r.label, r);
        if (r.status !== "waiting") expireLater(r.label);
      }
    } catch {}
    render();
  });

  pi.on("session_shutdown", async () => {
    if (tick) clearInterval(tick);
    tick = null;
    ui = null;
    tasks.clear();
    await current?.close();
    current = null;
  });
}
