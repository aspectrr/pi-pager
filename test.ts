// Standalone check: bun run test.ts (no pi, no typebox needed — core only).
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatFileSignal, fmtDuration, parseWake, shouldBlockPoll, startNotifier } from "./task-notify.ts";

const got: string[] = [];
const wait = async (ms = 3000) => {
  for (let t = 0; t < ms && got.length < 2; t += 50) await new Promise((r) => setTimeout(r, 50));
};

const progress: [string, string][] = [];
const notifier = await startNotifier(`test-${process.pid}`, {
  wake: (text) => got.push(text),
  progress: (label, note) => progress.push([label, note]),
});
const base = notifier.webhook.split("/notify")[0];

// webhook: good token
const res = await fetch(notifier.webhook, { method: "POST", body: "smoke test" });
assert.equal(res.status, 200);
await wait();
assert.ok(got.includes("[task-notify] smoke test"), `webhook wake missing, got: ${JSON.stringify(got)}`);

// webhook: bad token → 404, nothing injected
const badUrl = notifier.webhook.replace(/token=./, "token=wrong");
const bad = await fetch(badUrl, { method: "POST", body: "intruder" });
assert.equal(bad.status, 404);

// webhook: GET → 405
const get = await fetch(notifier.webhook);
assert.equal(get.status, 405);

// spool: json payload
got.length = 0;
await writeFile(join(notifier.spoolDir, "done.json"), JSON.stringify({ label: "build", note: "exit 0" }));
// spool: non-json filename
await writeFile(join(notifier.spoolDir, "finished.txt"), "");
await wait(5000);
assert.ok(got.includes("[task-notify] build: exit 0"), `json spool missing, got: ${JSON.stringify(got)}`);
assert.ok(got.includes("[task-notify] finished.txt"), `filename spool missing, got: ${JSON.stringify(got)}`);
assert.deepEqual([...got].sort(), ["[task-notify] build: exit 0", "[task-notify] finished.txt"]); // consumed, order irrelevant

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
await writeFile(join(notifier.spoolDir, "progress-1.json"), JSON.stringify({ label: "files", note: "50/100" }));
await wait(1500);
assert.ok(progress.some(([l, n]) => l === "files" && n === "50/100"), "spool progress missing");
assert.deepEqual(got, [], "spool progress must never wake the agent");

// formatFileSignal edge cases
assert.equal(formatFileSignal('{"label":"a"}', "x.json"), "[task-notify] a");
assert.equal(formatFileSignal("not json{", "x.json"), "[task-notify] x.json");
assert.equal(formatFileSignal("  hi  "), "[task-notify] hi");

// parseWake + fmtDuration
assert.deepEqual(parseWake("[task-notify] tests, exit=0"), { label: "tests", exit: 0 });
assert.deepEqual(parseWake("[task-notify] build: exit 2"), { label: "build", exit: 2 });
assert.deepEqual(parseWake("[task-notify] deploy done"), { label: "deploy done", exit: 0 });
assert.equal(parseWake("[task-notify]"), null);
assert.equal(parseWake("hello world"), null);
assert.equal(fmtDuration(125_000), "2m05s");

const POLL = "sleep 90; tail -4 ~/.cache/pi/proc/x.log; pgrep -f 'rclone copy' >/dev/null && echo UPLOADING || echo DONE_OR_DEAD";
assert.match(String(shouldBlockPoll(POLL, ["TPT upload"])), /wake armed/); // the exact TPT screenshot poll
assert.equal(shouldBlockPoll(POLL, []), null); // nothing tracked → allow
assert.equal(shouldBlockPoll("tail -4 x.log", ["a"]), null); // no sleep → allow
assert.equal(shouldBlockPoll("nohup bash -c 'while pgrep x; do sleep 60; done; curl notify' &", ["a"]), null); // arming a watcher → allow
assert.match(String(shouldBlockPoll("sleep 30 && echo hi", ["a"])), /wake armed/); // && isn't backgrounding
assert.equal(shouldBlockPoll("TASKNOTIFY_ALLOW=1 sleep 30", ["a"]), null); // escape hatch
await notifier.close();

// restart resilience: same label → same token + same preferred port → same webhook
const reborn = await startNotifier(`test-${process.pid}`, { wake: () => {}, progress: () => {} });
assert.equal(reborn.webhook, notifier.webhook, "webhook must survive restart (watchers keep working)");
await reborn.close();
await rm("/Users/collinpfeifer/.local/state/pi-notify/test-" + process.pid, { recursive: true, force: true }); // clean durable dir
console.log("all task-notify checks passed");
