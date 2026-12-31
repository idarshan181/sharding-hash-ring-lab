import { describe, expect, it } from "vitest";
import { ClusterError, ShardCluster } from "../src/cluster.ts";
import type { ClusterEvent } from "../src/events.ts";
import { MemShardDb, MemStateStore } from "../src/memStore.ts";
import { route } from "../src/router.ts";
import type { Rule } from "../src/router.ts";

type Faults = NonNullable<ConstructorParameters<typeof ShardCluster>[0]["faults"]>;

// Fakes outlive a cluster: building a second cluster on the same fakes is a restart.
function world() {
  return { shards: Array.from({ length: 5 }, () => new MemShardDb()), state: new MemStateStore(), events: [] as ClusterEvent[] };
}
type World = ReturnType<typeof world>;

function build(w: World, opts: { faults?: Faults; sleep?: (ms: number) => Promise<void> } = {}) {
  let seed = 1;
  return new ShardCluster({
    shards: w.shards,
    state: w.state,
    events: { publish: (e) => void w.events.push(e) },
    clock: { now: () => 1_700_000_000_000 },
    sleep: opts.sleep ?? (async () => {}),
    paceMs: 0,
    random: () => ((seed = (seed * 16807) % 2147483647) / 2147483647),
    faults: opts.faults,
  });
}

async function ready(opts: Parameters<typeof build>[1] = {}, w = world()) {
  const cluster = build(w, opts);
  await cluster.init();
  return { w, cluster };
}

// A promise the test releases by hand, plus a signal that the code under test reached it.
function gate() {
  let release!: () => void;
  let reached!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const hit = new Promise<void>((r) => (reached = r));
  return { wait: async () => { reached(); await wait; }, hit, release };
}

const BUSY_MIGRATE = "Migration in progress";
const names = (w: World) => w.events.map((e) => e.event);
const shardOf = (w: World, id: number) => w.shards.findIndex((s) => s.rows.has(id)) + 1;
const total = (w: World) => w.shards.reduce((n, s) => n + s.rows.size, 0);
function expectNoDuplicates(w: World, rule: Rule, expectedTotal: number) {
  const seen = new Set<number>();
  w.shards.forEach((s, i) => {
    for (const id of s.rows.keys()) {
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      expect(route(rule, id).shard_id).toBe(i + 1);
    }
  });
  expect(seen.size).toBe(expectedTotal);
}

describe("insert and generate", () => {
  it("8: three inserts get ids 1,2,3 on shards 2,3,1 and emit user_inserted", async () => {
    const { w, cluster } = await ready();
    const out = [await cluster.insert(), await cluster.insert(), await cluster.insert()];
    expect(out.map((u) => u.id)).toEqual([1, 2, 3]);
    expect(out.map((u) => u.shard_id)).toEqual([2, 3, 1]);
    expect(out[0].calculation.text).toBe("1 % 3 = 1 → shard 2");
    const inserted = w.events.filter((e) => e.event === "user_inserted");
    expect(inserted).toHaveLength(3);
    expect(inserted[0]).toMatchObject({ user_id: 1, shard_id: 2 });
    expect(out[0].email).toMatch(/^user1_[a-z0-9]{6}@shard\.demo$/);
  });

  it("9: generate 10,000 splits evenly, reports progress per 500, rejects a concurrent generate", async () => {
    const g = gate();
    let first = true;
    const { w, cluster } = await ready({ sleep: async () => { if (first) { first = false; await g.wait(); } } });
    const run = cluster.generate(10000);
    await g.hit;
    await expect(cluster.generate(10)).rejects.toMatchObject({ status: 409, message: "Bulk insert already running" });
    g.release();
    expect(await run).toEqual({ inserted: 10000 });
    expect(w.shards.slice(0, 3).map((s) => s.rows.size)).toEqual([3333, 3334, 3333]);
    const progress = w.events.filter((e) => e.event === "bulk_progress");
    expect(progress).toHaveLength(20);
    expect(progress.at(-1)).toMatchObject({ inserted: 10000, target: 10000, percent: 100 });
    expect(names(w).at(-1)).not.toBe("bulk_progress");
    expect(names(w)).toContain("bulk_completed");
  });

  it("10: get finds every id on the shard the rule names; 10,001 is missing", async () => {
    const { w, cluster } = await ready();
    await cluster.generate(10000);
    for (let id = 1; id <= 10000; id++) {
      const u = await cluster.get(id);
      expect(u?.shard_id).toBe(route({ strategy: "modulo", n: 3 }, id).shard_id);
      if (id % 1000 === 0) expect(shardOf(w, id)).toBe(u?.shard_id);
    }
    expect(await cluster.get(10001)).toBeNull();
  });
});

