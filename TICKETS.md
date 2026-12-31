# Tickets: Sharding lab

Vertical slices from [PLAN.md](PLAN.md). A ticket starts only when every ticket in "Blocked by" is done.

How to work a ticket:
1. Set its status to `in progress`.
2. Write the failing tests first, then the code, until the ticket's tests and all earlier tests pass (`make typecheck` and `make test`).
3. Commit with the ticket id in the message, e.g. `T1: xxhash32, modulo and ring routing, plan`.
4. Set its status to `done`, fill in the commit hash, and add one line to "Notes" for anything the next ticket must know.

Run mode: two lanes. Lane A is the backend chain T1 to T4. Lane B is T5, built in a worktree against the API contract in PLAN.md once T0 is done. After each ticket a spec reviewer and a standards reviewer read its diff; findings are applied or rejected below with a reason. Merge, drive the click flow on the real stack, push once at the end.

| # | Ticket | Blocked by | Lane | Status | Commit |
|---|---|---|---|---|---|
| T0 | Scaffold | none | – | done | fde89be, ad0a37f |
| T1 | Hash and routing | T0 | A | done | feed394, review 4f80a9f |
| T2 | Cluster on in-memory fakes | T1 | A | done | 1c3e707, review 46eb7b0 |
| T3 | Postgres adapters, routes, WebSocket | T2 | A | done | ea33b3b, review f6a6644 |
| T4 | Integration tests | T3 | A | done | d94759e, review 50900d8 |
| T5 | Visualiser | T0 | B | done | 9a3dcbb, review 1e6c48d |

## What each ticket delivers

**T0 Scaffold.** From `~/Developer/system-design`, run `bin/new-project.sh 01 sharding-hash-ring-lab typescript "Sharding lab: modulo vs hash ring"`. It keeps this PLAN.md and TICKETS.md and creates the private GitHub repo. Then add `server/package.json`, `tsconfig.json`, `vitest.config.ts`, `vitest.int.config.ts`, `Dockerfile`; replace the template `postgres` service in `compose.yaml` with `shard-1` … `shard-5` (Postgres 18, user/password/db `shard`, host ports `127.0.0.1:9011–9015`, one volume each, health checks) and the `app` service from PLAN.md. Makefile: `up` adds `--build`; add `test-int`, `typecheck`, `logs`; `dev` as PLAN.md says; `test` keeps the host-port-5432 guard. `.env.example`: `SHARD_URLS`, `PORT`, `PACE_MS`. A stub `buildApp` serves `GET /api/status` and `viz/` at `/`. **Check:** `make up` starts six services healthy and `curl localhost:8001/api/status` returns JSON.

**T1 Hash and routing.** `hash.ts`, `router.ts`. Tests 1–7. **Check:** `make test` runs tests 1–7 green.

**T2 Cluster on in-memory fakes.** `store.ts`, `memStore.ts`, `users.ts`, `events.ts`, `cluster.ts` with every rule in PLAN.md "Migration" and "Other rules", the crash hooks, `init()` resume. Tests 8–20. **Check:** tests 8–20 green; removing the `migration` record save or the ON CONFLICT copy each fails at least one test.

**T3 Postgres adapters, routes, WebSocket.** `pgStore.ts` (schema creation on start, `cluster_state` on shard 1, `reserveIds` as one atomic `UPDATE … RETURNING`), `app.ts` with every route and the `/ws` contract, `main.ts`. Tests 21–22. **Check:** `make up`, then `POST /api/users/generate` and `POST /api/shards/add` on the real stack return `verified: true`, and `GET /api/users/count` totals 10,000.

**T4 Integration tests.** `test/integration.test.ts` against Postgres 18 from testcontainers (`make test-int`). Tests 23–26. **Check:** `make test-int` green.

**T5 Visualiser.** `viz/index.html`, `app.js`, `style.css`, plain JS, no build step, served at `/`. Built to the brief's screen and PLAN.md's API contract. The page was rewritten from scratch in December 2026 and was inspired by `DarshanGupta17/sharding`; its layout and wording are described in HANDOFF.md "The page". The original ticket asked for:
- Header "PostgreSQL Sharding Visualizer", LIVE / OFFLINE badge, chips "Modulo routing" or "Consistent hash ring", "N active shards", "N users", the formula.
- Three columns 22 / 48 / 30 on desktop; one column under 600 px in the order architecture, controls, details.
- Controls: "Add new user" (primary), "Generate 10,000 users", bulk progress (`n / 10,000`, users/sec, bar), Strategy toggle Modulo / Ring, "User ID" + "Search", "Fetch 10 users", "Count all users", "Add 1 more shard", "Reset" with inline confirm, banner "Writes paused — migration in progress", explainer `<pre>` starting "Awaiting operation…".
- Architecture: "Router" node ("WebSocket + <strategy>") above shard cards (`SHARD n`, PostgreSQL tag, ONLINE, `n users`, `p%` + bar, `queries: n`, activity word). New card pops in over 450 ms. Ring mode: ring diagram above the cards from `GET /api/ring`, vnodes coloured by shard, last key's position marked.
- Dots: green INSERT, teal SELECT router → shard, 680 ms; amber migration dots card → card; one dot per shard for sample and count. `prefers-reduced-motion` turns dots off.
- Right column: live event log (last 30, coloured by kind) and "Operation details" (user cards, lists, per-shard counts, migration summary "Moved X of Y rows (Z%)").
- Errors: red log line and the message in details. No `alert()`. Keyboard reachable, visible focus, text ≥ 14 px, key numbers ≥ 28 px.
**Check:** every step of the brief's click flow (1–8) gives the named visible change against the mock, at 1280 px and 390 px.

