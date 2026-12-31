import type { ClusterEvent, EventSink } from "./events.ts";
import { formula, route, shardOf } from "./router.ts";
import type { Calculation, Rule, Strategy } from "./router.ts";
import type { ShardDb, StateStore, User } from "./store.ts";
import { makeUser } from "./users.ts";

const MAX_SHARDS = 5;
const DEFAULT_SHARDS = 3;
const MIGRATION_BATCH = 250;
const BULK_BATCH = 500;
const IDLE_AFTER_MS = 1500;
const MAX_GENERATE = 50000;
const INTERRUPTED = "Migration interrupted: restart the server to resume";

// An error the HTTP layer turns into a status code and {"error": message}.
export class ClusterError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type ClusterDeps = {
  shards: ShardDb[]; // index 0 = shard 1; all five exist, only 1..shard_count are in use
  state: StateStore;
  events: EventSink;
  clock: { now(): number };
  sleep(ms: number): Promise<void>;
  paceMs: number;
  random: () => number;
  // Test-only hooks. Production passes none. A test throws to simulate a crash, or awaits to hold a
  // migration at a known point; there is no other way to freeze a migration in the middle.
  faults?: { beforeCopy?(): Promise<void>; afterCopy?(): void | Promise<void>; afterSwitch?(): void | Promise<void> };
};

type Busy = "generate" | "migrate" | "reset";
const BUSY_MESSAGE: Record<Busy, string> = {
  generate: "Bulk insert already running",
  migrate: "Migration in progress",
  reset: "Reset in progress",
};
type Op = "insert" | "select" | "sample" | "count" | "bulk" | "migrate";
type Group = { src: number; dest: number; ids: number[] };

export class ShardCluster {
  deps: ClusterDeps;
  rule: Rule = { strategy: "modulo", n: DEFAULT_SHARDS };
  migration: { from: Rule; to: Rule } | null = null;
  writesPaused = false;
  // One flag for every operation that must run alone. Claimed synchronously (before any await), so
  // two concurrent calls can never both pass the check.
  busy: Busy | null = null;
  // Set when a migration died or failed verification. The migration record stays in cluster_state and
  // writes stay paused on purpose: rows may be half-moved, and only a restart (init() resumes) is safe.
  interrupted = false;
  migrationError: unknown = null; // the error that interrupted it, so only that error gets the "interrupted" message
  inflightInserts = 0; // inserts that passed the write check but have not landed yet
  drainWaiters: (() => void)[] = [];
  migrationTotal: number | null = null; // distinct rows when the running migration started
  joining: number | null = null; // shard number that is joining during a migration
  queryCount = new Map<number, number>();
  lastOp = new Map<number, { op: Op; at: number }>();

  constructor(deps: ClusterDeps) {
    this.deps = deps;
  }

  // Load saved state; if a migration was interrupted, finish it before serving anything.
  async init(): Promise<void> {
    const s = await this.deps.state.load();
    this.rule = { strategy: s.strategy, n: s.shard_count };
    if (s.migration) {
      this.writesPaused = true;
      const { to, from } = s.migration;
      await this.run("migrate", () => this.migrate(to, from));
    }
  }

  // ---- writes ----

  async insert() {
    return this.guard(async () => {
      this.assertWritable();
      // Counted until the row lands, so a migration can wait for us before it scans the shards.
      this.inflightInserts++;
      let id: number;
      let shard_id: number;
      let calculation: Calculation;
      let user: User;
      try {
        id = await this.deps.state.reserveIds(1);
        ({ shard_id, calculation } = route(this.rule, id));
        user = makeUser(id, this.deps.random, this.nowIso());
        await this.deps.shards[shard_id - 1].insertMany([user]);
      } finally {
        this.inflightInserts--;
        if (this.inflightInserts === 0) this.drainWaiters.splice(0).forEach((resolve) => resolve());
      }
      this.touch(shard_id, "insert");
      this.emit({ event: "user_inserted", user_id: id, shard_id, calculation });
      await this.publishState();
      return { id, name: user.name, email: user.email, shard_id, calculation };
    });
  }

