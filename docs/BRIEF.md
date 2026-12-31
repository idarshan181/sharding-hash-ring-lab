# 01 — Database sharding: modulo vs consistent hashing

Read [README.md](README.md) first; it sets the environment, layout, build steps and visualiser rules.

**Detail level: reference repo.** Behaviour below was read from a public demo (Python + FastAPI, modulo routing only). Build it from this brief in TypeScript; do not copy the reference code.

**One addition.** The reference only routes by `user_id % N`, so adding a fourth shard moves about 75% of rows. This rebuild adds a second strategy, a consistent-hash ring, so you can compare both: add a shard under modulo (most rows move) and under the ring (about a quarter move).

## What it shows

Users are written to one of several real Postgres databases chosen by a routing rule, shown live as a dot travelling from the router to a shard. Ten thousand users spread evenly. Adding a shard triggers a visible migration, and the number of rows that move depends on the routing strategy.

## Stack

- Node 22, TypeScript, Fastify + `@fastify/websocket`, `pg` (one pool per shard), `vitest`.
- Five Postgres 16 containers in compose (`shard-1` … `shard-5`, host ports `127.0.0.1:5441–5445`, user/db `shard`). Three are active at start; "Add shard" activates the next. No Docker socket.
- Viz: vanilla HTML/JS/CSS with an SVG overlay for the dots.

## Data

Each shard has `users(id bigint primary key, name varchar(255) not null, email varchar(255) unique not null, created_at timestamptz not null default now())`. A control table on shard-1, `cluster_state(key text primary key, value jsonb)`, stores the strategy, active shard count and the id counter, so a restart restores them.

Fake users: first name from Asha, Bruno, Chidi, Dagny, Emeka, Farah, Goran, Hina, Ivo, Juno; last name from Lindqvist, Okafor, Moreau, Tanaka, Haddad, Novak, Ferreira, Walsh, Iyer, Castillo; email `user{id}_{6 random [a-z0-9]}@shard.demo`. IDs come from the global counter (1, 2, 3 …).

## Routing (pure functions; unit-test them)

- **Modulo**: `shard = (id % N) + 1`. Show the sum as `7 % 3 = 1 → shard 2`.
- **Ring**: hash with `xxhash32` or FNV-1a 32-bit over the decimal id; each shard owns 100 virtual nodes at `hash("shard-<n>#<v>")`; a key goes to the first virtual node clockwise. Show `hash(7) = 0x3fa1… → vnode shard-2#41 → shard 2`.

`plan(oldN, newN, strategy, ids)` returns the ids that move and their source and destination. Expected on 10,000 sequential ids, 3 → 4 shards: modulo moves about 7,500; ring moves about 2,500 (±10%).

## Migration (safe by construction)

1. Pause writes (inserts return 423 "Writes paused during migration"). Reads keep working.
2. Copy each moving row to its destination in batches of 250 with `INSERT … ON CONFLICT (id) DO NOTHING` (re-runnable).
3. Switch the routing to the new count and save it to `cluster_state`.
4. Delete the moved rows from their sources in batches.
5. Verify: total equals before, no id on two shards, every id on the shard the new rule names. Emit the result.
6. Resume writes.

A crash between steps 2 and 4 leaves duplicates that a re-run of the migration cleans up; reads during the move check the old shard when the new shard misses.

## Backend contract

| Method | Path | Notes |
|---|---|---|
| GET | `/api/status` | `{strategy, shard_count, total_users, routing_formula, writes_paused, migrating}` |
| GET | `/api/shards` | `[{shard_id, status, user_count, percent, query_count, activity}]` |
| POST | `/api/users` | `{}` → `{id, name, email, shard_id}`; 423 when paused |
| POST | `/api/users/generate` | `{count 1–50000 = 10000}` → `{inserted}`; 409 if a bulk run is active |
| GET | `/api/users/:id` | the user with `shard_id`, or 404 |
| GET | `/api/users/sample?limit=10` | fan-out, merge, sort by id |
| GET | `/api/users/count` | fan-out counts `{total, per_shard}` |
| POST | `/api/strategy` | `{strategy: "modulo" \| "ring"}`; only when empty or by running a migration |
| POST | `/api/shards/add` | activates the next shard and migrates; 409 at 5 shards or when busy |
| POST | `/api/reset` | truncate all, 3 shards, keep the strategy |
| WS | `/ws` | events below |

WebSocket events (JSON with `event`): `status`, `shards_snapshot`, `user_inserted {user_id, shard_id, calculation}`, `query_routed {user_id, shard_id, type, calculation}`, `bulk_progress {inserted, target, percent, users_per_sec}`, `bulk_completed`, `migration_started {old_formula, new_formula, total, moving}`, `migration_progress {moved, moving, percent, from_shard, to_shard}`, `migration_completed {verified, moved, total}`, `reset_completed`, `operation_error {message}`.

## Screen

The page was redesigned in December 2026 as a "sorting office"; HANDOFF.md "The page" describes what is on screen now. The list below is the first design.

Header: "PostgreSQL Sharding Visualizer", LIVE badge (OFFLINE on WS drop), chips "Modulo routing" or "Consistent hash ring", "N active shards", "N users", and the formula.

Three columns on desktop (22 / 48 / 30); on phone: architecture, controls, details.

- **Controls**: "Add new user" (primary), "Generate 10,000 users", bulk progress (counter `n / 10,000`, users/sec, bar), "Strategy" toggle Modulo / Ring, "User ID" + "Search", "Fetch 10 users", "Count all users", "Add 1 more shard", "Reset" (inline confirm). Banner "Writes paused — migration in progress". Routing explainer `<pre>` starting "Awaiting operation…".
- **Live shard architecture**: a router node "Router" ("WebSocket + <strategy>") above a row of shard cards: `SHARD n`, PostgreSQL tag, ONLINE, `n users`, `p%` with a bar, `queries: n`, activity word. In Ring mode, a ring diagram above the cards shows virtual nodes coloured by shard and the last key's position.
- **Right**: live event log (last 30 lines, coloured by kind) and "Operation details" (user cards or summaries).

## Click flow

1. Load → status and three empty cards.
2. "Add new user" → green dot router → shard (680 ms) labelled INSERT; card count and bar update; explainer shows the calculation.
3. "Generate 10,000 users" → buttons lock, bar fills per batch, cards balance near 33%.
4. "Search" → teal dot to the owning shard; user card in details. Unknown id → "User not found".
5. "Fetch 10 users" / "Count all users" → one dot per shard; details list or per-shard counts.
6. "Add 1 more shard" → new card pops in (450 ms), banner on, amber dots travel card → card, migration bar fills, explainer shows BEFORE and AFTER formula and "Moved X of Y rows (Z%)".
7. Switch to Ring, Reset, generate 10,000, add a shard → far fewer amber dots and a lower moved %.
8. Any error → red log line and the message in details.

## Walkthrough: check you understand it

Add three users (narrate the calculation) → generate 10,000 → add a shard under Modulo ("75% moved") → Reset → Ring → generate → add a shard ("25% moved") → search the same id before and after.

## Run (PowerShell)

```powershell
Copy-Item .env.example .env
docker compose up -d
npm install
npm run dev
Start-Process http://localhost:8000
```

## Acceptance checks

- Router tests: modulo values for known ids; ring is deterministic; ring balance within ±15% per shard over 10,000 ids; move counts for 3 → 4 match the ranges above.
- Migration test against real containers: after adding a shard, verification passes and the total is unchanged; a re-run after a simulated crash between copy and delete ends with no duplicates.
- Inserts during migration return 423; searches still find every user.
- Restarting the server keeps strategy, shard count and the id counter.