describe("migration", () => {
  it("11: add shard under modulo moves 7,499 and verifies", async () => {
    const { w, cluster } = await ready();
    await cluster.generate(10000);
    w.events.length = 0;
    const r = await cluster.addShard();
    expect(r).toEqual({ verified: true, moved: 7499, total: 10000, shard_count: 4 });
    expectNoDuplicates(w, { strategy: "modulo", n: 4 }, 10000);
    const seq = names(w).filter((n) => n.startsWith("migration_"));
    expect(seq[0]).toBe("migration_started");
    expect(seq.at(-1)).toBe("migration_completed");
    expect(seq.slice(1, -1).every((n) => n === "migration_progress")).toBe(true);
    expect(seq.length).toBeGreaterThan(3);
    const started = w.events.find((e) => e.event === "migration_started");
    expect(started).toMatchObject({ total: 10000, moving: 7499 });
    expect(w.events.filter((e) => e.event === "migration_progress").at(-1)).toMatchObject({ moved: 7499, percent: 100 });
    // Pages lock their buttons from the last status event; it must show the migration as over.
    expect(w.events.filter((e) => e.event === "status").at(-1)).toMatchObject({ migrating: false, writes_paused: false });
  });

  it("12: add shard under ring moves 2,250-2,750 and verifies", async () => {
    const { w, cluster } = await ready();
    await cluster.setStrategy("ring");
    await cluster.generate(10000);
    const r = await cluster.addShard();
    expect(r.verified).toBe(true);
    expect(r.moved).toBeGreaterThanOrEqual(2250);
    expect(r.moved).toBeLessThanOrEqual(2750);
    expectNoDuplicates(w, { strategy: "ring", n: 4 }, 10000);
  });

  it("13: during a migration writes get 423 and reads still find every row", async () => {
    const g = gate();
    const { cluster } = await ready({ faults: { afterCopy: g.wait } });
    await cluster.generate(10000);
    const run = cluster.addShard();
    await g.hit; // all rows copied, not yet switched or deleted
    await expect(cluster.insert()).rejects.toMatchObject({ status: 423, message: "Writes paused during migration" });
    await expect(cluster.generate(10)).rejects.toMatchObject({ status: 423 });
    for (let id = 1; id <= 10000; id++) expect(await cluster.get(id)).not.toBeNull();
    g.release();
    expect((await run).verified).toBe(true);
  });

  it("14: 409 for add shard at 5, during generate, and strategy during a migration", async () => {
    const w = world();
    await w.state.save({ shard_count: 5 });
    const full = await ready({}, w);
    await expect(full.cluster.addShard()).rejects.toMatchObject({ status: 409 });

    const g = gate();
    const a = await ready({ sleep: g.wait });
    const gen = a.cluster.generate(1000);
    await g.hit;
    await expect(a.cluster.addShard()).rejects.toBeInstanceOf(ClusterError);
    await expect(a.cluster.addShard()).rejects.toMatchObject({ status: 409 });
    g.release();
    await gen;

    const m = gate();
    const b = await ready({ faults: { beforeCopy: m.wait } });
    await b.cluster.generate(100);
    const run = b.cluster.addShard();
    await m.hit;
    await expect(b.cluster.setStrategy("ring")).rejects.toMatchObject({ status: 409 });
    m.release();
    await run;
  });

  for (const point of ["afterCopy", "afterSwitch"] as const) {
    it(`${point === "afterCopy" ? "15: crash after copy" : "16: crash after switch"} resumes on init`, async () => {
      const boom = { [point]: () => { throw new Error("crash"); } };
      const first = await ready({ faults: boom });
      await first.cluster.generate(10000);
      await expect(first.cluster.addShard()).rejects.toThrow("crash");
      expect(total(first.w)).toBeGreaterThan(10000); // rows copied, not yet deleted: on two shards
      const second = build(first.w);
      await second.init();
      expectNoDuplicates(first.w, { strategy: "modulo", n: 4 }, 10000);
      expect(await first.w.state.load()).toMatchObject({ strategy: "modulo", shard_count: 4, migration: null });
      expect(first.w.events.filter((e) => e.event === "migration_completed").at(-1)).toMatchObject({ verified: true, total: 10000 });
      expect((await second.status()).writes_paused).toBe(false);
    });
  }

  it("17: get falls back to the other rule's shard while a migration is recorded", async () => {
    const g = gate();
    const { w, cluster } = await ready({ faults: { beforeCopy: g.wait } });
    await cluster.generate(30);
    const run = cluster.addShard();
    await g.hit;
    // id 5: modulo 3 puts it on shard 3, modulo 4 on shard 2. Move it as a half-done copy would.
    const row = (await w.shards[2].get(5))!;
    await w.shards[2].deleteIds([5]);
    await w.shards[1].copyIn([row]);
    expect((await cluster.get(5))?.shard_id).toBe(2);
    g.release();
    await run;
  });
});

