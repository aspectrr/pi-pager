// pi-pager — wake an idle pi session when an external task finishes.
//
// Two signals, same effect (a "[pager] ..." user message that starts a turn):
//   1. POST http://127.0.0.1:<port>/notify?token=<t> with a text body
//   2. Drop a file into the session's spool dir (done*.json = {label, note})
//
// Plus a live "waiting on" widget (ctx.ui.setWidget); pager({label}) registers a task and
// task_track updates/inspects it; webhook wakes auto-complete matching labels.
//
// pr_watch hosts one `gh event listen --follow` child per watched PR (instant review/state
// wakes) plus a 60s poll for what GitHub doesn't push (in-thread replies), so PR-review
// loops need no hand-wired curl/nohup watchers that die with the turn.
//
// Core (startNotifier/formatSignal/formatFileSignal/parseWake) has zero pi
// imports so test.ts can run it standalone; pi glue lives in the default export.

import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { execFile, spawn } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const PREFIX = "[pager]";
const BODY_CAP = 2048;
const BASE_PORT = 7799;
const PORT_TRIES = 50;
const STATE_ROOT = join(homedir(), ".local", "state", "pi-pager");
const WIDGET_ID = "pi-pager";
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

/** Pull "<label>, exit=N" out of a "[pager] ..." wake message. */
export function parseWake(prompt: string): { label: string; exit: number } | null {
  const m = /^\[pager\]\s*(.+)/.exec(prompt);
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
 * Block sleep-polling and turn-scoped timers while a wake is armed.
 * Returns the block reason, or null to allow.
 */
export function shouldBlockPoll(cmd: string, waitingLabels: string[]): string | null {
  if (waitingLabels.length === 0) return null;
  if (!/\bsleep\s+\d+/.test(cmd)) return null;
  if (cmd.includes("PAGER_ALLOW")) return null; // escape hatch
  // A shell's nohup/& can still be killed with its tool/turn; use a host-owned runner.
  const bare = cmd.replace(/&&/g, " ").replace(/\d*>&\S*/g, " ");
  const background = /nohup/.test(cmd) || /(^|\s)&(\s|$)/.test(bare);
  return (
    `pi-pager: wake armed for ${waitingLabels.map((l) => `'${l}'`).join(", ")} — ` +
    (background ? "a turn-scoped background timer may be killed before notifying. " : "polling is what pi-pager replaces. ") +
    "Run the job with proc (if available) or an external scheduler, then END YOUR TURN. " +
    "(If this sleep is genuinely unrelated to tracked tasks, prefix the command with PAGER_ALLOW=1.)"
  );
}

// ---- PR review watch (pure core; the default export registers the pr_watch tool) ----

export const WATCH_EVENTS =
  "com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1";
export const POLL_MS = 60_000; // in-thread replies have no push event; one cheap gh call set/min
export const RESTART_DELAY_MS = 5_000; // listener died → poll once now, respawn after this
export const COALESCE_MS = 10_000; // min gap between wakes from one watch
export const MAX_WATCHES = 5; // event subscriptions are account-limited; keep the footprint small
/** Replies carrying this marker are the agent's own — the poll never counts them as news. */
export const LOOP_MARKER = "pi:loop";

export interface PrParts { owner: string; name: string; num: number; }

export function parsePrUrl(url: string): PrParts | null {
  const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url);
  return m ? { owner: m[1], name: m[2], num: Number.parseInt(m[3], 10) } : null;
}

/** One CloudEvent line of `gh event listen` → "review" | "state"; null for status noise. */
export function parseWatchEvent(line: string): "review" | "state" | null {
  try {
    const type = (JSON.parse(line) as { type?: unknown }).type;
    if (typeof type === "string") {
      if (type.includes("review.submitted")) return "review";
      if (type.includes("state.changed")) return "state";
    }
  } catch {}
  return null;
}

export interface PrSnapshot {
  state: string;
  reviewsNewestAt: string;
  reviewsNewestAuthor: string;
  commentsNewestAt: string;
  commentsNewestAuthor: string;
  unresolvedThreads: number;
}

export interface WatchSpec { prUrl: string; label: string; lastSnapshot: PrSnapshot; }

/** Newest visible item — items carrying LOOP_MARKER are the agent's own replies, not news. */
export function visibleNewest(items: { at: string; author: string; body: string }[]): { at: string; author: string } {
  const newest = items
    .filter((i) => i.at && !i.body.includes(LOOP_MARKER))
    .sort((a, b) => (a.at < b.at ? -1 : 1))
    .at(-1);
  return { at: newest?.at ?? "", author: newest?.author ?? "" };
}

