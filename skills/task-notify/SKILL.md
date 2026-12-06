---
name: task-notify
description: Wake this pi session when a backgrounded or external task finishes, instead of polling with timeouts, and show what you're waiting on in the waiting-on widget. Use when you want to run a long command (build, test suite, deploy, batch job) without sitting in a sleep/timeout loop, when you see "[task-notify]" messages, when the user says "notify me when done", "webhook", "wake up when it finishes", or asks what you're waiting on.
---

# task-notify

This session has a local webhook + file spool (from the `pi-task-notify` extension) and a live "waiting on" widget above the editor. A signal arrives as a `[task-notify] ...` user message and starts a turn — no polling needed. Finished tasks show as ✓/✗ in the widget for a minute.

## When to use

Any external command you expect to run longer than ~30 seconds where you would otherwise loop on timeouts: test suites, builds, deploys, batch jobs. If the task is a pi sub-agent, use the background-agent mechanism instead — it already wakes you.

## Procedure

1. Call the `notify_url` tool → get `webhook` and `spoolDir` for this session.
2. Register the task so the widget shows it: `task_track {action:"add", label:"npm tests", note:"unit suite"}`.
3. Background the task with a notify tail — the label must match step 2:

   ```bash
   nohup bash -c 'npm test 2>&1 | tee /tmp/npm-tests.log; curl -s -m 5 "<webhook>" -d "npm tests, exit=$?"' >/dev/null 2>&1 &
   ```

4. End your turn (or do unrelated work). Do not sleep or poll.
5. When `[task-notify] <label>, exit=N` arrives, the widget auto-completes and you get the turn: read `/tmp/<label>.log` and continue.

Update a running task's progress with `task_track {action:"update", label:..., note:"65%"}`. If a task finished without a webhook (session restarted, curl failed), mark it yourself: `task_track {action:"done"|"failed", label:...}`.

No HTTP available (restricted env)? Write `{"label":"npm tests","note":"exit 0"}` to a file in `spoolDir` instead — same wake-up and auto-complete.

## Pitfalls

- The webhook payload's label (text before the first comma) must match the tracked label — that's how auto-complete matches.
- Always include `exit=$?` in the payload — nonzero exit marks the task failed.
- Log task output to a file (`tee`); the webhook payload is capped at 2048 bytes.
- One notify per task. Never fire inside a loop.
- If the curl fails (this session exited), fall back to checking the log file on your next turn.
- `nohup` + redirect so the backgrounded command survives the bash tool call.