describe("rules", () => {
  it("18: strategy on empty cluster is saved; non-empty migrates; same is a no-op", async () => {
    const { w, cluster } = await ready();
    await cluster.setStrategy("ring");
    expect(names(w)).not.toContain("migration_started");
    expect((await w.state.load()).strategy).toBe("ring");

    await cluster.generate(300);
    w.events.length = 0;
    await cluster.setStrategy("ring");
    expect(names(w).filter((n) => n.startsWith("migration_"))).toEqual([]);

    // The response is what the page applies last, so it must show the migration as over.
    expect(await cluster.setStrategy("modulo")).toMatchObject({ strategy: "modulo", migrating: false, writes_paused: false });
    expect(names(w)).toContain("migration_started");
    expect(await cluster.status()).toMatchObject({ strategy: "modulo", shard_count: 3, total_users: 300 });
    expectNoDuplicates(w, { strategy: "modulo", n: 3 }, 300);
  });

  it("19: reset empties all shards, goes to 3 shards, keeps strategy, ids restart at 1", async () => {
    const { w, cluster } = await ready();
    await cluster.setStrategy("ring");
    await cluster.generate(500);
    await cluster.addShard();
    await cluster.addShard();
    await cluster.reset();
    expect(total(w)).toBe(0);
    expect(await cluster.status()).toMatchObject({ strategy: "ring", shard_count: 3, total_users: 0 });
    expect((await cluster.insert()).id).toBe(1);
    expect(names(w)).toContain("reset_completed");
  });

  it("20: a new cluster on the same fakes restores strategy, shard count and id counter", async () => {
    const { w, cluster } = await ready();
    await cluster.setStrategy("ring");
    await cluster.generate(100);
    await cluster.addShard();
    const again = build(w);
    await again.init();
    expect(await again.status()).toMatchObject({ strategy: "ring", shard_count: 4, total_users: 100 });
    expect((await again.insert()).id).toBe(101);
  });

  it("counts, sample and activity", async () => {
    const { cluster } = await ready();
    await cluster.generate(10);
    expect((await cluster.count()).total).toBe(10);
    expect((await cluster.sample(4)).map((u) => u.id)).toEqual([1, 2, 3, 4]);
    const s = await cluster.shards();
    expect(s.map((x) => x.query_count)).toEqual([2, 2, 2]);
    expect(s[0]).toMatchObject({ shard_id: 1, status: "online", activity: "sample" });
  });
});

