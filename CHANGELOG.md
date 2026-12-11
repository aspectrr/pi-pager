# Changelog

## 1.1.0 - 2026-12-11

- `pr_watch` tool: hosted GitHub PR review watcher. One supervised `gh event listen --follow` child per watched PR (instant wakes on `review.submitted`/`state.changed`), plus a 60s poll that catches in-thread replies (no push event exists for those) and anything dropped while the stream reconnects.
- Watcher supervision: crashes respawn with backoff and a catch-up poll; five fast deaths degrade to poll-only instead of looping. Watch specs persist in `pr-watch.json` and re-arm after `/reload` or restart; merged/closed PRs auto-stop the watch.
- The agent's own replies (marked `<!-- pi:loop -->` per the new `pi-pr-loop` skill) never count as news, so the loop can't wake itself.
- `pi-pr-loop` skill: the review loop — arm, fetch reviewThreads, reply on every unresolved thread (fix + commit link, or why won't-fix), stop when approved/merged and threads are addressed. Includes the hand-wired fallback recipe for sessions without the extension.
## 1.0.0 - 2026-12-07

- First public release (formerly `pi-task-notify`).
- Webhook + file-spool wakes that start a real agent turn.
- Live themed "waiting on" widget with braille spinner, elapsed time, notes, ✓/✗ marks.
- `/progress` endpoint for live widget updates without waking.
- `/tasks` command and `task_track` tool; restart- and `/reload`-resilient state.

## 1.0.1 - 2026-12-07

- Drop install.sh — `pi install npm:pi-pager` is the only install path.
- Rename the `/tasks` slash command to `/pager` (same subcommands: list, clear, done|fail).
