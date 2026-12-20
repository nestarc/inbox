import assert from "node:assert/strict";
import pg from "pg";
import {
  OutboxEvent,
  OutboxEmitter,
  OutboxPoller,
} from "../../../outbox/dist/index.js";
import { connectionString, message, service } from "./db.mjs";
import { effects, perform } from "./host.mjs";

// Exercise the original delivery itself. The receiver hasn't entered a handler
// when the sending cluster first records SENT.
export async function original({
  producer,
  sender,
  prisma,
  observer,
  options,
}) {
  class SecondOrder extends OutboxEvent {
    static eventType = "order";
    action = "Y";
    order = 2;
    content = "h1";
  }
  const receiver = service(prisma, async (payload, ctx) => {
    assert(!ctx.replay);
    assert.equal(payload.action, "Y");
    await perform(ctx.tx, "D", "second", ctx.scope.id, payload, null);
  });
  const emitter = new OutboxEmitter(options);
  const poller = new OutboxPoller(options, {
    async publish(event) {
      assert.equal(event.payload.action, "Y");
      const r = await receiver.accept(
        message(event.id, "ship", event.payload, event.tenantId),
      );
      assert.equal(r.kind, "accepted");
    },
  });
  try {
    const prior = await effects(observer);
    await producer.$transaction((tx) =>
      emitter.emit(tx, new SecondOrder(), { tenantId: "T" }),
    );
    await poller.poll();
    const { rows } = await sender.query(
      "SELECT id,status FROM outbox_events WHERE payload->>'action'='Y'",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "SENT");
    const remote = new pg.Client({ connectionString });
    await remote.connect();
    await remote.end();
    async function lookup(client) {
      try {
        const state = await client.query(
          "SELECT status FROM nestarc_inbox WHERE scope_kind='tenant' AND scope_id='T' AND source='orders' AND consumer='ship' AND message_id=$1 AND replay_of IS NULL",
          [rows[0].id],
        );
        assert.equal(state.rowCount, 1);
        return state.rows[0].status;
      } catch (e) {
        if (!/closed|ended/i.test(e.message)) throw e;
        return "unknown";
      }
    }
    const states = [await lookup(remote), await lookup(observer)];
    assert.deepEqual(await effects(observer), prior);
    assert.equal(await receiver.runOnce(), 1);
    states.push(await lookup(observer));
    assert.deepEqual(states, ["unknown", "PENDING", "COMPLETED"]);
    const final = await effects(observer);
    for (const name of Object.keys(prior))
      assert.equal(final[name].length, prior[name].length + 1);
    assert.equal(final.applied.at(-1).id, "second");
    return {
      id: "X5",
      sender: rows[0].status,
      original: states,
      applied: [0, 0, 1],
      result: final.applied.at(-1).result,
    };
  } finally {
    await poller.stop();
    await receiver.close();
  }
}
