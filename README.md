# pi-pager
[![npm](https://img.shields.io/npm/v/pi-pager)](https://www.npmjs.com/package/pi-pager) [![license](https://img.shields.io/npm/l/pi-pager)](LICENSE)
<p align="center">
  <img src="assets/demo.gif" alt="pi-pager demo: an idle pi session gets woken by a webhook the moment a background build finishes" width="100%">
</p>

**pi-pager** wakes an idle [pi](https://github.com/earendil-works/pi-coding-agent) session when an external task finishes — no polling, no timeout loops. Hand the agent a long task, end the turn, and a localhost webhook taps it on the shoulder the moment it's done, with a live **waiting on** widget spinning above the editor the whole time. It also hosts GitHub PR review watchers (`pr_watch`): instant wakes when a review or state change lands, so agents can iterate on reviewer feedback without hand-wiring listeners.

## Why

Agents are terrible at waiting. Left alone they poll with `sleep` loops, burning tokens and turns to learn nothing. pi-pager replaces that with the thing computers actually invented for this: a notification. The agent arms a webhook, ends its turn (zero cost while waiting), and gets woken by a `[pager] …` message that starts a normal turn. A built-in gate even blocks foreground `sleep` polling while a wake is armed, because models verify launches out of habit.

## Install

```bash
pi install npm:pi-pager
```

Restart pi (or `/reload`). The extension registers `pager` for arming wakes and `task_track` for inspecting them.

## Usage

Ask for something long. `pager {"label":"npm tests"}` tracks it and returns a `curlTail` that captures the exit code. Append that tail after the job in a host-owned runner, then end the turn. With the `proc` tool, for example:

```text
proc {"action":"start","name":"npm tests","command":"npm test > /tmp/tests.log 2>&1; code=$?; curl -fsS -m 5 --retry 5 --retry-delay 30 --retry-all-errors '<webhook>' -d \"npm tests, exit=$code\""}
```

If `proc` is unavailable, use an external job runner (CI, launchd, systemd). A `nohup ... &` child launched by a Pi bash tool may die when the tool or turn ends, before it can curl. When the curl fires, the session receives `[pager] npm tests, exit=0` and the widget flips to ✓. Progress can update the widget without waking the agent through `/progress`. Pi sub-agents already have their own wake mechanism.

## PR review watching

`pr_watch` runs the whole review loop without external processes:

```
pr_watch {"action":"start","prUrl":"https://github.com/OWNER/REPO/pull/N"}
pr_watch {"action":"list"}
pr_watch {"action":"stop","prUrl":…}
```

`start` snapshots the PR (pre-arm changes never wake you), spawns one supervised `gh event listen --follow` child, and polls every 60s for what GitHub doesn't push — replies inside existing review threads. Crashes respawn with backoff and a catch-up poll; specs persist in `~/.local/state/pi-pager/<session>/pr-watch.json` and re-arm after `/reload` or restart; merged/closed PRs auto-stop the watch. The tracker entry stays waiting until `stop` or merge; wakes arrive as plain messages and never auto-complete it. Replies you post with the `<!-- pi:loop -->` marker (see the `pi-pr-loop` skill) never count as news, so the loop can't wake itself.

If the event stream won't stay up (preview not enabled for the account, GHES repo, subscription cap), the watch degrades to poll-only ≤60s latency and says so in the tracker note.

## Signals

- `POST http://127.0.0.1:<port>/notify?token=<t>` with a one-line text body (2 KB cap)
- `POST …/progress?token=<t>&label=<label>` — widget-only note update, never wakes
- Drop `done*.json` (`{"label": "...", "note": "..."}`) into the current session's spool dir. Write a hidden temp file there, then atomically rename it to a unique `done-*.json` name to avoid a partial read.

Wrong or missing token → 404. Each session gets its own port (from 7799 up) and token. HTTP `ok` confirms receipt by the webhook, not that Pi has processed the queued message; check the job log if an expected wake never arrives.

## The waiting-on widget

Calling `pager` registers the task; `task_track` inspects and updates it:

```bash
task_track {"action":"update", "label":"npm tests", "note":"65%"}   # progress note
task_track {"action":"done"|"failed", "label":"npm tests"}          # manual complete
task_track {"action":"list"|"clear"}
```

The widget renders with your session theme (accent spinner, dim notes) and animates a braille spinner with elapsed time. As the human you can drive it from the prompt bar:

```text
/pager                  # show tracker state
/pager clear            # clear all entries (kills a stuck spinner)
/pager done <label>     # manually mark one finished (or: /pager fail <label>)
```

Wakes auto-complete their matching label even when they land mid-turn (then queue and start your next turn when it ends). Finished entries clear after a minute.

## State & cleanup

- Durable per-session state: `~/.local/state/pi-pager/<session>/` — `token`, `port`, `tasks.json`. The extension re-binds the port and restores the token after `/reload` or restart. Jobs must also survive independently, and the curl retries bridge brief restart windows.
- Per-process spool: `<session>/runtime-<pid>/spool/`, removed on clean shutdown; request a new path after restart. Pre-existing files in the current runtime's spool are drained at startup. A `kill -9`'d Pi may leave a small `runtime-*` dir.
- Waiting tasks unconfirmed for >24h restore as ✗ stale instead of spinning forever.

## Verify

```bash
bun run test.ts   # standalone asserts, no pi needed
```

Live check: start pi, call `pager`, POST to its webhook — the message appears and the agent responds.

## License

[MIT](LICENSE)
