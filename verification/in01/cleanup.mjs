import assert from "node:assert/strict";
import {
  InboxReplayConflictError,
  InboxStateConflictError,
} from "@nestarc/inbox";
import { message, request, service } from "./db.mjs";
import { effects, perform } from "./host.mjs";

export async function cleanup({ prisma, observer, reset }) {
  const results = [];
  const read = async () =>
    (
      await observer.query(`SELECT *,row_version::text AS "rowVersion"
                           FROM nestarc_inbox ORDER BY id`)
    ).rows;
  for (const id of ["P1", "P2", "S1"]) {
    await reset();
    const app = service(prisma, async (payload, ctx) => {
      const out = await perform(ctx.tx, "D", "O", ctx.scope.id, payload, null);
      assert.equal(out.host, "applied");
    });
    try {
      await app.initialize();
      const admin = app.admin.forTenant("T");
      const receipt = await app.accept(message());
      assert.equal(receipt.kind, "accepted");
      assert.equal(await app.runOnce(), 1);
      const [original] = await read();
      assert.equal(original.id, receipt.id);
      assert.equal(original.status, "COMPLETED");
      assert.equal(original.rowVersion, "3");
      const initial = await effects(observer);
      assert.equal(initial.applied.length, 1);
      assert.equal(initial.events.length, 1);
      const r1 = request(original);
      const synthetic = `replay:${original.id}:${r1.requestId}`;
      const replies = [];
      if (id === "S1") {
        const external = await app.accept(
          message(synthetic, r1.targetConsumer),
        );
        assert.equal(external.kind, "accepted");
        const before = await read();
        assert.equal(before.length, 2);
        const occupied = before.find((r) => r.id === external.id);
        assert.equal(occupied.message_id, synthetic);
        assert.equal(occupied.replay_of, null);
        assert.equal(occupied.replay_request_id, null);
        await assert.rejects(admin.replay(r1), InboxReplayConflictError);
        assert.deepEqual(await read(), before);
        replies.push(external.kind, "InboxReplayConflictError");
      } else {
        let child;
        if (id === "P2") {
          const first = await admin.replay(r1);
          assert.equal(first.kind, "accepted");
          replies.push(first.kind);
          child = (await read()).find((r) => r.id === first.record.id);
          assert.equal(child.status, "PENDING");
          assert.equal(child.replay_of, original.id);
          assert.equal(child.replay_request_id, r1.requestId);
          assert.deepEqual(child.payload, original.payload);
        }
        const count = await admin.purgeCompletedPayload({
          before: new Date("2100-01-01"),
        });
        assert.equal(count, 1);
        replies.push({ purged: count });
        const after = await read();
        assert.equal(after.length, child ? 2 : 1);
        const purged = after.find((r) => r.id === original.id);
        assert.equal(purged.rowVersion, "4");
        assert.equal(purged.payload_purged, true);
        assert.equal(purged.payload, null);
        assert.equal(purged.fingerprint, original.fingerprint);
        if (child) {
          assert.deepEqual(
            after.find((r) => r.id === child.id),
            child,
          );
          const retry = await admin.replay(r1);
          assert.equal(retry.kind, "duplicate");
          assert.equal(retry.record.id, child.id);
          assert.deepEqual(retry.record.payload, original.payload);
          replies.push(retry.kind);
        }
        // A stale version would also fail. Use the observed post-purge version.
        await assert.rejects(
          admin.replay(request(purged)),
          InboxStateConflictError,
        );
        assert.deepEqual(await read(), after);
        replies.push("InboxStateConflictError");
      }
      assert.deepEqual(await effects(observer), initial);
      const rows = await read();
      const children = rows.filter((r) => r.replay_of !== null).length;
      assert.equal(children, id === "P2" ? 1 : 0);
      results.push({ id, replies, children, receipts: rows.length });
    } finally {
      await app.close();
    }
  }
  return results;
}