  async generate(count: number): Promise<{ inserted: number }> {
    return this.guard(async () => {
      if (!Number.isInteger(count) || count < 1 || count > MAX_GENERATE) {
        throw new ClusterError(400, `count must be an integer from 1 to ${MAX_GENERATE}`);
      }
      this.assertWritable();
      return this.run("generate", async () => {
        const first = await this.deps.state.reserveIds(count); // one atomic block for the whole run
        const started = this.deps.clock.now();
        let inserted = 0;
        for (let offset = 0; offset < count; offset += BULK_BATCH) {
          const size = Math.min(BULK_BATCH, count - offset);
          const perShard = new Map<number, User[]>();
          for (let i = 0; i < size; i++) {
            const id = first + offset + i;
            const shard = shardOf(this.rule, id);
            if (!perShard.has(shard)) perShard.set(shard, []);
            perShard.get(shard)!.push(makeUser(id, this.deps.random, this.nowIso()));
          }
          await Promise.all([...perShard].map(([shard, users]) => this.deps.shards[shard - 1].insertMany(users)));
          for (const shard of perShard.keys()) this.touch(shard, "bulk");
          inserted += size;
          const secs = Math.max((this.deps.clock.now() - started) / 1000, 0.001);
          this.emit({
            event: "bulk_progress",
            inserted,
            target: count,
            percent: Math.round((inserted / count) * 100),
            users_per_sec: Math.round(inserted / secs),
          });
          await this.publishState();
          await this.deps.sleep(this.deps.paceMs);
        }
        this.emit({ event: "bulk_completed", inserted });
        return { inserted };
      });
    });
  }

  // ---- reads ----

  async get(id: number) {
    return this.guard(async () => {
      const rules = [this.rule];
      // While a migration is recorded the row may sit under the other rule, so ask that shard too,
      // unless the other rule names the same shard (asking twice would double the query count).
      if (this.migration) {
        const other = sameRule(this.migration.to, this.rule) ? this.migration.from : this.migration.to;
        if (shardOf(other, id) !== shardOf(this.rule, id)) rules.push(other);
      }
      for (const rule of rules) {
        const { shard_id, calculation } = route(rule, id);
        const user = await this.deps.shards[shard_id - 1].get(id);
        this.touch(shard_id, "select");
        this.countQuery(shard_id);
        this.emit({ event: "query_routed", user_id: id, shard_id, type: "select", calculation });
        if (user) return { ...user, shard_id, calculation };
      }
      return null;
    });
  }

  async sample(limit: number): Promise<(User & { shard_id: number })[]> {
    return this.guard(async () => {
      const lists = await Promise.all(
        this.activeShards().map(async (shard) => {
          const users = await this.deps.shards[shard - 1].sample(limit);
          this.fanOut(shard, "sample");
          return users.map((u) => ({ ...u, shard_id: shard }));
        }),
      );
      // While rows sit on two shards (copy done, delete not yet) the same id can come back twice.
      const byId = new Map<number, User & { shard_id: number }>();
      for (const u of lists.flat()) if (!byId.has(u.id)) byId.set(u.id, u);
      return [...byId.values()].sort((a, b) => a.id - b.id).slice(0, limit);
    });
  }

  async count(): Promise<{ total: number; per_shard: { shard_id: number; count: number }[] }> {
    return this.guard(async () => {
      const per_shard = await Promise.all(
        this.activeShards().map(async (shard_id) => {
          const count = await this.deps.shards[shard_id - 1].count();
          this.fanOut(shard_id, "count");
          return { shard_id, count };
        }),
      );
      return { total: this.migrationTotal ?? per_shard.reduce((n, s) => n + s.count, 0), per_shard };
    });
  }

  // ---- cluster changes ----

  async addShard(): Promise<{ verified: boolean; moved: number; total: number; shard_count: number }> {
    return this.guard(() =>
      this.run("migrate", async () => {
        if (this.rule.n >= MAX_SHARDS) throw new ClusterError(409, `Already at the maximum of ${MAX_SHARDS} shards`);
        const r = await this.migrate({ strategy: this.rule.strategy, n: this.rule.n + 1 });
        return { ...r, shard_count: this.rule.n };
      }),
    );
  }

  async setStrategy(strategy: Strategy) {
    return this.guard(async () => {
      await this.run("migrate", async () => {
        if (strategy === this.rule.strategy) return;
        // Pause first and let in-flight inserts land, then count: an insert in the gap would otherwise
        // land under the old strategy and the flip below would strand it.
        this.writesPaused = true;
        let handedToMigrate = false;
        try {
          await this.drain();
          if ((await this.totalUsers()) === 0) {
            await this.deps.state.save({ strategy });
            this.rule = { strategy, n: this.rule.n };
            await this.publishState();
          } else {
            handedToMigrate = true; // migrate owns the pause from here, including after a failure
            await this.migrate({ strategy, n: this.rule.n });
          }
        } finally {
          if (!handedToMigrate) this.writesPaused = false;
        }
      });
      // Read status after run() releases busy; inside it, migrating would still read true.
      return this.status();
    });
  }

  async reset() {
    return this.guard(() =>
      this.run("reset", async () => {
        await this.drain(); // let inserts that already passed the write check land before we wipe
        for (const db of this.deps.shards) await db.truncate(); // all five, not just the active ones
        await this.deps.state.save({ shard_count: DEFAULT_SHARDS, next_id: 1, migration: null });
        this.rule = { strategy: this.rule.strategy, n: DEFAULT_SHARDS };
        this.queryCount.clear();
        this.lastOp.clear();
        this.emit({ event: "reset_completed" });
        await this.publishState();
        return this.status();
      }),
    );
  }

