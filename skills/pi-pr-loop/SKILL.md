---
name: pi-pr-loop
description: PR review loop — watch a GitHub PR with pr_watch and work every review finding until each is fixed with a linked reply or explicitly acknowledged. Use when opening a PR for review, when asked to "watch this PR", "arm the review watcher", run the "PR review loop", or handle "reviewer feedback" until all threads are addressed.
---

# PR review loop (pi-pager `pr_watch`)

Waiting on a reviewer is a watch, not a polling job. The pi-pager extension hosts the GitHub event listener itself — no curl, no nohup, no hand-wired `gh event listen` that dies with the turn.

## Arm

1. Open the PR, then:
   ```
   pr_watch {"action":"start","prUrl":"https://github.com/OWNER/REPO/pull/N"}
   ```
   It snapshots current PR state (pre-arm changes never wake you), registers a **waiting** tracker entry, and spawns the listener. Throws with gh's real stderr if auth/PR is bad or the PR is already merged/closed.
2. Never hand-wire `gh event listen` + curlTail in a session that has `pr_watch`. Arm-time curls are the classic false alarm; nohup'd watchers are the classic silent death.

## On each wake

Wakes arrive as **plain messages** (`PR #N review — review submitted by alice. Fetch reviewThreads…`) and never auto-complete the tracker. Review/state events wake instantly; in-thread replies (GitHub pushes no event for those) within ~60s. In that turn:

1. Fetch everything outstanding:
   ```
   gh pr view <url> --json reviews,comments,state,reviewDecision
   gh api graphql -f query='query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){reviewThreads(first:100){nodes{id isResolved isOutdated comments(first:10){nodes{id author{login} body url}}}}}}}' -f owner=OWNER -f name=REPO -F num=NUM
   ```
2. Work **every** unresolved thread — one reply per thread:
   - Fix → push → reply on the thread with the commit link:
     ```
     gh api repos/OWNER/REPO/pulls/NUM/comments/<commentId>/replies -f body="Fixed in <short-hash> (<branch>). <!-- pi:loop -->"
     ```
   - Not fixing → reply the decision and reason:
     ```
     gh api repos/OWNER/REPO/pulls/NUM/comments/<commentId>/replies -f body="Acknowledged — real potential issue, choosing not to fix because <reason>. <!-- pi:loop -->"
     ```
   - **Always include `<!-- pi:loop -->`.** The watcher ignores marked comments, so your own replies don't wake you. A reply without the marker costs one redundant wake.
3. End your turn. Never sleep/poll — that is what the watch replaces.

## Exit

`pr_watch {"action":"stop","prUrl":…}` only when: the PR merged/closed (the watch also stops itself and completes the tracker), or the PR is approved **and** every thread is resolved or carries your marked reply.

## Fallback (no pr_watch — non-pi agents, old installs)

`pager {"label":"PR #N review"}`, then run with a **host-owned** runner (proc, launchd), never a turn-scoped `nohup … &`:

```
gh event listen --resource <url> --count 1 --event com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1 --timeout 6h; <curlTail>
```

`--timeout 6h` so a quiet PR still wakes you (exit=8) instead of the watcher dying silently; re-arm after each cycle. `gh event listen` drops events while disconnected — always re-read PR state right after arming or restarting a listener.

## Housekeeping

- Subscriptions are shared per PR+event types, expire after 24h, and are account-limited: `gh event subscription list` to inspect, `gh event subscription delete <id>` for orphans. `pr_watch stop` deliberately leaves the subscription (another session may share it).
- If the event stream won't stay up (preview not enabled, GHES repo, subscription cap), the watch degrades to poll-only (≤60s latency) and says so in the tracker note — wakes keep working.
