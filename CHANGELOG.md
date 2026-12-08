# Changelog

## 1.0.0 - 2026-12-07

- First public release (formerly `pi-task-notify`).
- Webhook + file-spool wakes that start a real agent turn.
- Live themed "waiting on" widget with braille spinner, elapsed time, notes, ✓/✗ marks.
- `/progress` endpoint for live widget updates without waking.
- `/tasks` command and `task_track` tool; restart- and `/reload`-resilient state.

## 1.0.1 - 2026-12-07

- Drop install.sh — `pi install npm:pi-pager` is the only install path.
- Rename the `/tasks` slash command to `/pager` (same subcommands: list, clear, done|fail).