  // Copy -> switch -> delete, so a crash at any point leaves every row on at least one shard.
  // Rows move from where they ARE, not where the old rule says: that makes a re-run after a crash safe.
  async migrate(to: Rule, savedFrom?: Rule): Promise<{ verified: boolean; moved: number; total: number }> {
    const from = savedFrom ?? this.rule;
    // Paused first, synchronously: after this line no new insert can pass the write check, so no row
    // can land on a shard we have already scanned.
    this.writesPaused = true;
    this.migration = { from, to };
    this.joining = to.n > from.n ? to.n : null;
    try {
      return await this.moveRows(from, to);
    } catch (e) {
      // On purpose we leave writes paused and the migration record in place: rows may be half-moved, and
      // re-running from the record (init() does it on restart) is the only safe way out. Busy is released
      // by run(), so status and reads still work.
      this.interrupted = true;
      this.migrationError = e;
      throw e;
    }
  }

  async moveRows(from: Rule, to: Rule): Promise<{ verified: boolean; moved: number; total: number }> {
    const upper = Math.max(from.n, to.n);
    const shardNums = Array.from({ length: upper }, (_, i) => i + 1);
    // The record goes to disk BEFORE any row moves; init() reads it to resume after a crash.
    await this.deps.state.save({ migration: { from, to } });
    await this.drain(); // inserts that passed the write check earlier must land before we scan

    const location = await this.locate(shardNums);
    const total = location.size;
    this.migrationTotal = total; // rows exist twice mid-copy; counts report this until we finish
    // Group rows that are not (only) on their destination by (source, destination), in batches.
    const groups: Group[] = [];
    const movingIds = new Set<number>();
    for (const [id, onShards] of location) {
      const dest = shardOf(to, id);
      for (const src of onShards) {
        if (src === dest) continue;
        movingIds.add(id);
        let g = groups.find((x) => x.src === src && x.dest === dest);
        if (!g) groups.push((g = { src, dest, ids: [] }));
        g.ids.push(id);
      }
    }
    const moving = movingIds.size;
    this.emit({ event: "migration_started", old_formula: formula(from), new_formula: formula(to), total, moving });
    await this.publishState();
    await this.deps.faults?.beforeCopy?.();

    // 1. COPY. copyIn is ON CONFLICT DO NOTHING, so rows already copied by a crashed run are skipped.
    let moved = 0;
    for (const g of groups) {
      for (const ids of batches(g.ids, MIGRATION_BATCH)) {
        await this.deps.shards[g.dest - 1].copyIn(await this.deps.shards[g.src - 1].getMany(ids));
        moved += ids.length;
        this.touch(g.src, "migrate");
        this.touch(g.dest, "migrate");
        this.emit({
          event: "migration_progress",
          moved: Math.min(moved, moving),
          moving,
          percent: moving ? Math.round((Math.min(moved, moving) / moving) * 100) : 100,
          from_shard: g.src,
          to_shard: g.dest,
        });
        await this.deps.sleep(this.deps.paceMs);
      }
    }
    await this.deps.faults?.afterCopy?.();

    // 2. SWITCH. From here every new read goes to the new rule; the copies are already in place.
    await this.deps.state.save({ strategy: to.strategy, shard_count: to.n });
    this.rule = to;
    await this.deps.faults?.afterSwitch?.();

    // 3. DELETE the old copies, only after the switch, so nothing is ever deleted before it is reachable.
    for (const g of groups) {
      for (const ids of batches(g.ids, MIGRATION_BATCH)) await this.deps.shards[g.src - 1].deleteIds(ids);
    }

    // 4. VERIFY, again from where rows are: same total, no id on two shards, every id on the shard the new rule names.
    const after = await this.locate(shardNums);
    let verified = after.size === total;
    for (const [id, onShards] of after) {
      if (onShards.length !== 1 || onShards[0] !== shardOf(to, id)) verified = false;
    }
    this.emit({ event: "migration_completed", verified, moved: moving, total });
    if (!verified) {
      // Same stance as a crash: keep the record and the pause so a restart re-runs the migration.
      // migration, migrationTotal and joining stay set too, on purpose: a restart resumes from the record,
      // and until then reads keep asking both shards and counts keep reporting distinct rows.
      // console.error is for operators; operation_error only reaches pages that are open right now.
      console.error(`migration verify failed: before ${total}, after ${after.size}`);
      this.interrupted = true;
      this.emit({ event: "operation_error", message: "Migration verification failed" });
      await this.publishState();
      return { verified, moved: moving, total };
    }

    await this.deps.state.save({ migration: null });
    this.migration = null;
    this.migrationTotal = null;
    this.joining = null;
    this.writesPaused = false;
    await this.publishState();
    return { verified, moved: moving, total };
  }