// A fake whose insertMany waits at a gate: lets a test hold an insert in flight.
class GatedShard extends MemShardDb {
  gate: { wait: () => Promise<void> } | null = null;
  override async insertMany(users: Parameters<MemShardDb["insertMany"]>[0]) {
    await this.gate?.wait();
    return super.insertMany(users);
  }
}
// A fake that fails or ignores chosen operations, to break a migration midway.
class BrokenShard extends MemShardDb {
  failCopyOnCall = 0;
  skipDelete = false;
  copyCalls = 0;
  override async copyIn(users: Parameters<MemShardDb["copyIn"]>[0]) {
    if (++this.copyCalls === this.failCopyOnCall) throw new Error("disk full");
    return super.copyIn(users);
  }
  override async deleteIds(ids: number[]) {
    if (!this.skipDelete) return super.deleteIds(ids);
  }
}

describe("review fixes", () => {
  // Guards the drain() call in moveRows: without it the row lands after the scan and verify fails.
  it("an insert in flight when a migration starts is not stranded", async () => {
    const w = world();
    const gated = new GatedShard();
    w.shards[0] = gated; // id 3 lands on shard 1 under modulo 3, and belongs on shard 4 under modulo 4
    const { cluster } = await ready({}, w);
    await cluster.generate(2);
    const g = gate();
    gated.gate = g;
    const ins = cluster.insert();
    await g.hit; // reserved id 3, waiting to write
    expect(gated.rows.has(3)).toBe(false); // the insert really is still in flight
    const add = cluster.addShard();
    g.release();
    await ins;
    expect((await add).verified).toBe(true);
    expect((await cluster.get(3))?.shard_id).toBe(4);
  });

  it("only one of two concurrent cluster changes runs", async () => {
    const a = await ready();
    const r1 = await Promise.allSettled([a.cluster.setStrategy("ring"), a.cluster.setStrategy("ring")]);
    const b = await ready();
    const r2 = await Promise.allSettled([b.cluster.setStrategy("ring"), b.cluster.addShard()]);
    const c = await ready();
    const r3 = await Promise.allSettled([c.cluster.reset(), c.cluster.generate(100)]);
    const expected = [BUSY_MIGRATE, BUSY_MIGRATE, "Reset in progress"];
    [r1, r2, r3].forEach((pair, i) => {
      expect(pair.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const rejected = pair.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ status: 409, message: expected[i] });
    });
  });

  it("reset blocks inserts from its first moment and waits for one already in flight", async () => {
    const w = world();
    const gated = new GatedShard();
    w.shards[1] = gated; // id 1 lands on shard 2
    const { cluster } = await ready({}, w);
    const g = gate();
    gated.gate = g;
    const inflight = cluster.insert();
    await g.hit;
    const reset = cluster.reset();
    await expect(cluster.insert()).rejects.toMatchObject({ status: 409, message: "Reset in progress" });
    g.release();
    await inflight;
    await reset;
    expect(total(w)).toBe(0); // the in-flight row landed first, then reset wiped it
    expect((await cluster.insert()).id).toBe(1); // the counter restarted with no collision
  });

  it("setStrategy on an empty-looking cluster waits for an in-flight insert, then migrates it", async () => {
    const w = world();
    const gated = new GatedShard();
    w.shards[1] = gated; // id 1: shard 2 under modulo 3, shard 1 under ring 3
    const { cluster } = await ready({}, w);
    const g = gate();
    gated.gate = g;
    const inflight = cluster.insert();
    await g.hit;
    const change = cluster.setStrategy("ring");
    g.release();
    await inflight;
    await change;
    expect(await cluster.status()).toMatchObject({ strategy: "ring", total_users: 1, writes_paused: false });
    expect((await cluster.get(1))?.shard_id).toBe(1);
    expectNoDuplicates(w, { strategy: "ring", n: 3 }, 1);
  });

  it("an error outside the migration path is a plain Internal error after an interrupted migration", async () => {
    const w = world();
    const broken = new BrokenShard();
    w.shards[3] = broken;
    broken.failCopyOnCall = 1;
    const { cluster } = await ready({}, w);
    await cluster.generate(100);
    await expect(cluster.addShard()).rejects.toThrow("disk full");
    w.events.length = 0;
    w.shards[0].count = async () => {
      throw new Error("unrelated");
    };
    await expect(cluster.count()).rejects.toThrow("unrelated");
    expect(w.events.at(-1)).toMatchObject({ event: "operation_error", message: "Internal error" });
  });

  it("a DB error mid-migration keeps writes paused and the record; init() resumes", async () => {
    const w = world();
    const broken = new BrokenShard();
    w.shards[3] = broken; // shard 4 receives the copies
    broken.failCopyOnCall = 2; // call 1 succeeds and call 2 fails, so the migration dies with some rows already copied
    const { cluster } = await ready({}, w);
    await cluster.generate(2000);
    await expect(cluster.addShard()).rejects.toThrow("disk full");
    expect(broken.copyCalls).toBe(2);
    expect(await cluster.status()).toMatchObject({ writes_paused: true });
    expect((await w.state.load()).migration).not.toBeNull();
    for (const op of [() => cluster.addShard(), () => cluster.setStrategy("ring"), () => cluster.reset()]) {
      await expect(op()).rejects.toMatchObject({ status: 409, message: "Migration interrupted: restart the server to resume" });
    }
    expect(w.events.at(-1)).toMatchObject({ event: "operation_error", message: "Migration interrupted: restart the server to resume" });
    broken.failCopyOnCall = 0;
    const again = build(w);
    await again.init();
    expectNoDuplicates(w, { strategy: "modulo", n: 4 }, 2000);
    expect(await again.status()).toMatchObject({ writes_paused: false, total_users: 2000 });
  });

  it("a failed verify keeps the record and writes paused; a restart re-runs it", async () => {
    const w = world();
    const broken = new BrokenShard();
    broken.skipDelete = true; // old copies are never removed, so rows end up on two shards
    w.shards[0] = broken;
    const { cluster } = await ready({}, w);
    await cluster.generate(300);
    expect((await cluster.addShard()).verified).toBe(false);
    expect(await cluster.status()).toMatchObject({ writes_paused: true });
    expect((await w.state.load()).migration).not.toBeNull();
    await expect(cluster.insert()).rejects.toMatchObject({ status: 423 });
    broken.skipDelete = false;
    const again = build(w);
    await again.init();
    expectNoDuplicates(w, { strategy: "modulo", n: 4 }, 300);
  });

  it("while rows sit on two shards, count, status and sample still report distinct rows", async () => {
    const g = gate();
    const { cluster } = await ready({ faults: { afterCopy: g.wait } });
    await cluster.generate(1000);
    const run = cluster.addShard();
    await g.hit;
    expect((await cluster.count()).total).toBe(1000);
    expect((await cluster.status()).total_users).toBe(1000);
    expect((await cluster.sample(10)).map((u) => u.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    g.release();
    await run;
    expect((await cluster.count()).total).toBe(1000);
  });

  it("get does not ask the same shard twice during a migration", async () => {
    const g = gate();
    const { w, cluster } = await ready({ faults: { beforeCopy: g.wait } });
    await cluster.generate(10);
    const run = cluster.addShard();
    await g.hit;
    w.events.length = 0;
    await cluster.get(12); // modulo 3 and modulo 4 both name shard 1
    expect(w.events.filter((e) => e.event === "query_routed")).toHaveLength(1);
    g.release();
    await run;
  });

  it("generate rejects a bad count with 400", async () => {
    const { cluster } = await ready();
    for (const count of [0, -1, 1.5, 50001, NaN]) {
      await expect(cluster.generate(count)).rejects.toMatchObject({ status: 400 });
    }
  });

  it("fake shard: a duplicate id inside one batch rejects the whole batch", async () => {
    const db = new MemShardDb();
    const u = { id: 1, name: "A", email: "a@x", created_at: "t" };
    await expect(db.insertMany([u, { ...u }])).rejects.toThrow();
    expect(await db.count()).toBe(0);
  });

  it("fake shard: stored rows are copies, not shared references", async () => {
    const db = new MemShardDb();
    const u = { id: 1, name: "A", email: "a@x", created_at: "t" };
    await db.insertMany([u]);
    (await db.get(1))!.name = "changed";
    u.name = "mutated";
    expect((await db.get(1))!.name).toBe("A");
  });

  it("fake state: an undefined entry in a patch is skipped", async () => {
    const s = new MemStateStore();
    await s.save({ strategy: undefined });
    expect((await s.load()).strategy).toBe("modulo");
  });
});
