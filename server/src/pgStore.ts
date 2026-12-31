import type { Pool } from "pg";
import type { ClusterState, ShardDb, StateStore, User } from "./store.ts";

type UserRow = { id: string; name: string; email: string; created_at: Date };

// pg returns bigint as a string and timestamptz as a Date; the rest of the code wants number and ISO string.
const toUser = (r: UserRow): User => ({ id: Number(r.id), name: r.name, email: r.email, created_at: r.created_at.toISOString() });

export async function createSchema(pool: Pool): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id bigint PRIMARY KEY,
    name varchar(255) NOT NULL,
    email varchar(255) UNIQUE NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
}

export class PgShardDb implements ShardDb {
  pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  // Multi-row parameterised INSERT: ($1,$2,$3,$4),($5,...). Postgres allows 65,535 bind parameters per
  // statement and each row uses 4, so we send at most 16,000 rows per statement whatever the caller passes.
  async insert(users: User[], ignoreConflicts: boolean): Promise<void> {
    const onConflict = ignoreConflicts ? "ON CONFLICT (id) DO NOTHING" : "";
    for (let i = 0; i < users.length; i += 16000) {
      const chunk = users.slice(i, i + 16000);
      const values = chunk.map((_, j) => `($${j * 4 + 1}, $${j * 4 + 2}, $${j * 4 + 3}, $${j * 4 + 4})`).join(", ");
      const params = chunk.flatMap((u) => [u.id, u.name, u.email, u.created_at]);
      await this.pool.query(`INSERT INTO users (id, name, email, created_at) VALUES ${values} ${onConflict}`, params);
    }
  }
  insertMany(users: User[]): Promise<void> {
    return this.insert(users, false);
  }
  // ON CONFLICT DO NOTHING is what makes a re-run of the migration's copy step harmless.
  copyIn(users: User[]): Promise<void> {
    return this.insert(users, true);
  }
  async get(id: number): Promise<User | null> {
    const r = await this.pool.query<UserRow>("SELECT * FROM users WHERE id = $1", [id]);
    return r.rows[0] ? toUser(r.rows[0]) : null;
  }
  async getMany(ids: number[]): Promise<User[]> {
    const r = await this.pool.query<UserRow>("SELECT * FROM users WHERE id = ANY($1::bigint[])", [ids]);
    return r.rows.map(toUser);
  }
  async ids(): Promise<number[]> {
    const r = await this.pool.query<{ id: string }>("SELECT id FROM users");
    return r.rows.map((x) => Number(x.id));
  }
  async deleteIds(ids: number[]): Promise<void> {
    await this.pool.query("DELETE FROM users WHERE id = ANY($1::bigint[])", [ids]);
  }
  async count(): Promise<number> {
    const r = await this.pool.query<{ n: string }>("SELECT count(*) AS n FROM users");
    return Number(r.rows[0].n);
  }
  async sample(limit: number): Promise<User[]> {
    const r = await this.pool.query<UserRow>("SELECT * FROM users ORDER BY id LIMIT $1", [limit]);
    return r.rows.map(toUser);
  }
  async truncate(): Promise<void> {
    await this.pool.query("TRUNCATE users");
  }
}

const DEFAULTS: ClusterState = { strategy: "modulo", shard_count: 3, next_id: 1, migration: null };

// cluster_state(key, value jsonb) on shard 1, one row per ClusterState field.
export class PgStateStore implements StateStore {
  pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  async createSchema(): Promise<void> {
    await this.pool.query("CREATE TABLE IF NOT EXISTS cluster_state (key text PRIMARY KEY, value jsonb)");
  }
  async load(): Promise<ClusterState> {
    const r = await this.pool.query<{ key: string; value: unknown }>("SELECT key, value FROM cluster_state");
    return { ...DEFAULTS, ...Object.fromEntries(r.rows.map((x) => [x.key, x.value])) };
  }
  async save(patch: Partial<ClusterState>): Promise<void> {
    const entries = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (Object.keys(entries).length === 0) return;
    // One statement, so all keys change together or not at all: the migration's switch step saves
    // strategy and shard_count here and must never leave one new and one old. The upsert makes the
    // first save and later saves the same code path.
    await this.pool.query(
      `INSERT INTO cluster_state (key, value) SELECT key, value FROM jsonb_each($1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(entries)],
    );
  }
  // One statement, so Postgres's row lock makes concurrent callers get distinct blocks.
  // No row yet: the counter was implicitly 1 (the default), so the first insert stores 1 + count.
  // Row exists: add count. Either way the block starts at (new value - count).
  // `#>> '{}'` unwraps a jsonb scalar to text (value at the empty path), which can then be cast to
  // bigint; jsonb has no direct cast to bigint.
  async reserveIds(count: number): Promise<number> {
    const r = await this.pool.query<{ first: string }>(
      `INSERT INTO cluster_state (key, value) VALUES ('next_id', to_jsonb(1 + $1::bigint))
       ON CONFLICT (key) DO UPDATE SET value = to_jsonb((cluster_state.value #>> '{}')::bigint + $1::bigint)
       RETURNING (value #>> '{}')::bigint - $1::bigint AS first`,
      [count],
    );
    return Number(r.rows[0].first);
  }
}
