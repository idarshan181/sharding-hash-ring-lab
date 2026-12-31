# How sharding works: modulo vs consistent hashing

First the idea, then the two routing rules this lab compares, then how rows move safely when a shard joins, then how to use all of it in a system design answer.

Read one part at a time. Each part ends with a **Checkpoint**: one question to answer before you move on.

Every number in this doc comes from the lab's own code, on user ids 1 to 10,000, unless it says otherwise.

---

## 0. TL;DR

- **Sharding** splits one table across several databases. A **routing rule** maps each row's key to one shard.
- **Modulo**: `shard = (id % N) + 1`. Simple and perfectly even on sequential ids. Change N and **most rows move**: 3 → 4 shards moves 7,499 of 10,000 (75%).
- **Consistent hash ring**: hash the key onto a circle and walk clockwise to the next **virtual node**. Add a shard and **only about 1/(N+1) of rows move**, all of them onto the new shard: 3 → 4 moves 2,496 (25%).
- The ring pays for that with **less even balance** (3,227 / 3,490 / 3,283 at 3 shards) and more machinery.
- Moving rows is the dangerous part. The lab does it as **pause writes → copy → switch → delete → verify**, with a saved record so a crash at any step can be resumed.

---

## 1. The problem

One Postgres holds every user. It fills up, or it cannot keep up with writes.

- You cannot make one machine bigger forever.
- So you split the `users` table across several databases, each holding a slice. Each slice is a **shard**.
- Now every read and write must answer one question first: **which shard holds user 7?**

The answer must be:

1. **Fast and local.** No lookup service in the hot path; compute it from the key.
2. **Stable.** The same key goes to the same shard every time, on every server.
3. **Even.** No shard gets far more rows than the others.
4. **Cheap to change.** Adding a shard should move as few rows as possible, because every moved row is a copy, a delete and a risk.

Modulo is great at 1 to 3 and bad at 4. The ring trades a little of 3 for a lot of 4.

> **In one line:** a routing rule turns a key into a shard; the hard part is changing the rule.

**Checkpoint:** why is "no lookup service" (rule 1) worth a lot in a hot path?

---

## 2. Option A: modulo

### The rule

```
shard = (user_id % N) + 1
```