export function diffPrSnapshot(prev: PrSnapshot, next: PrSnapshot): { changed: boolean; stop: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (next.state !== prev.state) reasons.push(`state ${prev.state}→${next.state}`);
  if (next.reviewsNewestAt > prev.reviewsNewestAt) reasons.push(`new review by ${next.reviewsNewestAuthor}`);
  if (next.commentsNewestAt > prev.commentsNewestAt) reasons.push(`new comment from ${next.commentsNewestAuthor}`);
  if (next.unresolvedThreads !== prev.unresolvedThreads) reasons.push(`unresolved threads ${prev.unresolvedThreads}→${next.unresolvedThreads}`);
  return { changed: reasons.length > 0, stop: next.state === "MERGED" || next.state === "CLOSED", reasons };
}

export const shouldRestartWatch = (stopped: boolean): boolean => !stopped;

async function ghOut(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`gh ${args.join(" ")}: ${String(stderr || err.message).trim()}`));
      else resolve(stdout);
    });
  });
}

async function ghJson(args: string[]): Promise<any> {
  return JSON.parse(await ghOut(args));
}

/** Current PR state → snapshot. Two gh calls + one graphql call; throws gh's stderr verbatim. */
export async function fetchSnapshot(prUrl: string, parts: PrParts): Promise<PrSnapshot> {
  const [view, inline, gql] = await Promise.all([
    ghJson(["pr", "view", prUrl, "--json", "state,reviews,comments"]),
    ghJson(["api", `repos/${parts.owner}/${parts.name}/pulls/${parts.num}/comments`]),
    ghJson(["api", "graphql", "-f",
      "query=query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){reviewThreads(first:100){nodes{isResolved}}}}}",
      "-f", `o=${parts.owner}`, "-f", `n=${parts.name}`, "-F", `num=${parts.num}`]),
  ]);
  const reviews = visibleNewest((view.reviews ?? [])
    .filter((r: any) => r.submittedAt)
    .map((r: any) => ({ at: r.submittedAt, author: r.author?.login ?? "?", body: r.body ?? "" })));
  // pr view comments = issue comments only; inline review comments (thread replies) need the API.
  const comments = visibleNewest([
    ...(view.comments ?? []).map((c: any) => ({ at: c.createdAt, author: c.author?.login ?? "?", body: c.body ?? "" })),
    ...(Array.isArray(inline) ? inline : []).map((c: any) => ({
      at: c.updated_at > c.created_at ? c.updated_at : c.created_at,
      author: c.user?.login ?? "?", body: c.body ?? "",
    })),
  ]);
  const nodes = gql?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  return {
    state: String(view.state ?? "UNKNOWN"),
    reviewsNewestAt: reviews.at,
    reviewsNewestAuthor: reviews.author,
    commentsNewestAt: comments.at,
    commentsNewestAuthor: comments.author,
    unresolvedThreads: nodes.filter((n: any) => !n.isResolved).length,
  };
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
  /** A completion signal — injected as a "[pager] ..." user message. */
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

  const draining = new Set<string>();
  const drain = async (filename: string) => {
    if (draining.has(filename)) return;
    draining.add(filename);
    try {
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
    } finally {
      draining.delete(filename);
    }
  };
  const watcher = watch(spoolDir, (_event, filename) => {
    if (filename && !filename.startsWith(".")) void drain(filename);
  });
  // A concurrent session shutdown may delete our dir; degrade quietly to webhook-only.
  watcher.on("error", () => {});
  // watch() only reports future changes; collect files left before startup, too.
  for (const filename of await readdir(spoolDir)) {
    if (!filename.startsWith(".")) void drain(filename);
  }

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
  if (!port) throw new Error(`pi-pager: no free port near ${BASE_PORT}`);
  await writeFile(portFile, String(port));

  const close = async () => {
    watcher.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true }); // runtime only — durable (token/port/tasks) persists for restart
  };

  return { webhook: `http://127.0.0.1:${port}/notify?token=${token}`, spoolDir, durableDir, close };
}

export function makeCurlTail(label: string, webhook: string): string {
  return `code=$?; curl -fsS -m 5 --retry 5 --retry-delay 30 --retry-all-errors '${webhook}' -d '${label.replaceAll("'", "'\\''")}, exit='"$code"`;
}

