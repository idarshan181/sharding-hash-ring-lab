import { resolve } from "node:path";
import pg from "pg";
import { buildApp } from "./app.ts";
import { ShardCluster } from "./cluster.ts";
import { EventBus } from "./events.ts";
import { PgShardDb, PgStateStore, createSchema } from "./pgStore.ts";

const urls = (process.env.SHARD_URLS ?? "").split(",").filter(Boolean);
if (urls.length !== 5) throw new Error("SHARD_URLS must list five Postgres URLs, shard 1 first");
const port = Number(process.env.PORT ?? 8001);
const vizDir = resolve(process.env.VIZ_DIR ?? "../viz");

// One pool per shard: the same code path as five separate servers.
const pools = urls.map((connectionString) => new pg.Pool({ connectionString }));
// An idle client can error (server restart); without a listener that would crash the process.
// Log the shard and message only: the error text can echo the connection string.
pools.forEach((pool, i) => pool.on("error", (err) => console.error(`shard ${i + 1} pool error: ${err.message}`)));
for (const pool of pools) await createSchema(pool);
const state = new PgStateStore(pools[0]);
await state.createSchema();

const bus = new EventBus();
const cluster = new ShardCluster({
  shards: pools.map((p) => new PgShardDb(p)),
  state,
  events: bus,
  clock: { now: () => Date.now() },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  paceMs: Number(process.env.PACE_MS ?? 25),
  random: Math.random,
});
await cluster.init(); // finishes an interrupted migration before we accept requests

const app = buildApp({ cluster, bus, vizDir });
await app.listen({ host: "0.0.0.0", port });
console.log(`listening on :${port}, viz from ${vizDir}`);

async function shutdown() {
  try {
    await app.close();
    await Promise.all(pools.map((p) => p.end()));
  } finally {
    process.exit(0);
  }
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
