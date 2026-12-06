---
name: task-notify
description: Wake this pi session when a backgrounded or external task finishes, instead of polling with timeouts. Use when you want to run a long command (build, test suite, deploy, batch job) without sitting in a sleep/timeout loop, when you see "[task-notify]" messages, or when the user says "notify me when done", "webhook", "wake up when it finishes".
---

# task-notify

This session has a local webhook + file spool (from the `pi-task-notify` extension). A signal arrives as a `[task-notify] ...` user message and starts a turn — no polling needed.

## When to use

Any external command you expect to run longer than ~30 seconds where you would otherwise loop on timeouts: test suites, builds, deploys, batch jobs. If the task is a pi sub-agent, use the background-agent mechanism instead — it already wakes you.

## Procedure

1. Call the `notify_url` tool → get `webhook` and `spoolDir` for this session.
2. Background the task with a notify tail:

   ```bash
   nohup bash -c '<cmd> 2>&1 | tee /tmp/<label>.log; curl -s -m 5 "<webhook>" -d "<label>, exit=$?"' >/dev/null 2>&1 &
   ```

3. End your turn (or do unrelated work). Do not sleep or poll.
4. When `[task-notify] <label>, exit=N` arrives, read `/tmp/<label>.log` and continue.

No HTTP available (restricted env)? Write `{"label":"build","note":"exit 0"}` to a file in `spoolDir` instead — same wake-up.

## Pitfalls

- Always include a label and `exit=$?` in the payload — one line, that's what you'll see in the wake message.
- Log task output to a file (`tee`); the webhook payload is capped at 2048 bytes.
- One notify per task. Never fire inside a loop.
- If the curl fails (this session exited), fall back to checking the log file on your next turn.
- `nohup` + redirect so the backgrounded command survives the bash tool call.
