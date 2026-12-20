import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../test/prisma/generated/index.js";
import { requireTestDatabase } from "../../test/prisma/fixture-guard.ts";
import {
  OutboxEmitter,
  OutboxEvent,
  OutboxPoller,
} from "../../../outbox/dist/index.js";
import {
  withDatabase,
  service,
  order,
  message,
  request,
  connectionString,
} from "./db.mjs";
import { effects, perform } from "./host.mjs";
import { gate, intercept } from "./barrier.mjs";
import { authorize } from "./authorization.mjs";
import { original as checkOriginal } from "./original.mjs";

const source = requireTestDatabase({
  INBOX_TEST_DATABASE: "1",
  DATABASE_URL: process.env.IN01_SENDER_URL,
  INBOX_TEST_DATABASE_URL: process.env.IN01_SENDER_URL,
  INBOX_TEST_DATABASE_NAME: process.env.IN01_SENDER_NAME,
});
assert.notEqual(new URL(source).port, new URL(connectionString).port);
const sender = new pg.Client({ connectionString: source });
const producer = new PrismaClient({
  adapter: new PrismaPg({ connectionString: source }),
});
class Ship extends OutboxEvent {
  static eventType = "order";
  constructor() {
    super();
    Object.assign(this, order);
  }
}
const cluster = async (client) =>
  (
    await client.query(
      "SELECT system_identifier::text AS id FROM pg_control_system()",
    )
  ).rows[0].id;
