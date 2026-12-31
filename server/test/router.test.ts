import { describe, expect, it } from "vitest";
import { xxh32 } from "../src/hash.ts";
import { formula, plan, ringNodes, route } from "../src/router.ts";
import type { Rule } from "../src/router.ts";

const ids = Array.from({ length: 10000 }, (_, i) => i + 1);
const ring = (n: number): Rule => ({ strategy: "ring", n });
const modulo = (n: number): Rule => ({ strategy: "modulo", n });

describe("xxh32", () => {
  it("1: matches reference vectors (seed 0)", () => {
    expect(xxh32("", 0)).toBe(0x02cc5d05);
    expect(xxh32("a", 0)).toBe(0x550d7456);
    expect(xxh32("abc", 0)).toBe(0x32d153ff);
  });
  it("handles inputs of 16 bytes or more (4-lane path)", () => {
    expect(xxh32("Nobody inspects the spammish repetition", 0)).toBe(0xe2293b2f);
  });
});

describe("modulo", () => {
  it("2: routes id % n + 1", () => {
    const r = route(modulo(3), 7);
    expect(r.shard_id).toBe(2);
    expect(r.calculation).toEqual({ strategy: "modulo", text: "7 % 3 = 1 → shard 2" });
    expect(route(modulo(3), 3).shard_id).toBe(1);
    expect(route(modulo(4), 12).shard_id).toBe(1);
  });
  it("5: 3 -> 4 moves 7,499 (PLAN says 7,500; ids with id%12 in 0..2 stay: 2,501)", () => {
    expect(plan(modulo(3), modulo(4), ids)).toHaveLength(7499);
  });
  it("7: 4 -> 5 moves about 80%", () => {
    const moved = plan(modulo(4), modulo(5), ids).length;
    expect(moved).toBeGreaterThan(7500);
    expect(moved).toBeLessThan(8500);
  });
});

describe("ring", () => {
  it("3: is deterministic: an independently built ring routes every id the same", () => {
    // Rebuild the ring here from xxh32 directly, without the router's cache or search.
    const seed = 5;
    const vnodes = [];
    for (let shard = 1; shard <= 3; shard++) {
      for (let v = 0; v < 100; v++) vnodes.push({ shard, v, hash: xxh32(`shard-${shard}#${v}`, seed) });
    }
    vnodes.sort((a, b) => a.hash - b.hash || a.shard - b.shard || a.v - b.v);
    for (let id = 1; id <= 1000; id++) {
      const h = xxh32(String(id), seed);
      const owner = vnodes.find((x) => x.hash >= h) ?? vnodes[0]; // linear scan, wraps to the first
      const got = route(ring(3), id);
      expect(got.shard_id).toBe(owner.shard);
      expect(got.calculation.vnode).toBe(`shard-${owner.shard}#${owner.v}`);
    }
  });
  it("ring text names hash, vnode and shard", () => {
    const r = route(ring(3), 7);
    expect(r.calculation.text).toBe(
      `hash(7) = 0x${r.calculation.hash!.toString(16).padStart(8, "0")} → vnode ${r.calculation.vnode} → shard ${r.shard_id}`,
    );
    expect(r.calculation.vnode).toMatch(/^shard-\d#\d+$/);
  });
  it("4: balances within ±15%", () => {
    for (const n of [3, 4, 5]) {
      const counts = new Array(n).fill(0);
      for (const id of ids) counts[route(ring(n), id).shard_id - 1]++;
      for (const c of counts) {
        expect(c).toBeGreaterThanOrEqual((10000 / n) * 0.85);
        expect(c).toBeLessThanOrEqual((10000 / n) * 1.15);
      }
    }
  });
  it("6: 3 -> 4 moves 2,250-2,750, all to shard 4", () => {
    const moves = plan(ring(3), ring(4), ids);
    expect(moves.length).toBeGreaterThanOrEqual(2250);
    expect(moves.length).toBeLessThanOrEqual(2750);
    expect(moves.every((m) => m.to === 4)).toBe(true);
  });
  it("7: 3 -> 4 -> 5 only moves to the new shard each time", () => {
    for (const n of [3, 4]) {
      const moves = plan(ring(n), ring(n + 1), ids);
      expect(moves.length).toBeGreaterThan(0);
      expect(moves.every((m) => m.to === n + 1)).toBe(true);
    }
  });
  it("ringNodes is sorted by hash with 100 vnodes per shard", () => {
    const nodes = ringNodes(3);
    expect(nodes).toHaveLength(300);
    for (let i = 1; i < nodes.length; i++) expect(nodes[i].hash).toBeGreaterThanOrEqual(nodes[i - 1].hash);
  });
});

describe("formula", () => {
  it("matches PLAN.md strings", () => {
    expect(formula(modulo(3))).toBe("shard = (user_id % 3) + 1");
    expect(formula(ring(3))).toBe("shard = first of 300 vnodes clockwise from xxhash32(user_id, seed 5)");
  });
});
