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

As the human, you can also drive the tracker from the prompt bar:

```text
/tasks                      # show tracker state
/tasks clear                # clear all entries (kills a stuck spinner)
/tasks done <label>         # manually mark one finished (or: /tasks fail <label>)
```

The widget is rendered with the session's theme (accent spinner and marks, dim durations and notes), so it matches whatever theme pi is running — including custom themes from `<agent-dir>/themes/`.

While a task runs, the label spins (braille loader, 120 ms) with its elapsed time and latest note. The running task can push live progress — updates the widget only, never wakes the agent:

```bash
curl -s "http://127.0.0.1:<port>/progress?token=<t>&label=npm%20tests" -d '12/17 checks passed'
```

When a `[task-notify] <label>, exit=N` signal arrives, the matching task auto-completes (✓/✗) immediately — even if the wake lands mid-turn (then it queues and starts your next turn when the current one ends). Unmatched wakes still flash. Finished entries clear after a minute.

Watchers unconfirmed for over 24h restore as ✗ stale instead of spinning forever after a restart; a session killed mid-wait leaves at most one stale spinner, clearable with `/tasks clear`.

## State & cleanup

- Durable per-session state: `~/.local/state/pi-notify/<session>/` — `token`, `port`, and `tasks.json`. It survives `/reload` and pi restarts: on restart the extension re-binds the saved port first and restores the saved token, so **already-running watchers keep working**, and waiting tasks reappear in the widget. `tasks.json` is removed when the tracker empties.
- Per-process spool: `<session>/runtime-<pid>/spool/`, removed on clean shutdown. A killed (`kill -9`) pi may leave a small `runtime-*` dir — safe to delete.
- Multiple sessions: each session label gets its own durable dir, port, and token; a signal wakes only its own session.

## Verify

```bash
bun run test.ts   # standalone asserts, no pi needed
```

Live check: start pi, call `notify_url`, curl the webhook — the message appears and the agent responds.
