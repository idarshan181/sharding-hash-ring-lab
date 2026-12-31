import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { ShardCluster } from "../src/cluster.ts";
import { EventBus } from "../src/events.ts";
import type { ClusterEvent } from "../src/events.ts";
import { PgShardDb, PgStateStore, createSchema } from "../src/pgStore.ts";
import { shardOf } from "../src/router.ts";
import type { Rule } from "../src/router.ts";

// One Postgres 18 container, five databases shard_1..shard_5, one pool per shard: the same code path as five servers.
let container: StartedPostgreSqlContainer;
let urls: string[];
const open: pg.Pool[] = [];
const dbUrl = (n: number) => {
  const u = new URL(container.getConnectionUri());
  u.pathname = `/shard_${n}`;
  return u.toString();
};

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18-alpine").start();
  const admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  for (let n = 1; n <= 5; n++) await admin.query(`CREATE DATABASE shard_${n}`);
  await admin.end();
  urls = [1, 2, 3, 4, 5].map(dbUrl);
});

// Close every pool a test opened; one Postgres has a connection limit and each pool keeps idle connections.
afterEach(async () => {
  await Promise.all(open.splice(0).map((p) => p.end()));
});

afterAll(async () => {
  await container?.stop(); // undefined if beforeAll failed before the container started
});

// New pools every time, so "restart" really means new connections.
async function connect(
  faults?: ConstructorParameters<typeof ShardCluster>[0]["faults"],
  onEvent?: (event: ClusterEvent) => void, // subscribed before init(), so it sees a resumed migration
) {
  const pools = urls.map((connectionString) => new pg.Pool({ connectionString }));
  open.push(...pools);
  for (const p of pools) await createSchema(p);
  const state = new PgStateStore(pools[0]);
  await state.createSchema();
  const bus = new EventBus();
  if (onEvent) bus.subscribe(onEvent);
  const cluster = new ShardCluster({
    shards: pools.map((p) => new PgShardDb(p)),
    state,
    events: bus,
    clock: { now: () => Date.now() },
    sleep: async () => {},
    paceMs: 0,
    random: Math.random,
    faults,
  });
  await cluster.init();
  return { cluster, pools, bus };
}

// Checked with SQL on each database, not through the cluster.
async function sqlCheck(pools: pg.Pool[], rule: Rule, expectedTotal: number) {
  const seen = new Set<number>();
  for (let i = 0; i < pools.length; i++) {
    const r = await pools[i].query<{ id: string }>("SELECT id FROM users");
    for (const row of r.rows) {
      const id = Number(row.id);
      expect(seen.has(id), `id ${id} on two shards`).toBe(false);
      seen.add(id);
      expect(shardOf(rule, id)).toBe(i + 1);
    }
  }
  const counts = await Promise.all(pools.map((p) => p.query<{ n: string }>("SELECT count(*) AS n FROM users")));
  expect(counts.reduce((n, r) => n + Number(r.rows[0].n), 0)).toBe(expectedTotal);
  expect(seen.size).toBe(expectedTotal);
}

// Wipe every database and the counters with plain SQL before any cluster exists, so a leftover
// migration record from a failed test cannot make the next cluster resume it in init().
beforeEach(async () => {
  const pools = urls.map((connectionString) => new pg.Pool({ connectionString }));
  open.push(...pools);
  for (const p of pools) {
    await createSchema(p);
    await p.query("TRUNCATE users");
  }
  await pools[0].query("CREATE TABLE IF NOT EXISTS cluster_state (key text PRIMARY KEY, value jsonb)");
  await pools[0].query("DELETE FROM cluster_state");
});

describe("integration on Postgres 18", () => {
  it("23: generate 10,000, add a shard under modulo -> verified, SQL totals 10,000, no duplicates", async () => {
    const { cluster, pools } = await connect();
    await cluster.generate(10000);
    const r = await cluster.addShard();
    expect(r).toEqual({ verified: true, moved: 7499, total: 10000, shard_count: 4 });
    await sqlCheck(pools, { strategy: "modulo", n: 4 }, 10000);
  });

  for (const point of ["afterCopy", "afterSwitch"] as const) {
    it(`24: crash ${point}, a fresh cluster with new pools resumes`, async () => {
      const crash = { [point]: () => { throw new Error("crash"); } };
      const first = await connect(crash);
      await first.cluster.generate(10000);
      await expect(first.cluster.addShard()).rejects.toThrow("crash");
      const dup = await Promise.all(first.pools.map((p) => p.query<{ n: string }>("SELECT count(*) AS n FROM users")));
      expect(dup.reduce((n, r) => n + Number(r.rows[0].n), 0)).toBeGreaterThan(10000); // rows copied, not yet deleted
      const events: string[] = [];
      // A fresh cluster on new pools: init() finds the migration record and resumes it.
      const second = await connect(undefined, (e) => events.push(e.event === "migration_completed" ? `completed:${e.verified}` : e.event));
      expect(events).toContain("completed:true");
      await sqlCheck(second.pools, { strategy: "modulo", n: 4 }, 10000);
      expect(await second.cluster.status()).toMatchObject({ shard_count: 4, total_users: 10000, writes_paused: false });
    });
  }

  it("25: restart keeps strategy, shard count and the id counter", async () => {
    const a = await connect();
    await a.cluster.setStrategy("ring");
    await a.cluster.generate(100);
    await a.cluster.addShard();
    const b = await connect();
    expect(await b.cluster.status()).toMatchObject({ strategy: "ring", shard_count: 4, total_users: 100 });
    expect((await b.cluster.insert()).id).toBe(101);
  });

  it("26: during a real migration POST /api/users is 423 and 200 ids are found", async () => {
    let release!: () => void;
    let reached!: () => void;
    const paused = new Promise<void>((r) => (release = r));
    const hit = new Promise<void>((r) => (reached = r));
    const { cluster, bus } = await connect({ afterCopy: async () => { reached(); await paused; } });
    const app = buildApp({ cluster, bus, vizDir: import.meta.dirname });
    await cluster.generate(10000);
    const run = cluster.addShard();
    try {
      await hit; // everything copied, not switched, not deleted
      const res = await app.inject({ method: "POST", url: "/api/users", payload: {} });
      expect(res.statusCode).toBe(423);
      expect(res.json()).toEqual({ error: "Writes paused during migration" });
      for (let i = 0; i < 200; i++) {
        const id = 1 + ((i * 49) % 10000); // fixed stride: a failure reproduces
        expect(await cluster.get(id), `id ${id}`).not.toBeNull();
      }
    } finally {
      release();
      expect((await run).verified).toBe(true);
      await app.close();
    }
  });

  it("concurrent inserts get distinct ids (reserveIds is atomic)", async () => {
    const { cluster, pools } = await connect();
    const out = await Promise.all(Array.from({ length: 50 }, () => cluster.insert()));
    expect(new Set(out.map((u) => u.id)).size).toBe(50);
    await sqlCheck(pools, { strategy: "modulo", n: 3 }, 50);
  });
});