## Notes

- T1: modulo 3 -> 4 on ids 1..10,000 moves exactly 7,499, not 7,500 (2,501 ids have id%12 in 0..2 and stay); T2 test 11 must assert 7,499. Ring 3 -> 4 moved and balance numbers are in the T1 commit report. `route`, `plan`, `ringNodes`, `formula`, `VNODES_PER_SHARD`, `Rule` are exported from router.ts; `xxh32` from hash.ts.

- T2: ShardCluster takes `{shards[5], state, events, clock, sleep, paceMs, random, faults?}`; every public method (insert, generate, get, sample, count, addShard, setStrategy, reset, status, shards) throws `ClusterError(status, message)` and also emits `operation_error`; `get` returns null when missing, `sample`/`count` fan out over active shards. `moving`/`moved` count distinct ids found off their destination shard (where rows are), not `plan()` output, so a resumed migration reports the real work; they equal `plan()` in a normal run (7,499 modulo). MemShardDb/MemStateStore expose public `rows`/`state` for tests; `EventBus.subscribe(listener)` is what T3 wires to WebSocket clients.

- T3: routes and /ws match the PLAN contract; every error body is `{"error"}` (validation 400, malformed JSON 400, ClusterError status, else 500 "Internal error"). `PgStateStore.createSchema()` and `createSchema(pool)` run in main.ts before `cluster.init()`. `reserveIds` is a single `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`. T4 can build `ShardCluster` on `PgShardDb(pool)` + `PgStateStore(pool)` the same way main.ts does. `routing_formula` for ring now ends `, seed 5)` (PLAN updated).
- T4: `make test-int` starts one `postgres:18-alpine` container, creates `shard_1`..`shard_5`, and takes about 9 s. Each test opens fresh pools and `afterEach` closes them (a single Postgres runs out of connections otherwise); `beforeEach` resets all shards and clears `cluster_state`. Test 24 runs for both `afterCopy` and `afterSwitch`. One extra test shows 50 concurrent inserts get distinct ids.
- T5: viz/ is built against PLAN.md only (checked on a Node mock, not the real stack). It needs shard `status` as `online`/`joining`, `calculation.hash` for the ring marker, and refetches `/api/ring` on strategy or shard_count change; ring ticks are placed at hash / 2^32.
- Click flow on the real stack: after a migration the page stayed locked. Every `status` sent inside `run()` (and the `POST /api/strategy` response) said `migrating: true`, because `busy` was still `migrate`. `run()` now publishes the released state after it clears `busy`, and `setStrategy` reads its response status after `run()`. Tests 11 and 18 assert it.

## Review findings rejected
- T0, `Makefile` 5432 guard prints "host port 5432 is mapped" when `docker compose config` itself fails (spec review): kept. Same guard as the other labs; a broken compose file fails loudly anyway, and splitting the message adds lines for a case `make up` already reports.
- T1, `hash.ts` relies on the Node global `Buffer` (standards review): kept. The server only runs on Node 24.
- T1, `route()` has no guard for id ≤ 0 (standards review): kept. The HTTP routes accept only positive integers (T3), and ids come from the counter, which starts at 1.
- T1, inline the display-only `hex` variable in `router.ts` (standards review): kept. A named value reads more clearly in the template string.
- T1, `Calculation` and `Vnode` exported but unused outside `router.ts` (standards review): kept. T2 and T3 use them.
- T2, `clock`, `sleep`, `random` have no named adapter types (standards review): kept. They are injected functions; `main.ts` passes `Date.now`, `setTimeout` and `Math.random`, tests pass fakes. A named interface per function adds lines and no seam.
- T2, `Math.max(from.n, to.n)` in `migrate` is a dead guard while shards only grow (standards review): kept. It keeps `migrate` correct for any two rules at no cost.
- T2, make the fakes return rows in random order (standards review): kept as is. Nothing in the cluster depends on row order; `sample` sorts after merging.
- T2, gate hooks on `MemShardDb` (standards review): not added to production code. The insert race test wraps a fake in the test file instead.
- T4, share the `gate()` helper between unit and integration tests in a util file (standards review): kept separate. Each file needs four lines; a shared module adds a file and an import for that.
- T4, flatten the `let` declarations around the in-flight counter in `insert` (standards review): kept. The `finally` must decrement the counter even when the insert throws; the lets keep that visible.
