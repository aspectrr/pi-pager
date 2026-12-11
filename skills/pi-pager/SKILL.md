---
name: pi-pager
description: Wake this pi session when a backgrounded or external task finishes, instead of polling with timeouts, and show what you're waiting on in the waiting-on widget. Use when you want to run a long command (build, test suite, deploy, batch job) without sitting in a sleep/timeout loop, when you see "[pager]" messages, when the user says "notify me when done", "webhook", "wake up when it finishes", or asks what you're waiting on.
---

# pi-pager

This session has a local webhook + file spool (from the `pi-pager` extension) and a live "waiting on" widget above the editor. A signal arrives as a `[pager] ...` user message and starts a turn — no polling needed. Finished tasks show as ✓/✗ in the widget for a minute.

## When to use

Any external command you expect to run longer than ~30 seconds where you would otherwise loop on timeouts: test suites, builds, deploys, batch jobs. If the task is a pi sub-agent, use the background-agent mechanism instead — it already wakes you.

## Procedure

1. Call `pager` with a label — one call registers it in the widget and returns a ready-to-append `curlTail`:

   ```
   pager {"label":"npm tests", "note":"unit suite"}
   ```

2. Run the job outside the turn-scoped shell. Append the returned `curlTail` after the job command; if the `proc` tool is available, launch it there (label must match):
   ```
   proc {"action":"start","name":"npm tests","command":"npm test > /tmp/npm-tests.log 2>&1; code=$?; curl -fsS -m 5 --retry 5 --retry-delay 30 --retry-all-errors '<webhook>' -d \"npm tests, exit=$code\""}
   ```
   Otherwise give that command to an external job runner (CI, launchd, systemd). `nohup ... &` inside a Pi bash tool can die with the tool or turn, even if the launch reports success.

   Live progress while it runs (updates the widget, does NOT wake the agent):

   ```bash
   curl -s "<progressUrl>&label=npm%20tests" -d '12/17 checks passed'
   ```
3. END YOUR TURN. Do not sleep, poll, or check on the task — the `[pager] <label>, exit=N` wake message starts your next turn; read the log and continue.

Tracking survives `/reload` and pi restarts: the widget restores waiting tasks and the webhook reuses its port+token. This only helps jobs that independently survive; curl retries bridge brief restart windows.

Update a running task's progress with `task_track {action:"update", label:..., note:"65%"}`. If a task finished without a webhook (session restarted, curl failed), mark it yourself: `task_track {action:"done"|"failed", label:...}`.

No HTTP available? Write to a hidden temp file in the current `spoolDir`, then rename to a unique `done-*.json` name; the watcher ignores hidden files and processes completed files. Fetch a new `spoolDir` after a session restart.

## PR review watching

Watching a GitHub PR for reviewer feedback? Use the `pr_watch` tool — the extension hosts the `gh event listen` child itself, so there is no curl to mis-wire and no nohup to die with the turn:

```
pr_watch {"action":"start","prUrl":"https://github.com/OWNER/REPO/pull/N"}
```

Review/state events wake instantly; in-thread replies ≤60s (GitHub pushes no event for those). The tracker stays waiting until `stop` or merge — wakes arrive as plain messages and never auto-complete it. On each wake: fetch reviewThreads, reply on every unresolved thread (fix + commit link, or why won't-fix) with the `<!-- pi:loop -->` marker, end turn. Full loop incl. a fallback recipe for sessions without the extension: the `pi-pr-loop` skill.

## Pitfalls

- The webhook payload's label (text before the first comma) must match the tracked label — that's how auto-complete matches.
- Include `exit=N` with the actual job status — nonzero marks the task failed. Save `$?` before running curl.
- Log task output to a file; the webhook payload is capped at 2048 bytes.
- One notify per task. Never fire inside a loop.
- A wake that arrives while you're mid-turn auto-completes the tracker immediately, but the message queues and only reaches you when the current turn ends — don't assume the wake is lost because it didn't interrupt you.
- If a task finished without a wake firing (session exited, curl failed), clear the stuck entry yourself: `task_track {"action":"done","label":...}` (or `/pager clear` for the human).
- HTTP `ok` means the webhook handler received the signal, not that the agent has already processed the queued message. If a timer's wake is missing, check its output file or runner log first.
- Never fire the webhook curl at arm time — curl belongs to the job's exit (`code=$?;` first). An arm-time curl is a false alarm (observed in the wild on a PR watcher).
- `gh event listen` drops events while disconnected — re-read PR state right after arming or restarting a listener (pr_watch does this for you).