export default async function piPager(pi: ExtensionAPI) {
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

  // ---- hosted PR review watches (pr_watch tool) ----
  interface Watch {
    spec: WatchSpec;
    child: ReturnType<typeof spawn> | null;
    stopped: boolean;
    timer: ReturnType<typeof setInterval> | null;
    restartTimer: ReturnType<typeof setTimeout> | null;
    restartFails: number;
    lastSpawnAt: number;
    lastWakeAt: number;
    pollFails: number;
  }
  const watches = new Map<string, Watch>();
  const watchFile = () => join(current?.durableDir ?? STATE_ROOT, "pr-watch.json");
  const persistWatches = () => {
    if (!current) return;
    const specs = [...watches.values()].map((w) => w.spec);
    if (specs.length === 0) rm(watchFile(), { force: true }).catch(() => {});
    else writeFile(watchFile(), JSON.stringify(specs, null, 2)).catch(() => {});
  };
  const notifyAgent = (text: string) => {
    // Plain text, NOT "[pager] …": pr_watch wakes must never auto-complete the tracker —
    // the watch stays waiting until stop or merge.
    try {
      pi.sendUserMessage(text, { deliverAs: "followUp" });
    } catch {}
  };
  const teardownWatches = () => {
    for (const w of watches.values()) {
      w.stopped = true;
      if (w.timer) clearInterval(w.timer);
      if (w.restartTimer) clearTimeout(w.restartTimer);
      w.child?.kill();
    }
    watches.clear();
  };
  const stopWatch = (prUrl: string, note?: string) => {
    const w = watches.get(prUrl);
    if (!w) return;
    w.stopped = true;
    if (w.timer) clearInterval(w.timer);
    if (w.restartTimer) clearTimeout(w.restartTimer);
    w.child?.kill();
    watches.delete(prUrl);
    persistWatches();
    complete(w.spec.label, 0, note ?? "watch stopped");
  };
  const wakeAllowed = (w: Watch) => Date.now() - w.lastWakeAt >= COALESCE_MS;
  const pollTick = async (w: Watch) => {
    if (w.stopped) return;
    try {
      const next = await fetchSnapshot(w.spec.prUrl, parsePrUrl(w.spec.prUrl)!);
      w.pollFails = 0;
      const { changed, stop, reasons } = diffPrSnapshot(w.spec.lastSnapshot, next);
      if (stop) {
        stopWatch(w.spec.prUrl, `PR ${next.state.toLowerCase()} — loop over`);
        notifyAgent(`${w.spec.label} — ${reasons.join("; ")}. Watch complete.`);
        return;
      }
      if (changed) {
        w.spec.lastSnapshot = next;
        persistWatches();
        if (wakeAllowed(w)) {
          w.lastWakeAt = Date.now();
          const summary = reasons.join("; ");
          notifyAgent(`${w.spec.label} — ${summary}. Fetch reviewThreads and work each unresolved finding, then end your turn.`);
          applyProgress(w.spec.label, summary);
        }
      }
    } catch (err) {
      w.pollFails++;
      if (w.pollFails === 3) applyProgress(w.spec.label, `poll errors: ${String((err as Error).message).slice(0, 140)}`);
    }
  };
  const onEvent = async (w: Watch, line: string) => {
    const kind = parseWatchEvent(line);
    if (!kind || w.stopped || !wakeAllowed(w)) return;
    w.lastWakeAt = Date.now();
    let summary = kind === "review" ? "review submitted" : "state changed";
    try {
      const snap = await fetchSnapshot(w.spec.prUrl, parsePrUrl(w.spec.prUrl)!);
      if (snap.state === "MERGED" || snap.state === "CLOSED") {
        stopWatch(w.spec.prUrl, `PR ${snap.state.toLowerCase()} — loop over`);
        notifyAgent(`${w.spec.label} — ${summary} to ${snap.state}. Watch complete.`);
        return;
      }
      w.spec.lastSnapshot = snap;
      persistWatches();
      if (kind === "review" && snap.reviewsNewestAuthor) summary += ` by ${snap.reviewsNewestAuthor}`;
      if (kind === "state") summary += ` to ${snap.state}`;
    } catch {
      // wake still fires without enrichment
    }
    notifyAgent(`${w.spec.label} — ${summary}. Fetch reviewThreads and work each unresolved finding, then end your turn.`);
    applyProgress(w.spec.label, summary);
  };
  const spawnListener = (w: Watch) => {
    if (w.stopped) return;
    w.lastSpawnAt = Date.now();
    const child = spawn("gh", ["event", "listen", "--resource", w.spec.prUrl, "--follow", "--event", WATCH_EVENTS], { stdio: ["ignore", "pipe", "pipe"] });
    w.child = child;
    let stderrTail = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim()) void onEvent(w, line.trim());
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + String(chunk)).slice(-1000);
    });
    child.on("error", () => {}); // spawn failures also surface as exit
    child.on("exit", () => {
      if (w.child === child) w.child = null;
      if (!shouldRestartWatch(w.stopped)) return;
      void pollTick(w); // gh drops events while disconnected — re-read state over the gap
      w.restartFails = Date.now() - w.lastSpawnAt > 30_000 ? 0 : w.restartFails + 1;
      if (w.restartFails >= 5) {
        // Event stream won't stay up (preview not enabled, GHES, subscription cap) — degrade to poll-only.
        applyProgress(w.spec.label, `event listener unavailable (${stderrTail.split("\n")[0].trim() || "repeated early exits"}) — polling only, ≤${POLL_MS / 1000}s latency`);
        return;
      }
      w.restartTimer = setTimeout(() => {
        w.restartTimer = null;
        if (!w.stopped) spawnListener(w);
      }, RESTART_DELAY_MS);
    });
  };
  const armWatch = async (spec: WatchSpec, restored = false) => {
    const parts = parsePrUrl(spec.prUrl);
    if (!parts) throw new Error(`not a GitHub PR URL: ${spec.prUrl}`);
    if (!restored) {
      const snapshot = await fetchSnapshot(spec.prUrl, parts); // pre-arm changes never wake; bad auth/PR throws gh's error
      if (snapshot.state !== "OPEN") throw new Error(`PR is ${snapshot.state} — nothing to watch`);
      spec.lastSnapshot = snapshot;
    }
    const w: Watch = { spec, child: null, stopped: false, timer: null, restartTimer: null, restartFails: 0, lastSpawnAt: Date.now(), lastWakeAt: 0, pollFails: 0 };
    watches.set(spec.prUrl, w);
    spawnListener(w);
    w.timer = setInterval(() => void pollTick(w), POLL_MS);
    if (restored) void pollTick(w); // catch anything that happened while the session was down
    return w;
  };

  pi.registerCommand("pager", {
    description: "Inspect or clear the 'waiting on' tracker (/pager, /pager clear, /pager done|fail <label>)",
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
      ctx.ui?.notify("usage: /pager [list] | /pager clear | /pager done|fail <label>", "info");
    },
  });

  pi.registerTool({
    name: "pager",
    label: "Pager",
    description:
      "Arm a wake for a background job. Give it a label; get a webhook and a curlTail that captures the job's exit code. " +
      "Run the job with proc (if available) or an external runner, append curlTail, then end your turn. " +
      "Turn-scoped nohup timers may die before firing; do not sleep-poll.",
    parameters: Type.Object({
      label: Type.String({ description: "Short task label, e.g. 'npm tests' — used in the widget and the wake payload" }),
      note: Type.Optional(Type.String({ description: "Initial status note, e.g. 'building image'" })),
    }),
    async execute(_id, params) {
      if (!current) throw new Error("pi-pager not started yet");
      const { label, note } = params;
      tasks.set(label, { label, status: "waiting", startedAt: Date.now(), note });
      render();
      persist();
      const curlTail = makeCurlTail(label, current.webhook);
      const progressUrl = current.webhook.replace("/notify?", "/progress?");
      return {
        content: [
          { type: "text", text: JSON.stringify({ tracked: label, curlTail, webhook: current.webhook, progressUrl, spoolDir: current.spoolDir }, null, 2) },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "task_track",
    label: "Task Tracker",
    description:
      "Update/inspect the session's 'waiting on' widget. Normally pager({label}) starts tracking. " +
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

  pi.registerTool({
    name: "pr_watch",
    label: "PR Watch",
    description:
      "Watch a GitHub PR for reviewer activity. start: hosts a gh event listener inside this session — instant wakes on review/state events, ≤60s for in-thread replies (GitHub pushes no event for those). " +
      "The tracker entry stays waiting until stop or merge; wakes arrive as plain messages and never auto-complete it. " +
      "On each wake: fetch reviewThreads, reply on EVERY unresolved thread (fix + commit link, or why won't-fix), then END your turn — no polling. Full loop: pi-pr-loop skill.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("list")], { description: "What to do" }),
      prUrl: Type.Optional(Type.String({ description: "https://github.com/OWNER/REPO/pull/N" })),
      label: Type.Optional(Type.String({ description: "Tracker label; default 'PR #N review'" })),
    }),
    async execute(_id, params) {
      if (!current) throw new Error("pi-pager not started yet");
      const { action, prUrl, label } = params;
      if (action === "list") {
        if (watches.size === 0) return { content: [{ type: "text", text: "no active PR watches" }], details: {} };
        const lines = [...watches.values()].map((w) => {
          const note = tasks.get(w.spec.label)?.note ?? "";
          return `${w.spec.label} — ${w.spec.prUrl}${note ? ` — ${note}` : ""}`;
        });
        return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
      }
      if (!prUrl) throw new Error(`pr_watch ${action} requires prUrl`);
      if (action === "stop") {
        if (!watches.has(prUrl)) throw new Error(`no watch for ${prUrl} (pr_watch list)`);
        stopWatch(prUrl);
        return { content: [{ type: "text", text: `stopped watching ${prUrl}` }], details: {} };
      }
      const parts = parsePrUrl(prUrl);
      if (!parts) throw new Error(`not a GitHub PR URL: ${prUrl}`);
      if (watches.has(prUrl)) return { content: [{ type: "text", text: `already watching ${prUrl}` }], details: {} };
      if (watches.size >= MAX_WATCHES) throw new Error(`watch cap (${MAX_WATCHES}) reached — stop one first (pr_watch list)`);
      const spec: WatchSpec = {
        prUrl,
        label: label?.trim() || `PR #${parts.num} review`,
        lastSnapshot: { state: "", reviewsNewestAt: "", reviewsNewestAuthor: "", commentsNewestAt: "", commentsNewestAuthor: "", unresolvedThreads: -1 },
      };
      await armWatch(spec);
      applyProgress(spec.label, "watching — review/state wakes instant, in-thread replies ≤60s");
      persistWatches();
      return { content: [{ type: "text", text: JSON.stringify({ watching: prUrl, label: spec.label, push: "instant (review/state)", poll: "≤60s (in-thread replies, threads)" }) }], details: {} };
    },
  });

  pi.on("before_agent_start", async (event) => {
    // Fallback auto-complete: wakes complete at signal time (see wake handler below); this
    // only catches wake text that reaches a run start by another route (e.g. pasted by hand).
    const wake = parseWake(event.prompt ?? "");
    if (wake) complete(wake.label, wake.exit);
  });

  // Discourage sleep-polling while a wake is armed — pi-pager replaces exactly that.
  pi.on("tool_call", async (event) => {
    if (!isToolCallEventType("bash", event)) return;
    const waiting = [...tasks.values()].filter((t) => t.status === "waiting").map((t) => t.label);
    const reason = shouldBlockPoll(String((event.input as { command?: string })?.command ?? ""), waiting);
    if (reason) return { block: true, reason };
  });
  pi.on("session_start", async (_event, ctx) => {
    await current?.close();
    if (tick) clearInterval(tick);
    teardownWatches(); // /reload in the same process must not leave stale listener children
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
    // Restore before opening the watcher: a queued spool wake must complete the restored task.
    try {
      const saved = JSON.parse(await readFile(join(STATE_ROOT, label, "tasks.json"), "utf8")) as TrackedTask[];
      for (const t of saved) {
        if (t.status !== "waiting") continue;
        const r = restoredTask(t, Date.now());
        tasks.set(r.label, r);
        if (r.status !== "waiting") expireLater(r.label);
      }
    } catch {}
    current = await startNotifier(label, {
      wake: (text) => {
        // Complete at SIGNAL time, not turn time: a wake arriving mid-turn is pulled as a
        // follow-up inside the same run, so before_agent_start never fires for it.
        const w = parseWake(text);
        if (w) complete(w.label, w.exit);
        try {
          pi.sendUserMessage(text, { deliverAs: "followUp" }); // queue if a wake turn is already running
        } catch {
          // session already going down; the task's log file has the results
        }
      },
      progress: applyProgress,
    });
    persist(); // a spool wake may have completed before current was assigned
    // Re-arm persisted PR watches; the first poll-diff catches anything missed while down.
    try {
      const specs = JSON.parse(await readFile(join(current.durableDir, "pr-watch.json"), "utf8")) as WatchSpec[];
      for (const spec of specs) {
        if (!watches.has(spec.prUrl)) void armWatch(spec, true).catch(() => {});
      }
    } catch {}
    render();
  });

  pi.on("session_shutdown", async () => {
    if (tick) clearInterval(tick);
    tick = null;
    ui = null;
    tasks.clear();
    teardownWatches(); // specs persist in pr-watch.json — the next session re-arms them
    await current?.close();
    current = null;
  });
}