The `+ 1` is only because shards are numbered from 1 and remainders start at 0. In the code: [`server/src/router.ts:54`](../server/src/router.ts#L54).

The explainer panel shows it as `7 % 3 = 1 → shard 2`.

### One picture: 3 shards, then 4

```
id:        1  2  3  4  5  6  7  8  9  10 11 12
N = 3:     2  3  1  2  3  1  2  3  1  2  3  1
N = 4:     2  3  4  1  2  3  4  1  2  3  4  1
stays?     ✓  ✓  .  .  .  .  .  .  .  .  .  ✓
```

Only ids 1, 2 and 12 keep their shard. The pattern repeats every 12 ids, so **3 of every 12 stay** and 9 of 12 move.

### Why so many move

An id stays only when `id % 3 == id % 4`. Inside each block of 12 ids that is true for exactly 3 ids (the ones where `id % 12` is 0, 1 or 2). In general, going from N to N + 1 shards, only **1 in N + 1** ids stays:

| Change | Stay | Move | Measured on 10,000 ids |
|---|---|---|---|
| 3 → 4 | 1/4 | 3/4 (75%) | 7,499 |
| 4 → 5 | 1/5 | 4/5 (80%) | 8,000 |

It gets **worse** as the cluster grows. And the moves are not just "old shards → new shard": rows shuffle **between old shards** too. Going 3 → 4, shard 2 sends 834 rows to shard 1, shard 3 sends 833 to shard 2, and so on (nine different source → destination pairs).

### What it does well

- **Balance is perfect** on sequential ids: 3,333 / 3,334 / 3,333 at 3 shards, exactly 2,500 each at 4.
- **Nothing to store.** Any server can route with one line of arithmetic.
- **Easy to explain and debug.** You can route by hand.

### When to pick it

- The shard count is **fixed for a long time**, or you can afford a full reshuffle when it changes.
- Or you use the standard fix: **many fixed logical shards** (say 4,096) with `key % 4096`, and a small table that maps logical shards to physical servers. Adding a server then moves whole logical shards, not individual rows, and the modulo never changes. Section 8 shows real systems that do this.

> **In one line:** modulo is perfectly even and costs nothing, until N changes and almost everything moves.

**Checkpoint:** going 4 → 5 shards, which ids stay put? (Hint: look at `id % 20`.)

---

## 3. Option B: the consistent hash ring

### The rule

1. Picture the 32-bit hash space, `0x00000000` to `0xffffffff`, bent into a **circle**.
2. Each shard places **100 virtual nodes** (vnodes) on it, at `xxhash32("shard-<n>#<v>")` for v = 0..99.
3. A key goes to `xxhash32(key)` on the same circle, then **walks clockwise to the first vnode**. That vnode's shard owns the key.

In the code:

| Step | Where |
|---|---|
| The hash function (xxHash32, written from the spec) | [`server/src/hash.ts:16`](../server/src/hash.ts#L16) |
| Build and sort all vnodes for N shards | [`server/src/router.ts:20`](../server/src/router.ts#L20) |
| Find the first vnode at or after the key (binary search, wraps at the end) | [`server/src/router.ts:37`](../server/src/router.ts#L37) |
| Hash the key with the same seed | [`server/src/router.ts:50`](../server/src/router.ts#L50) |

The explainer shows it as `hash(9) = 0x6bcf3260 → vnode shard-1#89 → shard 1`.

### One picture: a shard joins

Here is the real stretch of the circle around key 9, before and after shard 4 joins:

```
3 shards:   ... shard-1#80   [key 9]   shard-1#89   shard-2#24 ...
                0x6bb26139  0x6bcf3260  0x6be0171c  0x6d7e2ba0
                                 └──────────┘
                                 key 9 → shard 1

4 shards:   ... shard-1#80   [key 9]   shard-4#10   shard-1#89 ...
                0x6bb26139  0x6bcf3260  0x6bda4b67  0x6be0171c
                                 └──────────┘
                                 key 9 → shard 4
```

Shard 4's vnode `shard-4#10` lands between key 9 and `shard-1#89`, so key 9 now stops at shard 4. **Keys outside that small gap do not notice.** Of ids 1 to 12, key 9 is the only one that moves.

### Why only about a quarter moves

- Every new vnode steals **only the arc just before it**, and only from the vnode that used to own that arc.
- Shard 4 brings 100 vnodes, which together own about 1/4 of the circle. So about 1/4 of keys move, and **every one of them moves to shard 4**.
- No row moves between old shards. That is the big difference from modulo.

| Change | Expected | Measured on 10,000 ids | Where they go |
|---|---|---|---|
| 3 → 4 | 1/4 (25%) | 2,496 | 824 from shard 1, 1,025 from shard 2, 647 from shard 3, all to shard 4 |
| 4 → 5 | 1/5 (20%) | 2,165 | all to shard 5 |

### Why virtual nodes

With **one** point per shard, three random points split the circle into three arcs of random size. One shard could easily own half the keys.

With **100** points per shard, each shard owns 100 small arcs, and the sizes average out. More vnodes means better balance, a bigger table to search, and more vnode hashes to compute when the ring is built. The lab builds each ring once per shard count and caches it ([`router.ts:17`](../server/src/router.ts#L17)).

### What it costs: balance is "close", not exact

| Shards | Users per shard (10,000 ids) |
|---|---|
| 3 | 3,227 / 3,490 / 3,283 |
| 4 | 2,403 / 2,465 / 2,636 / 2,496 |
| 5 | 1,724 / 2,077 / 1,952 / 2,082 / 2,165 |

The "Balance across shards" strip under the bins shows this live: the coloured segments miss the even-split ticks by a few points.

How close depends on luck in where the vnodes land. At 100 vnodes per shard, each shard's share swings by about ±10% from one hash **seed** to another. The brief asks for every shard within ±15% and 2,500 ±10% moved; only about half of all seeds meet both. Seed 0 fails (shard 3 gets +16%), so the lab uses `RING_SEED = 5` ([`router.ts:8`](../server/src/router.ts#L8)). The first hash tried, plain FNV-1a, put 60% of keys on one shard: sequential ids like "1", "2", "3" differ by one byte, and FNV-1a does not spread such small differences well. xxHash32 has a final **avalanche** step ([`hash.ts:44`](../server/src/hash.ts#L44)) so every input bit flips about half the output bits.

### When to pick it

- Nodes **come and go** often: caches, autoscaling pools, peer-to-peer systems.
- Moving a key is **expensive** (big rows, a cold cache, network transfer).
- You can live with a few percent of imbalance, or add more vnodes to shrink it.

> **In one line:** the ring moves only what the new shard takes, at the price of balance that is close but never exact.

**Checkpoint:** with only 1 vnode per shard, what is the worst case for one shard's share at 3 shards?

---

## 4. Side by side

| | Modulo | Hash ring |
|---|---|---|
| Rule | `(id % N) + 1` | first vnode clockwise from `xxhash32(id)` |
| Balance, 3 shards | 3,333 / 3,334 / 3,333 | 3,227 / 3,490 / 3,283 |
| Rows moved, 3 → 4 | 7,499 (75%) | 2,496 (25%) |
| Rows moved, 4 → 5 | 8,000 (80%) | 2,165 (22%) |
| Moves between old shards? | Yes | No, only onto the new shard |
| State to keep | None | The vnode list (rebuilt from N and the seed) |
| Route by hand? | Yes | No, needs the hash |
| Range queries by id | Scattered | Scattered |

Neither keeps nearby ids together, so "users 100 to 200" is a fan-out to every shard in both. Keeping ranges together is a third option, **range sharding**, which this lab does not build.

> **In one line:** modulo wins on balance and simplicity; the ring wins whenever N changes.

**Checkpoint:** you run a cache cluster that autoscales between 8 and 20 nodes during the day. Which rule, and why?

---

## 5. Switching the rule itself

The **Sorting rule** toggle (Modulo / Hash ring) changes the rule while N stays the same. That is a migration too: every row whose shard differs between the two rules must move.

- At 3 shards, modulo → ring moves **6,747** of 10,000 rows.
- At 4 shards it moves **7,517**.

The two rules agree only by coincidence, so about (N − 1)/N of rows move. One function plans both kinds of change: [`plan(from, to, ids)`](../server/src/router.ts#L74) takes two whole rules, so "add a shard" and "switch strategy" share one migration path.

On an **empty** cluster the switch is just a saved setting: nothing to move.

> **In one line:** changing the routing rule is a migration, whatever the reason.

**Checkpoint:** why would switching at 4 shards move more rows than at 3?

---

## 6. Moving rows without losing any

Knowing *which* rows move is the easy part. Moving them while the app runs, without losing or duplicating a row even if the server crashes halfway, is the hard part.

### The steps

All in [`server/src/cluster.ts`](../server/src/cluster.ts), `migrate()` and `moveRows()`:

| # | Step | Line | Why this order |
|---|---|---|---|
| 0 | **Pause writes.** New inserts get `423 Writes paused during migration`. | [259](../server/src/cluster.ts#L259), [427](../server/src/cluster.ts#L427) | A row inserted mid-move could land under the old rule and be stranded. |
| 1 | **Save a `migration` record** `{from, to}` in `cluster_state`. | [278](../server/src/cluster.ts#L278) | Written **before** any row moves, so a restart knows a move was in progress. |
| 2 | **Drain** inserts that passed the write check just before the pause. | [279](../server/src/cluster.ts#L279) | Otherwise one could land after we scanned its shard. |
| 3 | **Locate** every id: which shard(s) hold it right now. | [281](../server/src/cluster.ts#L281) | Plan from where rows **are**, not where the old rule says. That is what makes a re-run after a crash correct. |
| 4 | **Copy** each moving row to its destination, 250 per batch, with `ON CONFLICT (id) DO NOTHING`. | [302](../server/src/cluster.ts#L302) | Re-running the copy is harmless: rows already copied are skipped. |
| 5 | **Switch** the rule: save the new strategy and shard count. | [323](../server/src/cluster.ts#L323) | Every row is already on its new shard, so the new rule finds it. |
| 6 | **Delete** the old copies. | [328](../server/src/cluster.ts#L328) | Only after the switch, so no row is deleted before it is reachable. |
| 7 | **Verify**: same total, no id on two shards, every id on the shard the new rule names. | [333](../server/src/cluster.ts#L333) | Proof, not hope. |
| 8 | **Clear the record** and resume writes. | [352](../server/src/cluster.ts#L352) | |

Copy → switch → delete means that **at every moment every row is on at least one shard**. A crash can leave a row on **two** shards (copied, not yet deleted), never on zero.

### A crash halfway

- On start, `init()` ([line 70](../server/src/cluster.ts#L70)) finds the saved record and runs the same migration again.
- Step 3 sees the duplicates, step 4 skips the rows that already exist, step 6 deletes the extra copies, and step 7 checks the result.
- Tests 15, 16 and 24 crash the migration after the copy and after the switch, then restart, and check there are no duplicates and the total is unchanged.

If the migration throws, or fails verification, the lab **keeps writes paused and keeps the record** on purpose. Rows may be half-moved, and re-running from the record is the only safe way out. The page then shows "Migration interrupted: restart the server to resume".

### Reads while rows move

Reads keep working the whole time:

- **Search by id** ([`get()`, line 148](../server/src/cluster.ts#L148)) asks the shard the current rule names. If the row is not there and a migration is recorded, it asks the shard the other rule names. Test 17 covers this.
- **Count** and **Fetch 10** ask every shard. While rows exist twice, the total reports the distinct count saved at the start, and the sample drops duplicate ids.

### One thing at a time

Generate, migrate and reset each claim one in-memory `busy` flag, synchronously, before any `await` ([`run()`, line 431](../server/src/cluster.ts#L431)). A second cluster change while one runs gets `409`. This works because the lab runs one server process; section 9 covers what changes with more.

> **In one line:** copy, then switch, then delete, with a saved record, so any crash leaves extra copies and never lost rows.

**Checkpoint:** what breaks if you swap steps 5 and 6 (delete before switch) and the server crashes in between?

---

## 7. See it in the lab

`make up`, then open http://localhost:8001.

| Do this | Watch |
|---|---|
| **Post one user** three times | An INSERT parcel travels from the router to a bin. The routing slip shows `1 % 3 = 1 → shard 2`. Ids 1, 2, 3 land on shards 2, 3, 1. |
| **Post 10,000 users** | Bins settle at 33.3%. The balance strip's segments sit on the even-split ticks. |
| **Open one more bin** (modulo) | Parcels travel between **all** bins, not just to the new one. The "Rows moved" board ends at "Moved 7,502 of 10,003 rows (75.0%)". |
| **Empty all bins**, then **Hash ring** | The ring dial appears: 300 arcs, coloured by shard. |
| **Post one user** | The needle points at the key, a dashed arc walks clockwise to the owning vnode, and "Last key" names it. |
| **Post 10,000**, then **Open one more bin** (ring) | Parcels go **only into** shard 4. About 25% moved. The balance strip sits a few points off the ticks. |
| **Find user** with the same id before and after a shard joins | The calculation and destination change only if the id was in a stolen arc. |
| Open bins until 5, then once more | A red line in the day book: "ERROR Already at the maximum of 5 shards". |

The three users added at the start make 10,003 rows, so the page says 7,502 where the tests, on exactly 10,000 rows, say 7,499.

> **In one line:** under modulo the parcels go everywhere; under the ring they all go to the new shard.

**Checkpoint:** before you click, predict how many rows move when you add a 5th shard under each rule. Then check.

---

## 8. Where you'd use this for real

From public talks, papers and docs; treat the details as "how these systems are usually described", not as a spec.

**Modulo over fixed logical shards**
- **Redis Cluster** hashes every key into one of 16,384 **hash slots** (`CRC16(key) mod 16384`) and assigns slots to nodes. Adding a node moves whole slots; the modulo never changes.
- **Instagram** (as described on its engineering blog) sharded Postgres into thousands of **logical shards** mapped onto far fewer physical servers.
- **Citus** (distributed Postgres) hashes the distribution column into a fixed set of shards placed on worker nodes.

**Consistent hashing**
- The idea comes from Karger et al., 1997, for spreading web cache load.
- **Amazon Dynamo** (2007 paper) used a ring with virtual nodes. **Cassandra** and **Riak** inherited the design; Cassandra's `num_tokens` setting is its vnodes per node.
- **memcached** clients use consistent hashing (the "ketama" scheme) so adding a cache server does not empty every cache.
- Load balancers such as **Envoy** offer a ring-hash policy, so requests for one key keep reaching the same backend.

**In an interview**
- Say why modulo hurts (N changes → about N/(N+1) of keys move), then offer **both** fixes: a ring with vnodes, or fixed logical shards with a mapping table.
- Then talk about the **move itself**: online copy, a switch, cleanup, verification, and what happens on a crash. That is where real outages come from.
- Mention **hot keys**: no hash spreads one celebrity user across shards.

> **In one line:** real systems either fix the number of logical shards or use a ring; both exist to make adding capacity cheap.

**Checkpoint:** how is Redis Cluster's "16,384 slots" both a modulo scheme and a fix for modulo's problem?

---

## 9. Limits of this lab

Each is a good interview talking point: say what you would do instead.

- **Writes pause during a migration.** Real systems migrate online: copy in the background, catch up on changes made during the copy (dual writes or change data capture), then switch.
- **Sequential integer ids.** They make modulo look perfect. Real keys (emails, UUIDs, tenant ids) can be skewed, and one hot key overloads one shard under either rule.
- **The whole id list is loaded into memory** to plan a move ([`locate()`](../server/src/cluster.ts#L402)). Fine for 50,000 rows; real systems page through id ranges.
- **Cluster settings live on shard 1** (`cluster_state`). If shard 1 is down, nothing routes. Real systems keep the shard map in a small replicated store such as etcd or ZooKeeper.
- **One server process.** The `busy` flag and the in-flight insert counter live in memory. With several app servers you need a distributed lock or a single coordinator.
- **No replicas.** A shard that is down means its rows are unavailable.
- **Shards only join, never leave**, and there are at most 5.
- **No cross-shard queries** beyond count and sample. Joins and transactions across shards are their own hard problem.
- **Ring balance depends on the seed** at 100 vnodes. More vnodes, or bounded-load variants of consistent hashing, tighten it.

---

## 10. API and commands

| Method | Path | Does |
|---|---|---|
| GET | `/api/status` | Strategy, shard count, total users, formula, `writes_paused`, `migrating` |
| GET | `/api/shards` | Per shard: status, users, percent, queries, activity |
| GET | `/api/ring` | The vnode list for the ring diagram |
| POST | `/api/users` | Insert one user; 423 while writes are paused |
| POST | `/api/users/generate` | `{count}`, default 10,000; 409 if busy |
| GET | `/api/users/:id` | One user with its shard, or 404 |
| GET | `/api/users/sample?limit=10` | Fan-out to every shard, merged by id |
| GET | `/api/users/count` | Fan-out counts, total and per shard |
| POST | `/api/strategy` | `{strategy: "modulo" \| "ring"}`; migrates if there are rows |
| POST | `/api/shards/add` | Next shard joins and rows migrate; 409 at 5 shards |
| POST | `/api/reset` | Empty all shards, back to 3, keep the strategy |
| WS | `/ws` | Live events: `user_inserted`, `query_routed`, `migration_*`, `bulk_*`, `status`, … |

Routes are in [`server/src/app.ts:38`](../server/src/app.ts#L38).

| Command | Does |
|---|---|
| `make up` | Five Postgres 18 shards on 127.0.0.1:9011–9015 plus the app on 8001 |
| `make down` | Stop everything and wipe shard data |
| `make test` | 47 fast tests on in-memory fakes |
| `make test-int` | 6 tests on a real Postgres 18 container |
| `make typecheck` | `tsc --noEmit` |
| `make dev` | Server on the host with `node --watch` |
| `make logs` | Follow the app logs |
| `make scan` | gitleaks secret scan |

---

## Glossary

### Sharding basics

- **Shard**: one database holding a slice of a table's rows. Here, one Postgres container.
- **Sharding** (horizontal partitioning): splitting rows of one table across shards. Not to be confused with vertical partitioning, which splits columns.
- **Shard key**: the value the routing rule reads. Here, `user_id`.
- **Routing rule**: the function from shard key to shard.
- **Fan-out**: a query sent to every shard because it has no single key, such as count.
- **Hot key**: one key so busy that its shard is overloaded, whatever the rule.

### Routing rules

- **Modulo** (hash-mod): `key % N`. Even and simple; moves most keys when N changes.
- **Consistent hashing**: a scheme where adding or removing one of N nodes moves only about 1/N of keys.
- **Hash ring**: the circle of 32-bit hash values that consistent hashing walks.
- **Virtual node (vnode)**: one of many points a shard places on the ring. Here, 100 per shard at `shard-<n>#<v>`.
- **Logical shard**: a fixed bucket (often thousands) that keys hash into; logical shards are then mapped to physical servers.
- **Range sharding**: each shard owns a contiguous range of keys. Good for range scans; needs splitting when a range gets hot.

### Hashing

- **xxHash32**: a fast non-cryptographic 32-bit hash. Written from the spec in `server/src/hash.ts`.
- **FNV-1a**: another simple 32-bit hash. Spread sequential ids badly here.
- **Seed**: a starting value mixed into the hash. A different seed gives a different but equally valid ring.
- **Avalanche**: the property that a 1-bit input change flips about half the output bits.

### Migration

- **Rebalancing / resharding**: moving rows so they match a new routing rule.
- **Copy → switch → delete**: the move order that keeps every row on at least one shard at all times.
- **Idempotent**: safe to run twice with the same result. The copy step is, thanks to `ON CONFLICT DO NOTHING`.
- **Drain**: waiting for operations already started to finish before the next step.
- **Write pause (423)**: rejecting writes while rows move. `423 Locked` is the HTTP status the lab returns.
- **Verification**: checking after the move that totals match, nothing is duplicated, and every row is where the new rule says.
- **Dual writes / change data capture (CDC)**: ways real systems keep a copy up to date during an online migration, so writes need not pause.

### Code design

- **Seam**: an interface with two implementations. Here, `ShardDb` and `StateStore` in [`server/src/store.ts`](../server/src/store.ts), with a Postgres adapter (`pgStore.ts`) and an in-memory fake (`memStore.ts`).
- **Fake**: the in-memory adapter the fast tests run on.
- **Testcontainers**: a library that starts a real Postgres in Docker for the integration tests.
