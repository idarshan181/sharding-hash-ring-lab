import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { ClusterError } from "./cluster.ts";
import type { ShardCluster } from "./cluster.ts";
import type { ClusterEvent, EventBus } from "./events.ts";
import { ringNodes } from "./router.ts";
import type { Strategy } from "./router.ts";

type AppDeps = { cluster: ShardCluster; bus: EventBus; vizDir: string };

export function buildApp({ cluster, bus, vizDir }: AppDeps) {
  const app = Fastify({ logger: false });

  // An empty JSON body means {}; malformed JSON stays a 400. A missing body is mapped to {} below.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    if (body === "") return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch (e) {
      done(Object.assign(e as Error, { statusCode: 400 }), undefined);
    }
  });
  app.addHook("preValidation", async (req) => {
    if (req.body === undefined) req.body = {};
  });

  // Every error body is {"error": string}; unexpected errors never leak detail.
  app.setErrorHandler((err: Error & { validation?: unknown; statusCode?: number }, _req, reply) => {
    if (err instanceof ClusterError) return reply.code(err.status).send({ error: err.message });
    if (err.validation) return reply.code(400).send({ error: err.message });
    // Malformed JSON, unsupported media type and similar: the client's mistake, not ours.
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    console.error(err.message, err.stack);
    return reply.code(500).send({ error: "Internal error" });
  });

  app.get("/api/status", () => cluster.status());
  app.get("/api/shards", () => cluster.shards());
  app.get("/api/ring", () => ({ shard_count: cluster.rule.n, vnodes: ringNodes(cluster.rule.n) }));

  app.post("/api/users", async () => cluster.insert());

  app.post<{ Body: { count?: number } }>(
    "/api/users/generate",
    { schema: { body: { type: "object", properties: { count: { type: "integer", minimum: 1, maximum: 50000 } } } } },
    async (req) => cluster.generate(req.body?.count ?? 10000),
  );

  // Registered before /api/users/:id; find-my-way prefers static segments anyway.
  app.get<{ Querystring: { limit?: number } }>(
    "/api/users/sample",
    { schema: { querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 10 } } } } },
    async (req) => ({ users: await cluster.sample(req.query.limit ?? 10) }),
  );

  app.get("/api/users/count", () => cluster.count());

  app.get<{ Params: { id: number } }>(
    "/api/users/:id",
    { schema: { params: { type: "object", properties: { id: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } } } } },
    async (req, reply) => {
      const user = await cluster.get(req.params.id);
      return user ?? reply.code(404).send({ error: "User not found" });
    },
  );

  app.post<{ Body: { strategy: Strategy } }>(
    "/api/strategy",
    { schema: { body: { type: "object", required: ["strategy"], properties: { strategy: { enum: ["modulo", "ring"] } } } } },
    async (req) => cluster.setStrategy(req.body.strategy),
  );

  app.post("/api/shards/add", async () => cluster.addShard());
  app.post("/api/reset", async () => cluster.reset());

  app.register(fastifyWebsocket);
  app.register(async (scope) => {
    scope.get("/ws", { websocket: true }, (socket) => {
      const send = (e: ClusterEvent) => socket.send(JSON.stringify(e));
      // Events that arrive while the first two messages are still being built wait in line behind them.
      const queued: ClusterEvent[] = [];
      let ready = false;
      const unsubscribe = bus.subscribe((e) => (ready ? send(e) : queued.push(e)));
      socket.on("close", unsubscribe);
      (async () => {
        send({ event: "status", ...(await cluster.status()) });
        send({ event: "shards_snapshot", shards: await cluster.shards() });
        ready = true;
        queued.forEach(send);
      })().catch((e) => {
        console.error(e.message, e.stack);
        socket.close();
      });
    });
  });

  app.register(fastifyStatic, { root: vizDir });
  return app;
}
