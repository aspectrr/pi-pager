# pi-pager
[![npm](https://img.shields.io/npm/v/pi-pager)](https://www.npmjs.com/package/pi-pager) [![license](https://img.shields.io/npm/l/pi-pager)](LICENSE)
<p align="center">
  <img src="assets/demo.gif" alt="pi-pager demo: an idle pi session gets woken by a webhook the moment a background build finishes" width="100%">
</p>

**pi-pager** wakes an idle [pi](https://github.com/earendil-works/pi-coding-agent) session when an external task finishes — no polling, no timeout loops. Hand the agent a long task, end the turn, and a localhost webhook taps it on the shoulder the moment it's done, with a live **waiting on** widget spinning above the editor the whole time.

## Why

Agents are terrible at waiting. Left alone they poll with `sleep` loops, burning tokens and turns to learn nothing. pi-pager replaces that with the thing computers actually invented for this: a notification. The agent arms a webhook, ends its turn (zero cost while waiting), and gets woken by a `[pager] …` message that starts a normal turn. A built-in gate even blocks foreground `sleep` polling while a wake is armed, because models verify launches out of habit.

## Install

```bash
pi install npm:pi-pager        # npm
# or, from a clone:
./install.sh                   # symlinks extension + skill into ~/.pi/agent
```

Restart pi (or `/reload`). That's it — the extension registers two tools (`notify_url`, `task_track`) and a skill that teaches your agent the pattern.

## Usage

Ask for something long. The agent calls `notify_url {"label": "npm tests"}` — one call registers the task in the widget *and* returns a ready-to-paste webhook tail — then backgrounds the task and ends its turn:

```bash
nohup bash -c 'npm test 2>&1 | tee /tmp/tests.log; curl -s -m 5 "<webhook>" -d "npm tests, exit=$?"' >/dev/null 2>&1 &
```

When the curl fires, the session wakes with `[pager] npm tests, exit=0`, the widget flips to ✓, and the agent picks up where it left off. A running task can stream live progress to the widget (no wake) via the `/progress` endpoint, so you watch `step 3/5` tick by while the agent stays idle. `pi` sub-agents don't need this — the built-in background-agent mechanism already wakes the session.

## Signals

- `POST http://127.0.0.1:<port>/notify?token=<t>` with a one-line text body (2 KB cap)
- `POST …/progress?token=<t>&label=<label>` — widget-only note update, never wakes
- Drop `done*.json` (`{"label": "...", "note": "..."}`) or any file into the session's spool dir

Wrong or missing token → 404. Each session gets its own port (from 7799 up) and token; a signal wakes only its own session.

## The waiting-on widget

Calling `notify_url` registers the task; `task_track` inspects and updates it:

```bash
task_track {"action":"update", "label":"npm tests", "note":"65%"}   # progress note
task_track {"action":"done"|"failed", "label":"npm tests"}          # manual complete
task_track {"action":"list"|"clear"}
```

The widget renders with your session theme (accent spinner, dim notes) and animates a braille spinner with elapsed time. As the human you can drive it from the prompt bar:

```text
/tasks                  # show tracker state
/tasks clear            # clear all entries (kills a stuck spinner)
/tasks done <label>     # manually mark one finished (or: /tasks fail <label>)
```

Wakes auto-complete their matching label even when they land mid-turn (then queue and start your next turn when it ends). Finished entries clear after a minute.

## State & cleanup

- Durable per-session state: `~/.local/state/pi-pager/<session>/` — `token`, `port`, `tasks.json`. Survives `/reload` and restarts: the extension re-binds the saved port and restores the token, so **already-running watchers keep working**.
- Per-process spool: `<session>/runtime-<pid>/spool/`, removed on clean shutdown. A `kill -9`'d pi may leave a small `runtime-*` dir — safe to delete.
- Waiting tasks unconfirmed for >24h restore as ✗ stale instead of spinning forever.

## Verify

```bash
bun run test.ts   # standalone asserts, no pi needed
```

Live check: start pi, call `notify_url`, curl the webhook — the message appears and the agent responds.

## License

[MIT](LICENSE)
