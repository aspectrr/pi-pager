// Standalone check: bun run test.ts (no pi, no typebox needed — core only).
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  LOOP_MARKER,
  diffPrSnapshot,
  formatFileSignal,
  fmtDuration,
  makeCurlTail,
  parsePrUrl,
  parseWake,
  parseWatchEvent,
  restoredTask,
  shouldBlockPoll,
  shouldRestartWatch,
  startNotifier,
  visibleNewest,
  widgetLines,
  type Fg,
  type PrSnapshot,
  type WatchSpec,
} from "./extensions/pi-pager.ts";

const got: string[] = [];
const wait = async (ms = 3000, count = 2) => {
  for (let t = 0; t < ms && got.length < count; t += 50) await new Promise((r) => setTimeout(r, 50));
};

const progress: [string, string][] = [];
// Files left by a writer before startup must still wake the next session runtime.
const sessionLabel = `test-${process.pid}`;
const stateDir = join(homedir(), ".local", "state", "pi-pager", sessionLabel);
const startupSpool = join(stateDir, `runtime-${process.pid}`, "spool");
await mkdir(startupSpool, { recursive: true });
await writeFile(join(startupSpool, "done-before-start.json"), JSON.stringify({ label: "startup", note: "exit 0" }));
const notifier = await startNotifier(sessionLabel, {
  wake: (text) => got.push(text),
  progress: (label, note) => progress.push([label, note]),
});
await wait(400, 1);
assert.ok(got.includes("[pager] startup: exit 0"), `pre-existing spool wake missing, got: ${JSON.stringify(got)}`);
got.length = 0;
const publish = async (name: string, raw: string) => {
  const staged = join(notifier.spoolDir, `.${name}`);
  await writeFile(staged, raw);
  await rename(staged, join(notifier.spoolDir, name));
};
const base = notifier.webhook.split("/notify")[0];

// webhook: good token
const res = await fetch(notifier.webhook, { method: "POST", body: "smoke test" });
assert.equal(res.status, 200);
await wait();
assert.ok(got.includes("[pager] smoke test"), `webhook wake missing, got: ${JSON.stringify(got)}`);

// HTTP receipt and wake callback must keep all five staggered signals, without deduping.
got.length = 0;
for (let i = 1; i <= 5; i++) {
  assert.equal((await fetch(notifier.webhook, { method: "POST", body: `wake-${i}, exit=0` })).status, 200);
  await new Promise((r) => setTimeout(r, 20));
}
assert.deepEqual(got, Array.from({ length: 5 }, (_, i) => `[pager] wake-${i + 1}, exit=0`));

// webhook: bad token → 404, nothing injected
const badUrl = notifier.webhook.replace(/token=./, "token=wrong");
const bad = await fetch(badUrl, { method: "POST", body: "intruder" });
assert.equal(bad.status, 404);

// webhook: GET → 405
const get = await fetch(notifier.webhook);
assert.equal(get.status, 405);

// spool: json payload
got.length = 0;
await publish("done.json", JSON.stringify({ label: "build", note: "exit 0" }));
// spool: non-json filename
await publish("finished.txt", "");
await wait(5000);
assert.ok(got.includes("[pager] build: exit 0"), `json spool missing, got: ${JSON.stringify(got)}`);
assert.ok(got.includes("[pager] finished.txt"), `filename spool missing, got: ${JSON.stringify(got)}`);
assert.deepEqual([...got].sort(), ["[pager] build: exit 0", "[pager] finished.txt"]); // consumed, order irrelevant

// Several filesystem events for one file must not produce duplicate wakes.
got.length = 0;
await Promise.all(Array.from({ length: 5 }, (_, i) =>
  publish(`done-${i}.json`, JSON.stringify({ label: `spool-${i}` }))));
await wait(5000, 5);
assert.deepEqual([...got].sort(), Array.from({ length: 5 }, (_, i) => `[pager] spool-${i}`));