const records = [];
async function workflow({ prisma, observer }) {
  const [from, to] = await Promise.all([cluster(sender), cluster(observer)]);
  assert(from && to && from !== to);
  console.log("distinct PostgreSQL clusters", from, to);
  await sender.query(
    readFileSync(
      new URL(
        "../../../outbox/src/sql/create-outbox-table.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await observer.query(
    "CREATE TABLE authorized(tenant text, parent uuid, request uuid PRIMARY KEY, issuance int, generation text)",
  );
  const senderState = async () =>
    (
      await sender.query(
        "SELECT status,retry_count AS retries FROM outbox_events",
      )
    ).rows[0];
  const status = async () =>
    (
      await observer.query(
        "SELECT status FROM nestarc_inbox ORDER BY received_at",
      )
    ).rows.map((r) => r.status);
  const pause = gate();
  const app = service(
    intercept(prisma, {
      async after(sql, pid) {
        if (
          sql.includes("INSERT INTO public.nestarc_inbox") &&
          sql.includes("replay_source_version") &&
          records.length === 0
        )
          await pause.hold(pid);
      },
    }),
    async (payload, ctx) => {
      let g = null;
      if (ctx.replay) {
        const [a] = await ctx.tx.$queryRawUnsafe(
          "SELECT * FROM authorized WHERE tenant=$1 AND parent=$2::uuid AND request=$3::uuid",
          ctx.scope.id,
          ctx.replay.originalInboxId,
          ctx.replay.requestId,
        );
        assert(a);
        assert.equal(a.issuance, a.generation ? 2 : 1);
        g = a.generation;
      }
      await perform(
        ctx.tx,
        "D",
        g ?? (ctx.replay ? "C1" : "O"),
        ctx.scope.id,
        payload,
        g,
      );
    },
  );
  const admin = app.admin.forTenant("T");
  const options = {
    prisma: producer,
    polling: { enabled: false, batchSize: 1 },
    delivery: { mode: "publisher" },
    retry: { maxRetries: 2, initialDelay: 0, backoff: "fixed" },
  };
  const emitter = new OutboxEmitter(options);
  const replies = [];
  const poller = new OutboxPoller(options, {
    async publish(record) {
      assert.equal(record.tenantId, "T");
      assert.deepEqual(record.payload, order);
      const reply = await app.accept(
        message(record.id, "ship", record.payload, record.tenantId),
      );
      replies.push(reply);
      if (replies.length === 1) throw Error("injected missing acknowledgement");
    },
  });
  let replay;
  try {
    await producer.$transaction((tx) =>
      emitter.emit(tx, new Ship(), { tenantId: "T" }),
    );
    assert.deepEqual(await senderState(), { status: "PENDING", retries: 0 });
    await poller.poll();
    const retry = await senderState();
    assert.deepEqual(retry, { status: "PENDING", retries: 1 });
    assert.deepEqual(await status(), ["PENDING"]);
    assert.equal(replies[0].kind, "accepted");
    assert.equal(await app.runOnce(), 1);
    const original = await admin.get(replies[0].id);
    assert.equal(original.status, "COMPLETED");
    const register = async (g, issuance, requestId) => {
      await prisma.$executeRawUnsafe(
        "INSERT INTO authorized VALUES ('T',$1::uuid,$2::uuid,$3::int,$4)",
        original.id,
        requestId,
        issuance,
        g,
      );
      return admin.replay(request(original, requestId, g ? "rebuild" : "ship"));
    };
    replay = register(null, 1, randomUUID());
    await pause.wait(replay);
    await poller.poll();
    const sent = await senderState();
    assert.deepEqual(sent, { status: "SENT", retries: 1 });
    assert.deepEqual(replies[1], {
      kind: "duplicate",
      id: original.id,
      status: "COMPLETED",
    });
    assert.deepEqual(await status(), ["COMPLETED"]);
    pause.release();
    assert.equal((await replay).kind, "accepted");
    assert.deepEqual(await status(), ["COMPLETED", "PENDING"]);
    records.push({
      id: "X1",
      clustersDistinct: from !== to,
      retry,
      sent,
      replies: replies.map((r) => r.kind),
      overlap: "uncommitted replay",
      visible: await status(),
    });
    // Use a closed, separate read connection to make the failed query real.
    const remote = new pg.Client({ connectionString });
    await remote.connect();
    await remote.end();
    const query = "SELECT status FROM nestarc_inbox WHERE id=$1";
    const lookup = async (client) => {
      try {
        return (
          (await client.query(query, [(await replay).record.id])).rows[0]
            ?.status ?? "unknown"
        );
      } catch (error) {
        if (!/closed|end/i.test(error.message)) throw error;
        return "unknown";
      }
    };
    assert.equal(await lookup(remote), "unknown");
    assert.equal(await lookup(observer), "PENDING");
    assert.equal(await app.runOnce(), 1);
    assert.equal(await lookup(observer), "COMPLETED");
    const log = await effects(observer);
    assert.deepEqual(
      log.completed.map((r) => [r.host, r.result]),
      [
        ["applied", "result-O"],
        ["recovered", "result-O"],
      ],
    );
    records.push({
      id: "X2",
      sent,
      lookup: ["unknown", "PENDING", "COMPLETED"],
      log,
    });
    const execute = async (g, grant, requestId) => {
      assert.equal(grant, 2);
      const r = await register(g, grant, requestId);
      assert.equal(r.kind, "accepted");
      assert.equal(await app.runOnce(), 1);
      const log = await effects(observer);
      assert.equal(log.applied.at(-1).g, g);
      assert.equal(log.completed.at(-1).host, "applied");
      assert.equal((await admin.get(r.record.id)).status, "COMPLETED");
      return { requestId, result: log.applied.at(-1).result };
    };
    records.push(
      ...(await authorize({
        prisma: producer,
        observer: sender,
        connectionString: source,
        execute,
      })),
    );
    assert.deepEqual(
      records.map((r) => r.id),
      ["X1", "X2", "X3", "X4"],
    );
    const final = await effects(observer);
    assert.deepEqual(
      final.applied.map((r) => r.g),
      [null, "G1", "G2"],
    );
    assert.equal(final.events.length, 3);
    assert.equal(final.receipts.length, 3);
    assert.deepEqual(await status(), Array(4).fill("COMPLETED"));
    assert.deepEqual(await senderState(), sent);
    const additional = await checkOriginal({
      producer,
      sender,
      prisma,
      observer,
      options,
    });
    console.log(additional);
    writeFileSync(
      new URL("./workflow.json", import.meta.url),
      JSON.stringify({ records, final, additional }, null, 2) + "\n",
    );
    console.log(
      records.map((r) => r.id),
      final.applied.map((r) => r.g),
    );
  } finally {
    pause.release();
    await replay?.catch(() => {});
    await poller.stop();
    await app.close();
  }
}
await sender.connect();
try {
  await withDatabase(workflow);
} finally {
  await Promise.all([sender.end(), producer.$disconnect()]);
}
