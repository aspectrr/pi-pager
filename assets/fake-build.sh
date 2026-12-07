#!/usr/bin/env bash
# Fake slow build for the pi-pager demo: ~10s, streams progress, exits 0.
# Usage: fake-build.sh [progressUrl]
PROGRESS="${1:-}"
for i in 1 2 3 4 5; do
  sleep 2
  if [ -n "$PROGRESS" ]; then
    curl -s -m 5 "$PROGRESS" -d "step $i/5: compiling" >/dev/null
  fi
done
echo "fake build complete"
