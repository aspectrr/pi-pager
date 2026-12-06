// pi-task-notify — wake an idle pi session when an external task finishes.
//
// Two signals, same effect (a "[task-notify] ..." user message that starts a turn):
//   1. POST http://127.0.0.1:<port>/notify?token=<t> with a text body
//   2. Drop a file into the session's spool dir (done*.json = {label, note})
//
// The `notify_url` tool hands the agent the exact webhook URL and spool dir.
// Core (startNotifier/formatSignal) has zero pi imports so test.ts can run it
// standalone; pi glue lives in the default export.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const PREFIX = "[task-notify]";
const BODY_CAP = 2048;
const BASE_PORT = 7799;
const PORT_TRIES = 50;
const STATE_ROOT = join(homedir(), ".local", "state", "pi-notify");

export interface Notifier {
  /** Full webhook URL including the session token. */
  webhook: string;
  /** Drop a file here to signal completion without HTTP. */
  spoolDir: string;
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

export async function startNotifier(
  sessionLabel: string,
  notify: (text: string) => void,
): Promise<Notifier> {
  const token = randomBytes(8).toString("hex");
  const dir = join(STATE_ROOT, `${sessionLabel}-${process.pid}`);
  const spoolDir = join(dir, "spool");
  await mkdir(spoolDir, { recursive: true });
  await writeFile(join(dir, "token"), token);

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
    notify(formatFileSignal(raw, filename));
  };
  const watcher = watch(spoolDir, (_event, filename) => {
    if (filename && !filename.startsWith(".")) void drain(filename);
  });
  // A concurrent session shutdown may delete our dir; degrade quietly to webhook-only.
  watcher.on("error", () => {});

  const handler: RequestListener = (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/notify") {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.get("token") !== token) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      if (body.length < BODY_CAP) body += chunk.toString("utf8");
    });
    req.on("end", () => {
      const text = body.trim();
      if (!text) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end("empty body");
        return;
      }
      notify(`${PREFIX} ${text.slice(0, BODY_CAP)}`);
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
    });
  };
  const server = createServer(handler);
  let port = 0;
  for (let p = BASE_PORT; p < BASE_PORT + PORT_TRIES; p++) {
    try {
      await listenOnce(server, p);
      port = p;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
  }
  if (!port) throw new Error(`pi-task-notify: no free port in ${BASE_PORT}..${BASE_PORT + PORT_TRIES - 1}`);

  const close = async () => {
    watcher.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  };

  return { webhook: `http://127.0.0.1:${port}/notify?token=${token}`, spoolDir, close };
}

export default async function taskNotify(pi: ExtensionAPI) {
  const { Type } = await import("@sinclair/typebox"); // aliased to pi's bundled typebox
  let current: Notifier | null = null;

  pi.registerTool({
    name: "notify_url",
    label: "Notify URL",
    description:
      "Get this session's task-notify webhook URL and spool dir. Use when you background a long-running " +
      "command (build, tests, deploy) and want the session woken when it finishes instead of polling: " +
      "append `; curl -s -m 5 '<webhook>' -d '<label>, exit=$?'` to the command you background, then end your turn.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, _ctx) {
      if (!current) throw new Error("task-notify not started yet");
      const curlExample = `curl -s -m 5 '${current.webhook}' -d 'build done, exit=$?'`;
      return {
        content: [
          { type: "text", text: JSON.stringify({ webhook: current.webhook, spoolDir: current.spoolDir, curlExample }, null, 2) },
        ],
        details: {},
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    await current?.close();
    const sessionFile = ctx.sessionManager.getSessionFile();
    const label = (sessionFile ? basename(sessionFile).replace(/\.[^.]+$/, "") : "ephemeral")
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 64);
    current = await startNotifier(label, (text) => {
      try {
        void pi.sendUserMessage(text);
      } catch {
        // session already going down; the task's log file has the results
      }
    });
  });

  pi.on("session_shutdown", async () => {
    await current?.close();
    current = null;
  });
}

