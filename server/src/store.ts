import type { Rule } from "./router.ts";

export type User = { id: number; name: string; email: string; created_at: string };

// The seam to one shard's database. Adapters: PgShardDb (real) and MemShardDb (fake).
export interface ShardDb {
  insertMany(users: User[]): Promise<void>; // plain INSERT: a duplicate id rejects
  copyIn(users: User[]): Promise<void>; // INSERT ... ON CONFLICT (id) DO NOTHING, so a migration can re-run
  get(id: number): Promise<User | null>;
  getMany(ids: number[]): Promise<User[]>;
  ids(): Promise<number[]>; // every id on this shard
  deleteIds(ids: number[]): Promise<void>;
  count(): Promise<number>;
  sample(limit: number): Promise<User[]>; // ORDER BY id LIMIT n
  truncate(): Promise<void>;
}

export type ClusterState = {
  strategy: "modulo" | "ring";
  shard_count: number;
  next_id: number;
  migration: { from: Rule; to: Rule } | null;
};

// The seam to cluster_state (lives on shard 1 in Postgres).
export interface StateStore {
  load(): Promise<ClusterState>; // defaults: modulo, 3, next_id 1, migration null
  save(patch: Partial<ClusterState>): Promise<void>;
  reserveIds(count: number): Promise<number>; // atomic: returns the first id of a block of `count`
}
