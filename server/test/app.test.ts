import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.ts";
import { ShardCluster } from "../src/cluster.ts";
import { EventBus } from "../src/events.ts";
import type { ClusterEvent } from "../src/events.ts";
import { MemShardDb, MemStateStore } from "../src/memStore.ts";

const vizDir = resolve(import.meta.dirname, "../../viz");
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup() {
  const bus = new EventBus();
  const cluster = new ShardCluster({
    shards: Array.from({ length: 5 }, () => new MemShardDb()),
    state: new MemStateStore(),
    events: bus,
    clock: { now: () => 1_700_000_000_000 },
    sleep: async () => {},
    paceMs: 0,
    random: Math.random,
  });
  await cluster.init();
  const app = buildApp({ cluster, bus, vizDir });
  apps.push(app);
  return { app, cluster };
}

describe("21: routes", () => {
  it("status, shards, ring", async () => {
    const { app } = await setup();
    expect((await app.inject("/api/status")).json()).toEqual({
      strategy: "modulo", shard_count: 3, total_users: 0, routing_formula: "shard = (user_id % 3) + 1", writes_paused: false, migrating: false,
    });
    const shards = (await app.inject("/api/shards")).json();
    expect(shards).toHaveLength(3);
    expect(shards[0]).toEqual({ shard_id: 1, status: "online", user_count: 0, percent: 0, query_count: 0, activity: "idle" });
    const ring = (await app.inject("/api/ring")).json();
    expect(ring.shard_count).toBe(3);
    expect(ring.vnodes).toHaveLength(300);
    expect(Object.keys(ring.vnodes[0]).sort()).toEqual(["hash", "shard_id", "v"]);
  });

  it("insert, get, sample, count", async () => {
    const { app } = await setup();
    const created = (await app.inject({ method: "POST", url: "/api/users", payload: {} })).json();
    expect(created).toMatchObject({ id: 1, shard_id: 2, calculation: { strategy: "modulo", text: "1 % 3 = 1 → shard 2" } });
    expect(Object.keys(created).sort()).toEqual(["calculation", "email", "id", "name", "shard_id"]);
    const got = await app.inject("/api/users/1");
    expect(got.json()).toMatchObject({ id: 1, shard_id: 2, name: created.name, email: created.email });
    expect(got.json().created_at).toBeTypeOf("string");
    expect((await app.inject({ method: "POST", url: "/api/users/generate", payload: { count: 20 } })).json()).toEqual({ inserted: 20 });
    const sample = (await app.inject("/api/users/sample?limit=5")).json();
    expect(sample.users.map((u: { id: number }) => u.id)).toEqual([1, 2, 3, 4, 5]);
    expect(sample.users[0].shard_id).toBe(2);
    const count = (await app.inject("/api/users/count")).json();
    expect(count.total).toBe(21);
    expect(count.per_shard).toHaveLength(3);
    expect((await app.inject("/api/users/sample")).json().users).toHaveLength(10);
  });

  it("strategy, add shard, reset", async () => {
    const { app } = await setup();
    await app.inject({ method: "POST", url: "/api/users/generate", payload: { count: 100 } });
    const s = await app.inject({ method: "POST", url: "/api/strategy", payload: { strategy: "ring" } });
    expect(s.json()).toMatchObject({ strategy: "ring", shard_count: 3, total_users: 100 });
    const add = await app.inject({ method: "POST", url: "/api/shards/add", payload: {} });
    expect(add.json()).toMatchObject({ verified: true, total: 100, shard_count: 4 });
    expect(add.json().moved).toBeGreaterThan(0);
    const reset = (await app.inject({ method: "POST", url: "/api/reset", payload: {} })).json();
    expect(reset).toMatchObject({ strategy: "ring", shard_count: 3, total_users: 0 });
  });

  it("errors", async () => {
    const { app, cluster } = await setup();
    expect((await app.inject("/api/users/999")).json()).toEqual({ error: "User not found" });
    expect((await app.inject("/api/users/999")).statusCode).toBe(404);
    for (const url of ["/api/users/0", "/api/users/abc", "/api/users/-3", "/api/users/sample?limit=0", "/api/users/sample?limit=101"]) {
      const r = await app.inject(url);
      expect(r.statusCode, url).toBe(400);
      expect(r.json().error).toBeTypeOf("string");
    }
    for (const count of [0, 50001]) {
      const r = await app.inject({ method: "POST", url: "/api/users/generate", payload: { count } });
      expect(r.statusCode).toBe(400);
    }
    expect((await app.inject({ method: "POST", url: "/api/strategy", payload: { strategy: "x" } })).statusCode).toBe(400);
    const bad = await app.inject({ method: "POST", url: "/api/strategy", headers: { "content-type": "application/json" }, payload: "{oops" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBeTypeOf("string");
    // Fill to 5 shards, then add again -> 409.
    await cluster.addShard();
    await cluster.addShard();
    const r = await app.inject({ method: "POST", url: "/api/shards/add", payload: {} });
    expect(r.statusCode).toBe(409);
    // Writes paused -> 423 with the contract's message.
    cluster.writesPaused = true;
    const paused = await app.inject({ method: "POST", url: "/api/users", payload: {} });
    expect(paused.statusCode).toBe(423);
    expect(paused.json()).toEqual({ error: "Writes paused during migration" });
    expect((await app.inject({ method: "POST", url: "/api/users/generate", payload: {} })).statusCode).toBe(423);
  });

  it("POSTs accept no body and an empty JSON body", async () => {
    const { app } = await setup();
    const json = { "content-type": "application/json" };
    expect((await app.inject({ method: "POST", url: "/api/users/generate" })).json()).toEqual({ inserted: 10000 });
    expect((await app.inject({ method: "POST", url: "/api/users/generate", headers: json, payload: "" })).json()).toEqual({ inserted: 10000 });
    for (const url of ["/api/users", "/api/shards/add"]) {
      expect((await app.inject({ method: "POST", url })).statusCode, url).toBe(200);
      expect((await app.inject({ method: "POST", url, headers: json, payload: "" })).statusCode, url).toBe(200);
    }
    expect((await app.inject({ method: "POST", url: "/api/reset", headers: json, payload: "" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/reset" })).statusCode).toBe(200);
    // strategy still needs its body
    expect((await app.inject({ method: "POST", url: "/api/strategy", headers: json, payload: "" })).statusCode).toBe(400);
  });

  it("unexpected errors are a bare 500", async () => {
    const { app, cluster } = await setup();
    cluster.status = async () => {
      throw new Error("secret detail");
    };
    const r = await app.inject("/api/status");
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: "Internal error" });
  });

  it("serves the viz at /", async () => {
    const { app } = await setup();
    expect((await app.inject("/")).statusCode).toBeLessThan(500);
  });
});

describe("22: websocket", () => {
  it("sends status, shards_snapshot, then user_inserted", async () => {
    const { app } = await setup();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as { port: number }).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages: ClusterEvent[] = [];
    ws.on("message", (m) => messages.push(JSON.parse(String(m))));
    await new Promise((r) => ws.once("open", r));
    await expect.poll(() => messages.length).toBe(2);
    expect(messages.map((m) => m.event)).toEqual(["status", "shards_snapshot"]);
    expect(messages[1].shards).toHaveLength(3);
    await fetch(`http://127.0.0.1:${port}/api/users`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await expect.poll(() => messages.some((m) => m.event === "user_inserted")).toBe(true);
    expect(messages.find((m) => m.event === "user_inserted")).toMatchObject({ user_id: 1, shard_id: 2 });
    ws.close();
  });
});
