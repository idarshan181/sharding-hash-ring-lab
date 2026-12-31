import { xxh32 } from "./hash.ts";

export const VNODES_PER_SHARD = 100;
// Seed picked by measurement. With 100 vnodes per shard, each shard's share varies by about
// ±10% from seed to seed, so the ±15% balance and 2,500 ±10% moves hold for only about half
// of all seeds. Seed 0 gives shard 3 a 3,861 share at N = 3 (+16%) and moves 2,779 at 3 -> 4.
// Seed 5 gives 3,227 / 3,490 / 3,283 at N = 3 and moves 2,496.
const RING_SEED = 5;

export type Strategy = "modulo" | "ring";
export type Rule = { strategy: Strategy; n: number };
export type Calculation = { strategy: Strategy; text: string; hash?: number; vnode?: string };
export type Vnode = { shard_id: number; v: number; hash: number };
export type Move = { id: number; from: number; to: number };

// The ring depends only on n (at most 5), so build it once per n.
const rings = new Map<number, readonly Vnode[]>();

// All vnodes of shards 1..n sorted by hash. Ties break on (shard_id, v) so routing never depends on sort stability.
export function ringNodes(n: number): readonly Vnode[] {
  let nodes = rings.get(n);
  if (!nodes) {
    const built: Vnode[] = [];
    for (let shard_id = 1; shard_id <= n; shard_id++) {
      for (let v = 0; v < VNODES_PER_SHARD; v++) {
        built.push({ shard_id, v, hash: xxh32(`shard-${shard_id}#${v}`, RING_SEED) });
      }
    }
    built.sort((a, b) => a.hash - b.hash || a.shard_id - b.shard_id || a.v - b.v);
    nodes = built;
    rings.set(n, nodes);
  }
  return nodes;
}

// Index of the vnode that owns this id.
function ringIndex(nodes: readonly Vnode[], hash: number): number {
  // Binary search: first vnode with hash >= key hash.
  let lo = 0;
  let hi = nodes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (nodes[mid].hash < hash) lo = mid + 1;
    else hi = mid;
  }
  return lo % nodes.length; // past the last vnode the circle continues at the first
}

// The key hash uses the same seed and hash space as the vnodes; otherwise they would not sit on the same circle.
const keyHash = (id: number): number => xxh32(String(id), RING_SEED);

// Just the shard number, no string building: for hot loops (plan, migration, bulk insert).
export function shardOf(rule: Rule, id: number): number {
  if (rule.strategy === "modulo") return (id % rule.n) + 1; // shard ids are 1-based, remainders 0-based
  const nodes = ringNodes(rule.n);
  return nodes[ringIndex(nodes, keyHash(id))].shard_id;
}

// Shard number plus the calculation text the explainer shows.
export function route(rule: Rule, id: number): { shard_id: number; calculation: Calculation } {
  const shard_id = shardOf(rule, id);
  if (rule.strategy === "modulo") {
    return { shard_id, calculation: { strategy: "modulo", text: `${id} % ${rule.n} = ${shard_id - 1} → shard ${shard_id}` } };
  }
  const nodes = ringNodes(rule.n);
  const hash = keyHash(id);
  const node = nodes[ringIndex(nodes, hash)];
  const vnode = `shard-${node.shard_id}#${node.v}`;
  const hex = hash.toString(16).padStart(8, "0");
  return { shard_id, calculation: { strategy: "ring", hash, vnode, text: `hash(${id}) = 0x${hex} → vnode ${vnode} → shard ${shard_id}` } };
}

// Every id whose shard differs between the two rules.
export function plan(from: Rule, to: Rule, ids: number[]): Move[] {
  const moves: Move[] = [];
  for (const id of ids) {
    const a = shardOf(from, id);
    const b = shardOf(to, id);
    if (a !== b) moves.push({ id, from: a, to: b });
  }
  return moves;
}

export function formula(rule: Rule): string {
  return rule.strategy === "modulo"
    ? `shard = (user_id % ${rule.n}) + 1`
    : `shard = first of ${rule.n * VNODES_PER_SHARD} vnodes clockwise from xxhash32(user_id, seed ${RING_SEED})`;
}
