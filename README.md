# pi-task-notify

Wake an idle [pi](https://github.com/earendil-works/pi-coding-agent) session when an external task finishes — no polling, no timeout loops. A localhost webhook (or a dropped file) injects a `[task-notify] …` user message that starts a normal agent turn.

## Install

```bash
./install.sh   # symlinks extension + skill into ~/.pi/agent; restart pi
```

## Usage

Ask the agent to run something long. It calls the `notify_url` tool, then backgrounds the task like:

```bash
nohup bash -c 'npm test 2>&1 | tee /tmp/tests.log; curl -s -m 5 "<webhook>" -d "tests, exit=$?"' >/dev/null 2>&1 &
```

…and ends its turn. When the curl fires, the session wakes with `[task-notify] tests, exit=0` and continues. `pi` sub-agents don't need this — the built-in background-agent mechanism already wakes the session.

## Signals

- `POST http://127.0.0.1:<port>/notify?token=<t>` with a one-line text body (2 KB cap)
- Drop `done*.json` (`{"label": "...", "note": "..."}`) or any file into the session's spool dir

Wrong/missing token → 404. GET → 405. Each pi session gets its own port (from 7799 up) and token; a signal wakes only its own session.

## Waiting-on widget

The extension also renders a live **waiting on** widget above the editor. Calling `notify_url {"label": "npm tests", "note": "unit suite"}` registers the task in the widget and returns the webhook in one step; `task_track` inspects and updates it:

```bash
task_track {"action":"update", "label":"npm tests", "note":"65%"}     # progress note
task_track {"action":"done"|"failed", "label":"npm tests"}            # manual complete (no webhook case)
task_track {"action":"list"|"clear"}
```

When a `[task-notify] <label>, exit=N` wake arrives, the matching task auto-completes (✓/✗; unmatched wakes still flash) and the entry clears after a minute. Ticks every second while tasks are pending.

## State & cleanup

- Runtime state: `~/.local/state/pi-notify/<session>-<pid>/` (token + spool dir), deleted on clean session shutdown. A killed (`kill -9`) pi may leave a small empty dir behind — safe to delete.
- Note: several sessions share `~/.local/state/pi-notify`; each subdir is namespaced by pid.

## Verify

```bash
bun run test.ts   # standalone asserts, no pi needed
```

Live check: start pi, call `notify_url`, curl the webhook — the message appears and the agent responds.