  // ---- status ----

  async status() {
    return {
      strategy: this.rule.strategy,
      shard_count: this.rule.n,
      total_users: await this.totalUsers(),
      routing_formula: formula(this.rule),
      writes_paused: this.writesPaused,
      migrating: this.migrating,
    };
  }

  async shards() {
    const now = this.deps.clock.now();
    const nums = this.activeShards();
    const counts = await Promise.all(nums.map((n) => this.deps.shards[n - 1].count()));
    const sum = counts.reduce((a, b) => a + b, 0);
    return nums.map((shard_id, i) => {
      const last = this.lastOp.get(shard_id);
      return {
        shard_id,
        status: shard_id === this.joining ? "joining" : "online",
        user_count: counts[i],
        percent: sum ? Math.round((counts[i] / sum) * 1000) / 10 : 0,
        query_count: this.queryCount.get(shard_id) ?? 0,
        activity: last && now - last.at <= IDLE_AFTER_MS ? last.op : "idle",
      };
    });
  }

  // ---- helpers ----

  // Shards in use; the joining shard shows up during a migration.
  activeShards(): number[] {
    const n = this.joining ?? this.rule.n;
    return Array.from({ length: Math.max(n, this.rule.n) }, (_, i) => i + 1);
  }

  // shortcut: loads every id of every shard into memory, fine for 50k rows; page by id range beyond that.
  // id -> list of shards that hold it (more than one after a crash between copy and delete).
  async locate(shardNums: number[]): Promise<Map<number, number[]>> {
    const location = new Map<number, number[]>();
    for (const shard of shardNums) {
      for (const id of await this.deps.shards[shard - 1].ids()) {
        const list = location.get(id);
        if (list) list.push(shard);
        else location.set(id, [shard]);
      }
    }
    return location;
  }

  async totalUsers(): Promise<number> {
    if (this.migrationTotal !== null) return this.migrationTotal;
    const counts = await Promise.all(this.deps.shards.map((s) => s.count()));
    return counts.reduce((a, b) => a + b, 0);
  }

  // A migration is running, or one was interrupted and its record still exists.
  get migrating(): boolean {
    return this.busy === "migrate" || this.migration !== null;
  }

  assertWritable() {
    if (this.busy === "reset") throw new ClusterError(409, BUSY_MESSAGE.reset); // set synchronously when reset starts
    if (this.writesPaused) throw new ClusterError(423, "Writes paused during migration");
  }

  // Claim the one-at-a-time flag, run, release. The claim happens before any await.
  async run<T>(kind: Busy, fn: () => Promise<T>): Promise<T> {
    if (this.interrupted) throw new ClusterError(409, INTERRUPTED);
    if (this.busy) throw new ClusterError(409, BUSY_MESSAGE[this.busy]);
    this.busy = kind;
    try {
      return await fn();
    } finally {
      this.busy = null;
      // Every status sent inside fn still said busy; send the released state so open pages unlock.
      await this.publishState().catch((err: Error) => console.error("publishState failed:", err.message));
    }
  }

  // Resolves once no insert is between "passed the write check" and "row landed".
  async drain(): Promise<void> {
    if (this.inflightInserts > 0) await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  touch(shard: number, op: Op) {
    this.lastOp.set(shard, { op, at: this.deps.clock.now() });
  }

  countQuery(shard: number) {
    this.queryCount.set(shard, (this.queryCount.get(shard) ?? 0) + 1);
  }

  // One query_routed event per shard a fan-out query asks.
  fanOut(shard: number, type: "sample" | "count") {
    this.touch(shard, type);
    this.countQuery(shard);
    const calculation: Calculation = { strategy: this.rule.strategy, text: `${type} asks shard ${shard}` };
    this.emit({ event: "query_routed", user_id: null, shard_id: shard, type, calculation });
  }

  async publishState() {
    this.emit({ event: "status", ...(await this.status()) });
    this.emit({ event: "shards_snapshot", shards: await this.shards() });
  }

  emit(event: ClusterEvent) {
    this.deps.events.publish(event);
  }

  nowIso(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }

  // Any failure is also announced as operation_error, then rethrown for the HTTP layer.
  async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const message = e instanceof ClusterError
          ? e.message
          : e === this.migrationError // only the error that killed the migration gets the restart advice
            ? INTERRUPTED
            : "Internal error";
      this.emit({ event: "operation_error", message });
      throw e;
    }
  }
}

function sameRule(a: Rule, b: Rule): boolean {
  return a.strategy === b.strategy && a.n === b.n;
}

function batches<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}
