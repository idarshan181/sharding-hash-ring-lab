# Plan: Sharding lab: modulo vs hash ring

Brief: `docs/BRIEF.md` (copied from `documentation/briefs/01-sharding.md` by `new-project.sh`).

Language: **TypeScript**, as the brief says. Reference repo: `github.com/DarshanGupta17/sharding` (Python + FastAPI, modulo only, no licence). The page in `viz/` was rewritten from scratch in December 2026 and was inspired by that repo. Its backend is not ported: the brief's contract, the ring and the safe migration are new. Its Docker-socket shard creation is dropped (the brief says no Docker socket).

Built in auto mode: Claude writes all code; Darshan learns from the walkthrough.

## Core rule in my own words

(Darshan writes this after the walkthrough: why `id % N` moves most rows when N changes, why a ring moves only the new shard's share, and why the migration copies before it switches and switches before it deletes.)

## Environment (overrides the brief)

| Thing | Brief says | This repo |
|---|---|---|
| Stack | Node 22, Fastify, `@fastify/websocket`, `pg`, vitest | Node 24 (native type stripping, no build step), Fastify 5, `@fastify/websocket`, `@fastify/static`, `pg` 8, vitest. `tsc --noEmit` only typechecks. |
| Shell and tasks | PowerShell, `npm run dev` | WSL, `make up / test / test-int / typecheck / dev / logs / down` |
| API and viz | `localhost:8000` | `localhost:8001` (8000 + 01). Fastify serves `viz/` on the same port, so 5101 is unused. |
| Shards | five Postgres 16, host ports 5441–5445, user/db `shard` | five `postgres:18-alpine` services `shard-1` … `shard-5`, host ports `127.0.0.1:9011–9015` (the extra-services block 9010–9019), user/password/db `shard` |
| Tests on real Postgres | "real containers" | testcontainers: **one** Postgres 18 container with five databases `shard_1` … `shard_5`. Each shard still gets its own `pg.Pool`, so the code path is the same as five servers, and the suite starts in about 2 s, not 10. |

**One command runs everything.** `make up` (`docker compose up -d --build --wait`) starts the five shards and `app`. The `app` service builds from `server/Dockerfile` (`node:24-alpine`, `npm ci --omit=dev`, `node src/main.ts`, build context = repo root so `viz/` is copied to `/srv/viz`), listens on `0.0.0.0:8001`, publishes `127.0.0.1:8001:8001`, bind-mounts `./viz` over `/srv/viz`, waits for all five shard health checks, has its own health check (`wget` on `/api/status`), uses `init: true` and `restart: unless-stopped`.

`make dev` stops the `app` container and runs `node --watch src/main.ts` on the host with `SHARD_URLS` pointing at `127.0.0.1:9011–9015`.

Env (`.env.example`): `SHARD_URLS` (comma-separated, five URLs, shard 1 first), `PORT=8001`, `PACE_MS=25`, `VIZ_DIR`.

TypeScript settings as in the other TS labs: `"module": "nodenext"`, `"allowImportingTsExtensions": true`, `"erasableSyntaxOnly": true`, `"verbatimModuleSyntax": true`, `"noEmit": true`, `"strict": true`. Imports use `.ts`. No enums, no parameter properties, no namespaces.

## Design

Pure routing in one module, the cluster rules in one deep module, I/O behind two seams.

```
server/src/
  hash.ts        xxh32(str, seed): xxHash32 over UTF-8, ~30 lines, checked against the reference vectors
  router.ts      Rule = {strategy: 'modulo' | 'ring', n}; route(rule, id) -> {shard_id, calculation}; plan(from, to, ids); ringNodes(n); formula(rule)
  store.ts       ShardDb and StateStore interfaces (the seams)
  memStore.ts    in-memory fakes of both
  pgStore.ts     real adapters: one pg.Pool per shard, schema, cluster_state on shard 1
  users.ts       fake user generator (names from the brief, email user{id}_{6 [a-z0-9]}@shard.demo); random source injectable
  cluster.ts     ShardCluster: insert, generate, get, sample, count, setStrategy, addShard, reset, status, shards, init (restore + resume)
  events.ts      EventBus: publish(event) to every WebSocket client
  app.ts         buildApp({cluster, bus, vizDir}): routes + /ws + static viz
  main.ts        wiring: env -> PgStores -> cluster.init() -> listen
```

### Routing (`router.ts`, pure)

- **Modulo:** `shard = (id % N) + 1`. Calculation text: `7 % 3 = 1 → shard 2`.
- **Ring:** `xxh32(String(id), RING_SEED)`. Each shard `n` owns 100 virtual nodes at `xxh32("shard-<n>#<v>", RING_SEED)` for `v = 0..99`. A key goes to the first vnode with `hash >= key hash`, wrapping to the first vnode. Binary search over the sorted vnode array, built once per `N` and cached. Calculation text: `hash(7) = 0x1a2b3c4d → vnode shard-2#41 → shard 2`.
- `plan(from: Rule, to: Rule, ids)` returns `[{id, from, to}]` for every id whose shard differs. One function covers both "add a shard" (`n` changes) and "switch strategy" (`strategy` changes). The brief's `plan(oldN, newN, strategy, ids)` is `plan({strategy, n: oldN}, {strategy, n: newN}, ids)`.
- **`RING_SEED = 5`.** Measured while planning: with 100 vnodes per shard each shard's share varies by about ±10%, so the brief's ±15% balance and 2,500 ±10% moves hold for only about half of all seeds. Seed 0 gives shard 3 a 3,861 share at N = 3 (+16%) and moves 2,779 at 3 → 4. Seed 5 gives 3,227 / 3,490 / 3,283 at N = 3, all five shards within ±15% at N = 4 and 5, and moves 2,496. The constant carries a comment saying this, and the walkthrough asks Darshan to try seed 0 and 10 vnodes.

### Cluster state and the seams (`store.ts`)

```ts
type User = { id: number; name: string; email: string; created_at: string };

interface ShardDb {                      // one per shard
  insertMany(users: User[]): Promise<void>;                 // plain INSERT
  copyIn(users: User[]): Promise<void>;                     // INSERT … ON CONFLICT (id) DO NOTHING
  get(id: number): Promise<User | null>;
  getMany(ids: number[]): Promise<User[]>;
  ids(): Promise<number[]>;                                 // every id on this shard
  deleteIds(ids: number[]): Promise<void>;
  count(): Promise<number>;
  sample(limit: number): Promise<User[]>;                   // ORDER BY id LIMIT n
  truncate(): Promise<void>;
}

type ClusterState = { strategy: 'modulo' | 'ring'; shard_count: number; next_id: number; migration: { from: Rule; to: Rule } | null };

interface StateStore {                   // cluster_state(key text primary key, value jsonb) on shard 1
  load(): Promise<ClusterState>;         // defaults: modulo, 3, next_id 1, migration null
  save(patch: Partial<ClusterState>): Promise<void>;
  reserveIds(count: number): Promise<number>;   // atomic: returns the first id of a block of `count`
}
```

### Migration (`ShardCluster.migrate(to)`), safe by construction

Used by both `addShard` (`n + 1`) and `setStrategy` on a non-empty cluster.

1. `migrating = true`, `writes_paused = true`. Save `migration = {from, to}` in `cluster_state` **before any row moves**.
2. Read every id from shards `1..max(from.n, to.n)`. `moving = plan(from, to, distinct ids)`. Emit `migration_started {old_formula, new_formula, total, moving}`.
3. **Copy.** For each row whose current shard is not `route(to, id)`: group by `(source, destination)`, batches of 250, `copyIn` (re-runnable). One `migration_progress {moved, moving, percent, from_shard, to_shard}` per batch, then `sleep(PACE_MS)`.
4. **Switch.** Save `strategy` and `shard_count` of `to` in `cluster_state`; the in-memory rule switches with it.
5. **Delete** the moved rows from their sources in batches of 250.
6. **Verify:** distinct total equals the total before; no id on two shards; every id on `route(to, id)`. Emit `migration_completed {verified, moved, total}`. `verified: false` is logged as an error and also sent as `operation_error`.
7. Clear `migration` in `cluster_state`, `writes_paused = false`, `migrating = false`.

Step 3 works from where rows **are**, not where the old rule says they should be. That makes the migration idempotent: a re-run after a crash finds rows already copied (ON CONFLICT skips them) and rows on two shards (deleted from the wrong one in step 5).

**Crash recovery.** `cluster.init()` loads `cluster_state`. If `migration` is not null, a migration was interrupted: it runs `migrate(migration.to)` again before the server accepts requests, with `from` taken from the saved record. Tests inject a crash with a `faults` hook in the cluster deps (`afterCopy` and `afterSwitch` throw); there is no crash button in the UI.

**Reads during a migration.** `get(id)` asks `route(current, id)`. On a miss while `migration` is set, it also asks `route(other rule, id)`. With copy-before-switch the first ask almost always hits; the fallback covers a crash or a re-run.

### Other rules

- `insert` and `generate` return 423 `{"error":"Writes paused during migration"}` while `writes_paused`.
- `generate` returns 409 `{"error":"Bulk insert already running"}` while another generate runs. `addShard` and `setStrategy` return 409 while a generate or migration runs, and `addShard` returns 409 at 5 shards.
- `generate(count)`: reserves `count` ids in one `reserveIds`, builds users in batches of 500, splits each batch by shard, `insertMany` per shard in parallel, then emits `bulk_progress {inserted, target, percent, users_per_sec}` and a `shards_snapshot`, then sleeps `PACE_MS`. Ends with `bulk_completed {inserted}`. The HTTP call waits for the whole run and returns `{inserted}`.
- `insert` reserves one id, routes, inserts, emits `user_inserted {user_id, shard_id, calculation}`, returns `{id, name, email, shard_id}`.
- `get`, `sample`, `count` emit `query_routed {user_id, shard_id, type, calculation}` per shard asked (`type` = `select` | `sample` | `count`; `user_id` null for fan-out).
- `setStrategy(s)`: same as current → no-op; cluster empty → just save; otherwise migrate to `{strategy: s, n}`.
- `reset`: 409 while busy; truncates every shard (all five), sets `shard_count = 3`, `next_id = 1`, keeps the strategy, clears query counters, emits `reset_completed` and fresh `status` and `shards_snapshot`.
- Per-shard `query_count` and `activity` live in memory (lost on restart). `activity` is the last operation word (`insert`, `select`, `sample`, `count`, `bulk`, `migrate`), or `idle` when the last one is older than 1.5 s by the injected clock.
- Errors from any operation are sent as `operation_error {message}` and returned as `{"error"}`; a 5xx body is always `{"error":"Internal error"}` with the detail in the server log.

### HTTP and WebSocket API contract

Base `http://localhost:8001`. All bodies JSON. Errors are `{"error": string}`.

| Method | Path | Request | 200 response | Errors |
|---|---|---|---|---|
| GET | `/api/status` | – | `{strategy, shard_count, total_users, routing_formula, writes_paused, migrating}` | |
| GET | `/api/shards` | – | `[{shard_id, status, user_count, percent, query_count, activity}]` for shards `1..shard_count` (`status` = `online`; during a migration the joining shard is included with `status: "joining"`) | |
| GET | `/api/ring` | – | `{shard_count, vnodes: [{shard_id, v, hash}]}` sorted by `hash`, for the current `shard_count` (added: the ring diagram needs it) | |
| POST | `/api/users` | `{}` | `{id, name, email, shard_id, calculation}` | 423 |
| POST | `/api/users/generate` | `{count?: 1..50000 = 10000}` | `{inserted}` | 400, 409, 423 |
| GET | `/api/users/sample?limit=10` | `limit` 1..100 | `{users: [User & {shard_id}]}` merged, sorted by id | 400 |
| GET | `/api/users/count` | – | `{total, per_shard: [{shard_id, count}]}` | |
| GET | `/api/users/:id` | positive integer | `User & {shard_id, calculation}` | 400, 404 `{"error":"User not found"}` |
| POST | `/api/strategy` | `{strategy: "modulo" \| "ring"}` | the new status | 400, 409 |
| POST | `/api/shards/add` | `{}` | `{verified, moved, total, shard_count}` | 409 |
| POST | `/api/reset` | `{}` | the new status | 409 |
| WS | `/ws` | – | on connect: `status`, then `shards_snapshot`; then every event below | |

`calculation` is `{strategy, text, hash?, vnode?}`: `text` is the line the explainer shows; `hash` (number) and `vnode` (`"shard-2#41"`) only for ring.

WebSocket messages are `{"event": name, ...payload}`:

| Event | Payload |
|---|---|
| `status` | same as `GET /api/status` |
| `shards_snapshot` | `{shards: [...]}` same items as `GET /api/shards` |
| `user_inserted` | `{user_id, shard_id, calculation}` |
| `query_routed` | `{user_id, shard_id, type, calculation}` |
| `bulk_progress` | `{inserted, target, percent, users_per_sec}` |
| `bulk_completed` | `{inserted}` |
| `migration_started` | `{old_formula, new_formula, total, moving}` |
| `migration_progress` | `{moved, moving, percent, from_shard, to_shard}` |
| `migration_completed` | `{verified, moved, total}` |
| `reset_completed` | `{}` |
| `operation_error` | `{message}` |

`status` and `shards_snapshot` are also sent after every insert, bulk batch, migration step change and reset, so the page never polls.

`routing_formula`: modulo `shard = (user_id % 3) + 1`; ring `shard = first of 300 vnodes clockwise from xxhash32(user_id, seed 5)`.

## Test cases (numbers from the brief)

Unit, router (`test/router.test.ts`):
1. `xxh32` matches the reference vectors with seed 0: `""` → `0x02cc5d05`, `"a"` → `0x550d7456`, `"abc"` → `0x32d153ff`.
2. Modulo: id 7, N 3 → shard 2, text `7 % 3 = 1 → shard 2`; id 3, N 3 → shard 1; id 12, N 4 → shard 1.
3. Ring is deterministic: two separately built rings give the same shard and vnode for ids 1..1000.
4. Ring balance: ids 1..10,000, every shard within ±15% of 10,000 / N for N = 3, 4, 5.
5. Modulo 3 → 4 on ids 1..10,000 moves exactly 7,499 (brief: about 7,500): an id stays only when `id % 12` is 0, 1 or 2, which is 2,501 of them.
6. Ring 3 → 4 moves 2,250–2,750, and every move goes **to shard 4** (only the new shard takes keys).
7. Ring 3 → 4 → 5 moves only to the new shard each time; modulo 4 → 5 moves about 80%.

Unit, cluster on fakes (`test/cluster.test.ts`):
8. Three inserts get ids 1, 2, 3, land on shards 2, 3, 1 under modulo, emit `user_inserted` with the calculation.
9. Generate 10,000 under modulo → counts 3,333 / 3,334 / 3,333; `bulk_progress` per 500 ending at 100%; a second generate while one runs → 409.
10. `get` finds every one of the 10,000 ids on the shard the rule names; id 10,001 → not found.
11. Add shard under modulo after 10,000 → `moved` 7,499, `verified` true, total 10,000; events in order started → progress … → completed.
12. Add shard under ring → `moved` 2,250–2,750, verified.
13. During a migration (paused with a test hook): insert → 423, generate → 423, `get` finds all 10,000 ids.
14. Add shard at 5 → 409; add shard during a generate → 409; strategy during a migration → 409.
15. Crash after copy (before switch): a new `ShardCluster` on the same fakes runs `init()`, resumes, ends verified with 10,000 rows and no id on two shards.
16. Crash after switch (before delete): same check.
17. Read fallback: with a saved migration record and a row only on its old-rule shard, `get` still finds it.
18. Strategy: empty cluster → saved, no migration; non-empty → migration to the same `n`; same strategy → no-op.
19. Reset → all shards empty, 3 shards, strategy kept, next insert gets id 1.
20. Restart: a new `ShardCluster` on the same fakes restores strategy, shard count and the id counter.

API on fakes (`test/app.test.ts`, `app.inject` and a real WebSocket on an ephemeral port):
21. Every route in the table: status code and body shape; 423 body is `Writes paused during migration`; unknown id → 404 `User not found`; `count` 0 or 50,001 → 400; `limit` 0 → 400.
22. A WebSocket client receives `status` then `shards_snapshot` on connect, then `user_inserted` after `POST /api/users`.

Integration, real Postgres 18 (`test/integration.test.ts`, testcontainers, `make test-int`):
23. Generate 10,000, add a shard under modulo → verified; `SELECT count(*)` summed over shards is 10,000; no id on two shards (checked with SQL, not through the cluster).
24. Crash between copy and delete (`afterCopy` and `afterSwitch` each), new cluster `init()` → no duplicates, total 10,000, verified.
25. Restart (new pools, new cluster) keeps strategy, shard count and the id counter.
26. During a real migration (hook pauses after copy), `POST /api/users` → 423 and `get` finds 200 random ids.

## Failure modes to inject

| Failure | My prediction | What actually happened |
|---|---|---|
| Add a 4th shard under modulo with 10,000 users | | |
| Add a 4th shard under ring with 10,000 users | | |
| Switch modulo → ring with 10,000 users at 3 shards | | |
| Insert a user while the migration runs | | |
| Crash between copy and delete, then restart (test 24) | | |
| Set `RING_SEED = 0` in `router.ts`, run `make test` | | |
| Set vnodes per shard to 10, run `make test` | | |

## Decisions made without asking

1. **Language TypeScript** on Node 24 with native type stripping, as the brief says and as the other TS lab does.
2. **Name `sharding-hash-ring-lab`.**
3. **Claude writes all code** (tests, core, viz); Darshan does the walkthrough and fills the predictions.
4. **Postgres 18 and ports 9011–9015** for the five shards (SETUP.md wins over the brief's 16 and 5441–5445). API and viz on 8001.
5. **xxHash32 written in `hash.ts`** (about 30 lines, checked against the reference vectors) instead of an npm package. Plain FNV-1a was measured and rejected: on sequential decimal ids it put 60% of keys on one shard.
6. **`RING_SEED = 5`**, see Routing. The brief's tolerances are about one standard deviation wide at 100 vnodes.
7. **`plan` takes two rules** (`from`, `to`), so one migration path serves both "add a shard" and "switch strategy".
8. **Migration moves rows from where they are**, not from where the old rule puts them, and saves a `migration` record before moving anything; `init()` resumes it. That is how a re-run cleans duplicates.
9. **`GET /api/ring` added** for the ring diagram; the server is the only place that hashes.
10. **`PACE_MS` (default 25 ms, 0 in tests)** sleeps between bulk and migration batches so the bars fill visibly; without it 10,000 rows move in about 300 ms.
11. **Generate and add-shard calls wait for completion** and return the result; progress streams over the WebSocket meanwhile.
12. **Integration tests use one container with five databases**, each with its own pool.
13. **Query counters and activity are in memory** and reset on restart; the brief only asks that strategy, shard count and the id counter survive.

## Who writes what this time
- Tests: Claude
- Core: Claude
- Visualiser: Claude