// progress endpoint: POST body → progress handler, NO wake
progress.length = 0;
got.length = 0;
const pres = await fetch(`${base}/progress?token=${notifier.webhook.match(/token=(\w+)/)![1]}&label=pr%20checks`, { method: "POST", body: "3/7 done" });
assert.equal(pres.status, 200);
const presGet = await fetch(`${base}/progress?token=${notifier.webhook.match(/token=(\w+)/)![1]}&label=files&note=34%2F100`);
assert.equal(presGet.status, 200);
const presNoLabel = await fetch(`${base}/progress?token=${notifier.webhook.match(/token=(\w+)/)![1]}`, { method: "POST", body: "x" });
assert.equal(presNoLabel.status, 400);
const presBad = await fetch(`${base}/progress?token=wrong&label=a`, { method: "POST", body: "x" });
assert.equal(presBad.status, 404);
await wait(1500);
assert.deepEqual(progress, [["pr checks", "3/7 done"], ["files", "34/100"]]);
assert.deepEqual(got, [], "progress must never wake the agent");

// spool: progress*.json → progress handler, NO wake
await publish("progress-1.json", JSON.stringify({ label: "files", note: "50/100" }));
await wait(1500);
assert.ok(progress.some(([l, n]) => l === "files" && n === "50/100"), "spool progress missing");
assert.deepEqual(got, [], "spool progress must never wake the agent");

// The ready-to-append tail preserves a failing job's exit code and quotes a label safely.
if (process.platform !== "win32") {
  const tail = makeCurlTail("O'Reilly", "http://127.0.0.1:1/notify?token=test");
  const args = execFileSync("sh", ["-c", `curl() { printf '%s\\n' "$@"; }; false; ${tail}`], { encoding: "utf8" });
  assert.match(args, /O'Reilly, exit=1\n$/);
}

// formatFileSignal edge cases
assert.equal(formatFileSignal('{"label":"a"}', "x.json"), "[pager] a");
assert.equal(formatFileSignal("not json{", "x.json"), "[pager] x.json");
assert.equal(formatFileSignal("  hi  "), "[pager] hi");

// parseWake + fmtDuration
assert.deepEqual(parseWake("[pager] tests, exit=0"), { label: "tests", exit: 0 });
assert.deepEqual(parseWake("[pager] build: exit 2"), { label: "build", exit: 2 });
assert.deepEqual(parseWake("[pager] deploy done"), { label: "deploy done", exit: 0 });
assert.equal(parseWake("[pager]"), null);
assert.equal(parseWake("hello world"), null);
assert.equal(fmtDuration(125_000), "2m05s");

const POLL = "sleep 90; tail -4 ~/.cache/pi/proc/x.log; pgrep -f 'rclone copy' >/dev/null && echo UPLOADING || echo DONE_OR_DEAD";
assert.match(String(shouldBlockPoll(POLL, ["TPT upload"])), /wake armed/); // the exact TPT screenshot poll
assert.equal(shouldBlockPoll(POLL, []), null); // nothing tracked → allow
assert.equal(shouldBlockPoll("tail -4 x.log", ["a"]), null); // no sleep → allow
assert.match(String(shouldBlockPoll("nohup bash -c 'sleep 60; curl notify' &", ["a"])), /turn-scoped background timer/);
assert.match(String(shouldBlockPoll("sleep 30 && echo hi", ["a"])), /wake armed/); // && isn't backgrounding
assert.equal(shouldBlockPoll("PAGER_ALLOW=1 sleep 30", ["a"]), null); // escape hatch
assert.equal(shouldBlockPoll("PAGER_ALLOW=1 nohup bash -c 'sleep 60; curl notify' &", ["a"]), null); // verified external runner

// stale restore: >24h waiting → failed; fresh waiting and finished entries untouched
const DAY = 24 * 60 * 60 * 1000;
assert.deepEqual(restoredTask({ label: "ci", status: "waiting", startedAt: Date.now() - 2 * DAY }, Date.now()).status, "failed");
assert.match(restoredTask({ label: "ci", status: "waiting", startedAt: Date.now() - 2 * DAY }, Date.now()).note ?? "", /stale/);
assert.deepEqual(restoredTask({ label: "ci", status: "waiting", startedAt: Date.now() - DAY / 2 }, Date.now()).status, "waiting");
assert.deepEqual(restoredTask({ label: "ci", status: "done", startedAt: Date.now() - 9 * DAY }, Date.now()).status, "done");

// ---- pr_watch pure core ----
assert.deepEqual(parsePrUrl("https://github.com/owner/repo/pull/42"), { owner: "owner", name: "repo", num: 42 });
assert.deepEqual(parsePrUrl("https://github.com/o/r/pull/7#issuecomment-1"), { owner: "o", name: "r", num: 7 });
assert.equal(parsePrUrl("https://github.com/o/r/issues/7"), null);
assert.equal(parseWatchEvent(JSON.stringify({ type: "com.github.pull_request.review.submitted.v1", data: {} })), "review");
assert.equal(parseWatchEvent(JSON.stringify({ type: "com.github.pull_request.state.changed.v1" })), "state");
assert.equal(parseWatchEvent(JSON.stringify({ type: "com.github.pull_request.head.changed.v1" })), null);
assert.equal(parseWatchEvent("Listening for events."), null);
assert.equal(parseWatchEvent("{not json"), null);
const snap = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: "OPEN", reviewsNewestAt: "", reviewsNewestAuthor: "", commentsNewestAt: "", commentsNewestAuthor: "", unresolvedThreads: 2, ...over,
});
assert.deepEqual(diffPrSnapshot(snap(), snap()), { changed: false, stop: false, reasons: [] });
assert.match(diffPrSnapshot(snap(), snap({ reviewsNewestAt: "2026-12-12T10:00:00Z", reviewsNewestAuthor: "alice" })).reasons.join(" "), /alice/);
assert.ok(diffPrSnapshot(snap(), snap({ commentsNewestAt: "2026-12-12T10:00:00Z", commentsNewestAuthor: "bob" })).changed);
assert.match(diffPrSnapshot(snap({ unresolvedThreads: 3 }), snap({ unresolvedThreads: 1 })).reasons.join(" "), /3→1/);
const mergedWatch = diffPrSnapshot(snap(), snap({ state: "MERGED" }));
assert.ok(mergedWatch.changed && mergedWatch.stop);
assert.equal(diffPrSnapshot(snap(), snap({ state: "CLOSED" })).stop, true);
// the agent's own marked replies never count as news
const newest = visibleNewest([
  { at: "2026-01-01T00:00:00Z", author: "agent", body: `Fixed. <!-- ${LOOP_MARKER} -->` },
  { at: "2026-01-02T00:00:00Z", author: "collin", body: "still broken" },
]);
assert.deepEqual(newest, { at: "2026-01-02T00:00:00Z", author: "collin" });
assert.deepEqual(visibleNewest([]), { at: "", author: "" });
assert.equal(shouldRestartWatch(false), true); // crashed listener → respawn with backoff
assert.equal(shouldRestartWatch(true), false); // stopped watch → no respawn
const watchSpec: WatchSpec = { prUrl: "https://github.com/o/r/pull/1", label: "PR #1 review", lastSnapshot: snap() };
assert.deepEqual(JSON.parse(JSON.stringify(watchSpec)) as WatchSpec, watchSpec); // persist/restore round-trip

