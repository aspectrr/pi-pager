#!/usr/bin/env bash
# Symlink the extension + skill into pi. Repo stays the source of truth.
set -euo pipefail
cd "$(dirname "$0")"

PI_DIR=~/.pi/agent
mkdir -p "$PI_DIR/extensions" "$PI_DIR/skills"

install_link() { # <target> <link-path>
  if [ -e "$2" ] && [ ! -L "$2" ]; then
    echo "refusing to replace real file/dir: $2" >&2
    exit 1
  fi
  ln -sfn "$1" "$2"
}

install_link "$PWD/task-notify.ts" "$PI_DIR/extensions/task-notify.ts"
install_link "$PWD/skills/task-notify" "$PI_DIR/skills/task-notify"

echo "installed. restart pi (or /reload) to load the extension."
