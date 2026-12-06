// Standalone check: bun run test.ts (no pi, no typebox needed — core only).
import { strict as assert } from "node:assert";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatFileSignal, fmtDuration, parseWake, startNotifier } from "./task-notify.ts";

const got: string[] = [];
const wait = async (ms = 3000) => {
  for (let t = 0; t < ms && got.length < 2; t += 50) await new Promise((r) => setTimeout(r, 50));
};

const tmp = await mkdtemp(join(tmpdir(), "pi-task-notify-test-"));
// Redirect STATE_ROOT? It's module-constant; the test uses the real root but its own
// unique label, and close() removes it. Acceptable for a local smoke test.
const notifier = await startNotifier(`test-${process.pid}`, (text) => got.push(text));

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

await notifier.close();
console.log("all task-notify checks passed");