// themed widget hierarchy: accent spinner/marks, muted header, dim durations/notes
const fg: Fg = (role, text) => `<${role}>${text}</${role}>`;
const start = Date.now();
const wl = widgetLines(fg, [
  { label: "ci", status: "waiting", startedAt: start, note: "watching checks" },
  { label: "build", status: "done", startedAt: start, note: "exit=0" },
  { label: "deploy", status: "failed", startedAt: start },
], 3, start + 65_000);
assert.match(wl[0], /<accent>.<\/accent> <muted>waiting on<\/muted> <accent>1<\/accent>/);
assert.match(wl[1], /  <accent>.<\/accent> ci  <dim>1m05s<\/dim> <dim>— watching checks<\/dim>/);
assert.match(wl[2], /<success>✓<\/success> build <dim>\(exit=0\)<\/dim>/);
assert.match(wl[3], /<error>✗<\/error> deploy <dim>\(failed\)<\/dim>/);
await notifier.close();

// restart resilience: same label → same token + same preferred port → same webhook
const reborn = await startNotifier(sessionLabel, { wake: () => {}, progress: () => {} });
assert.equal(reborn.webhook, notifier.webhook, "webhook must survive restart (watchers keep working)");
await reborn.close();
await rm(stateDir, { recursive: true, force: true }); // clean durable dir
console.log("all pi-pager checks passed");
