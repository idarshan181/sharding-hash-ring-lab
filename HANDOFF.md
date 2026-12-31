# Hand-off: Sharding lab (modulo vs hash ring)

Built in auto mode from brief 01. Every ticket T0–T5 is done and reviewed. `make test` passes 47 tests, `make test-int` passes 6 on Postgres 18, and the click flow passed on the real stack at 1280 × 800 and 390 × 844.

## Run it

    make up      # five Postgres 18 shards (127.0.0.1:9011-9015) + app, about 15 s
    open http://localhost:8001
    make down    # stop and wipe all shard data

Also available: `make test`, `make test-int`, `make typecheck`, `make dev` (server on the host with `node --watch`), `make logs`.

## What works

Each brief click-flow step, driven in headless Chromium against the real stack. The numbers below are from the 1280 px run; the 390 px run matched.

1. **Load.** LIVE stamp, three empty bins, "Sorting by modulo", routing slip "Nothing sorted yet.".
2. **Post one user.** One INSERT parcel from the router to shard 2. Shard 2 goes from 0 to 1. The slip shows `1 % 3 = 1 → shard 2`.
3. **Post 10,000 users.** The write buttons lock. The counter and bar fill per batch. The bins end at 33.3% each.
4. **Find user.** Id 7 sends one SELECT parcel and prints a user label. Id 99999999 shows "User not found".
5. **Show 10 users / Tally every bin.** One parcel per shard each time. The receipt shows the labels, or `10,001 users` with 3,333 / 3,334 / 3,334 per shard.
6. **Open one more bin (modulo).** Hold notice on, a fourth bin drops in as Joining, at most 8 parcels travel bin to bin, and the "Rows moved" board counts up. It ends at "Moved 7,500 of 10,001 rows (75.0%)" with "Verified: yes". Each bin ends at 25%.
7. **Hash ring.** The toggle shows "Switching…" and runs a migration (7,517 rows, 75.2%, from the flow above). Then the ring dial shows. Emptying the bins keeps ring mode. Post one user (needle at `0x755aeb3e`), empty, post 10,000 and open a bin: "Moved 2,496 of 10,000 rows (25.0%)", verified.
8. **Error.** A sixth shard returns 409. The page shows a red line "ERROR Already at the maximum of 5 shards" in the day book and the same message in the receipt.

`tests/clickflow.mjs` drives these steps at 1280 × 800 and 390 × 844 against a running app. It empties every bin. Run it with `node tests/clickflow.mjs` (set `PLAYWRIGHT_PATH` if Playwright is not installed here, `SHOTS=<dir>` for screenshots).

The brief says "about 7,500" and "about 2,500" moved. The exact values on ids 1..10,000 are 7,499 (an id stays only when `id % 12` is 0, 1 or 2) and 2,496.

## Decisions made without asking

Each one is explained in [PLAN.md, "Decisions made without asking"](PLAN.md#decisions-made-without-asking).

1. Language TypeScript on Node 24 with native type stripping, Fastify 5.
2. Name `sharding-hash-ring-lab`.
3. Claude wrote all code; you do the walkthrough and fill in the predictions.
4. Postgres 18 on ports 9011–9015; API and page on 8001.
5. xxHash32 is written in `server/src/hash.ts`. Plain FNV-1a put 60% of keys on one shard.
6. `RING_SEED = 5`. With 100 vnodes per shard, the brief's ±15% and 2,500 ±10% hold for only about half of all seeds.
7. `plan(from, to, ids)` takes two rules, so one migration path covers both "add a shard" and "switch strategy".
8. The migration moves rows from where they are, and saves a `migration` record first. `init()` resumes it after a crash.
9. Added `GET /api/ring` for the ring diagram.
10. `PACE_MS = 25` between batches, so the bars visibly fill.
11. Generate, add-shard and strategy calls wait until the work is done.
12. Integration tests use one container with five databases.
13. Query counters and activity live in memory.

Decided during the build (in [TICKETS.md, Notes](TICKETS.md#notes)):
- One synchronous `busy` flag serialises generate, migrate and reset. Inserts are counted while in flight, and a migration or reset waits for them to land first.
- A migration that throws, or fails to verify, keeps writes paused and keeps its record. The page then shows "Migration interrupted: restart the server to resume", and a restart resumes the migration.
- While a migration runs, `total_users` and `count.total` report distinct rows. Rows sit on two shards between the copy and the delete.

## Review findings rejected

Each has its reason in [TICKETS.md, "Review findings rejected"](TICKETS.md#review-findings-rejected).

- T0: the 5432 guard message when `docker compose config` fails. Same guard as the other labs.
- T1: the `Buffer` global in `hash.ts`. The server only runs on Node.
- T1: an id ≤ 0 guard in `route()`. HTTP accepts only positive ids.
- T1: inlining the `hex` variable. It reads more clearly as is.
- T1: unexporting `Calculation` and `Vnode`. T2 and T3 use them.
- T2: named adapter types for `clock`, `sleep` and `random`. They are injected functions already.
- T2: removing `Math.max(from.n, to.n)`. It keeps `migrate` correct for any two rules.
- T2: random row order in the fakes. Nothing depends on order.
- T2: gate hooks in `MemShardDb`. Tests wrap the fake instead.
- T4: a shared `gate()` test util. It is four lines per file.
- T4: flattening the `let`s in `insert`. The `finally` needs them.

## The page

`viz/` was rewritten from scratch in December 2026 and was inspired by `DarshanGupta17/sharding`. It is a postal sorting office: paper ground, one colour per database, system fonts, no gradients or shadows.

- **Top to bottom:** masthead with the facts, service counter (all controls), the "Rows moved" board (the main result), the sorting floor (router, belt, five bins at most, balance strip), then routing slip, counter receipt and day book.
- **Ring dial.** In ring mode it sits left of the bins. Each arc is one virtual node's share, coloured by shard. The last key has a needle, its owner arc stands out, and a dashed arc shows the clockwise walk.
- **Parcels** follow the belt drawn by the stylesheet (`route()` in `viz/app.js`). `prefers-reduced-motion` turns them off.
- **Phone (under 720 px).** Order is board, floor, counter, paperwork. Bins stack and the belt runs down their left side. The hold notice is pinned to the top.

Left as is:
- At 1280 × 800 in ring mode, the bottom of the bins can sit just below the fold.
- Done: on a phone the counter comes before the bins, so tab order matches what you see.

## Not done or not checked

- No crash button in the UI. Crash recovery is shown only by tests 15, 16 and 24.
- The WebSocket-drop-during-migration case was not re-checked on the rewritten page.
- The Lane B worktree is still at `.claude/worktrees/agent-a4e6f927b92149081`, locked and git-excluded. Its branch is merged, so you can remove it with `git worktree remove --force` when you like.
