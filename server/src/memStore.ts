import type { ClusterState, ShardDb, StateStore, User } from "./store.ts";

// In-memory fake of one shard. Behaves like the Postgres table where tests care.
export class MemShardDb implements ShardDb {
  rows = new Map<number, User>();

  async insertMany(users: User[]): Promise<void> {
    // Like a primary key: check everything first so a failed insert changes nothing.
    const seen = new Set<number>();
    for (const u of users) {
      if (this.rows.has(u.id) || seen.has(u.id)) throw new Error(`duplicate key: id ${u.id}`);
      seen.add(u.id);
    }
    for (const u of users) this.rows.set(u.id, { ...u }); // copies, like a real table: callers cannot edit stored rows
  }
  async copyIn(users: User[]): Promise<void> {
    for (const u of users) if (!this.rows.has(u.id)) this.rows.set(u.id, { ...u }); // ON CONFLICT DO NOTHING
  }
  async get(id: number): Promise<User | null> {
    const u = this.rows.get(id);
    return u ? { ...u } : null;
  }
  async getMany(ids: number[]): Promise<User[]> {
    return ids.flatMap((id) => (this.rows.has(id) ? [{ ...this.rows.get(id)! }] : []));
  }
  async ids(): Promise<number[]> {
    return [...this.rows.keys()];
  }
  async deleteIds(ids: number[]): Promise<void> {
    for (const id of ids) this.rows.delete(id);
  }
  async count(): Promise<number> {
    return this.rows.size;
  }
  async sample(limit: number): Promise<User[]> {
    return [...this.rows.values()].sort((a, b) => a.id - b.id).slice(0, limit).map((u) => ({ ...u }));
  }
  async truncate(): Promise<void> {
    this.rows.clear();
  }
}

// In-memory fake of cluster_state. Two clusters sharing one MemStateStore see the same state, like a restart.
export class MemStateStore implements StateStore {
  state: ClusterState = { strategy: "modulo", shard_count: 3, next_id: 1, migration: null };

  async load(): Promise<ClusterState> {
    return structuredClone(this.state);
  }
  async save(patch: Partial<ClusterState>): Promise<void> {
    // undefined means "not in the patch" (a real UPDATE would not touch the key)
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) Object.assign(this.state, { [k]: structuredClone(v) });
  }
  async reserveIds(count: number): Promise<number> {
    const first = this.state.next_id; // no await between read and write, so it is atomic
    this.state.next_id = first + count;
    return first;
  }
}
