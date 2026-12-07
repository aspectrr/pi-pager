---
name: task-notify
description: Wake this pi session when a backgrounded or external task finishes, instead of polling with timeouts, and show what you're waiting on in the waiting-on widget. Use when you want to run a long command (build, test suite, deploy, batch job) without sitting in a sleep/timeout loop, when you see "[task-notify]" messages, when the user says "notify me when done", "webhook", "wake up when it finishes", or asks what you're waiting on.
---

# task-notify

This session has a local webhook + file spool (from the `pi-task-notify` extension) and a live "waiting on" widget above the editor. A signal arrives as a `[task-notify] ...` user message and starts a turn — no polling needed. Finished tasks show as ✓/✗ in the widget for a minute.

## When to use

Any external command you expect to run longer than ~30 seconds where you would otherwise loop on timeouts: test suites, builds, deploys, batch jobs. If the task is a pi sub-agent, use the background-agent mechanism instead — it already wakes you.

## Procedure

1. Call `notify_url` with the task's label — one call registers it in the widget AND returns the webhook + curl tail:

   ```
   notify_url {"label":"npm tests", "note":"unit suite"}
   ```

2. Background the task with the returned curl tail (label must match):

   ```bash
   nohup bash -c 'npm test 2>&1 | tee /tmp/npm-tests.log; curl -s -m 5 --retry 5 --retry-delay 30 --retry-all-errors "<webhook>" -d "npm tests, exit=$?"' >/dev/null 2>&1 &
   ```
   ```

   ```bash
   nohup bash -c 'while pgrep -f backup.py >/dev/null; do sleep 30; done; curl -s -m 5 --retry 5 --retry-delay 30 --retry-all-errors "<webhook>" -d "backup done, exit=0"' >/dev/null 2>&1 &
   ```

   Live progress while it runs (updates the widget, does NOT wake the agent):

   ```bash
   curl -s "<progressUrl>&label=npm%20tests" -d '12/17 checks passed'
   ```
3. END YOUR TURN. Do not sleep, poll, or check on the task — the `[task-notify] <label>, exit=N` wake message starts your next turn; read the log and continue.

Tracking survives `/reload` and pi restarts: the widget restores waiting tasks and the webhook keeps the same port+token, so already-running watchers keep working. The `--retry` flags bridge brief restart windows.

Update a running task's progress with `task_track {action:"update", label:..., note:"65%"}`. If a task finished without a webhook (session restarted, curl failed), mark it yourself: `task_track {action:"done"|"failed", label:...}`.

No HTTP available (restricted env)? Write `{"label":"npm tests","note":"exit 0"}` to a file in `spoolDir` instead — same wake-up and auto-complete.

## Pitfalls

- The webhook payload's label (text before the first comma) must match the tracked label — that's how auto-complete matches.
- Always include `exit=$?` in the payload — nonzero exit marks the task failed.
- Log task output to a file (`tee`); the webhook payload is capped at 2048 bytes.
- One notify per task. Never fire inside a loop.
- A wake that arrives while you're mid-turn auto-completes the tracker immediately, but the message queues and only reaches you when the current turn ends — don't assume the wake is lost because it didn't interrupt you.
- If a task finished without a wake firing (session exited, curl failed), clear the stuck entry yourself: `task_track {"action":"done","label":...}` (or `/tasks clear` for the human).
- `nohup` + redirect so the backgrounded command survives the bash tool call.
