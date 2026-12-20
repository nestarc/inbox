import assert from "node:assert/strict";
import { InboxPermanentError } from "@nestarc/inbox";
import { message, order, service } from "./db.mjs";
import { effects, perform } from "./host.mjs";

// Only R5 has a recovery gate. Its independent application history is outside
// the restored tables. The experiment is serial while the host is recovering.
async function missingProtection(tx) {
  const [row] = await tx.$queryRawUnsafe(`
    SELECT count(*)::int AS missing FROM in01_applied a
      WHERE NOT EXISTS (SELECT FROM in01_receipts r
        WHERE r.lock=a.key AND r.h=a.h AND r.result=a.result)`);
  return row.missing;
}

export async function restore({ prisma, observer, reset }) {
  const runs = [];
  for (const id of ["R1", "R2", "R3", "R4", "R5"]) {
    await reset();
    const replies = [],
      gaps = [];
    let original;
    const app = service(prisma, async (payload, ctx) => {
      const name = ctx.inboxId === original.id ? "O" : "N";
      const gap = id === "R5" ? await missingProtection(ctx.tx) : 0;
      if (id === "R5") gaps.push(gap);
      const response = gap
        ? { host: "manual", result: null }
        : await perform(ctx.tx, "D", name, ctx.scope.id, payload, null);
      replies.push(response);
      if (response.result === null) throw new InboxPermanentError();
    });
    const state = async (receipt) =>
      (
        await observer.query(
          `SELECT status, row_version::int AS version, claim_token::int AS token,
        attempt_count AS attempts, cycle_attempt_count AS cycle,
        requeue_count AS requeues, last_error_code AS error
        FROM nestarc_inbox WHERE id=$1`,
          [receipt.id],
        )
      ).rows[0];
    const completed = {
      status: "COMPLETED",
      version: 3,
      token: 1,
      attempts: 1,
      cycle: 1,
      requeues: 0,
      error: null,
    };
    try {
      original = await app.accept(message());
      assert.equal(original.kind, "accepted");
      if (id === "R5") {
        await observer.query(`CREATE TEMP TABLE prior_protection AS
          SELECT lock,h,result FROM in01_receipts`);
      }
      assert.equal(await app.runOnce(), 1);
      assert.deepEqual(await state(original), completed);
      assert.deepEqual(replies, [{ host: "applied", result: "result-O" }]);
      const first = await effects(observer);
      for (const list of Object.values(first)) {
        assert.equal(list.length, 1);
        assert.equal(list[0].result, "result-O");
      }
      const deleted = id === "R1" || id === "R2";
      if (deleted) {
        const removed = await observer.query(
          "DELETE FROM nestarc_inbox WHERE id=$1",
          [original.id],
        );
        assert.equal(removed.rowCount, 1);
        assert.equal(await state(original), undefined);
      }
      if (id === "R2") {
        assert.equal(
          (await observer.query("DELETE FROM in01_receipts")).rowCount,
          1,
        );
      } else if (id === "R4") {
        assert.equal(
          (await observer.query("UPDATE in01_receipts SET result=NULL"))
            .rowCount,
          1,
        );
      } else if (id === "R5") {
        await observer.query(`
          BEGIN;
          TRUNCATE in01_receipts;
          INSERT INTO in01_receipts(lock,h,result) SELECT * FROM prior_protection;
          COMMIT;`);
      }
      const damaged = await effects(observer);
      assert.deepEqual(damaged, {
        ...first,
        receipts:
          id === "R2" || id === "R5"
            ? []
            : id === "R4"
              ? [{ ...first.receipts[0], result: null }]
              : first.receipts,
      });
      const next = await app.accept(
        message(
          deleted ? "M1" : "M2",
          "ship",
          id === "R3" ? { ...order, content: "h2" } : order,
        ),
      );
      assert.equal(next.kind, "accepted");
      assert.notEqual(next.id, original.id);
      assert.equal(await app.runOnce(), 1);
      const host = {
        R1: "recovered",
        R2: "applied",
        R3: "conflict",
        R4: "manual",
        R5: "manual",
      }[id];
      const stopped = host === "manual" || host === "conflict";
      const result = id === "R2" ? "result-N" : "result-O";
      assert.deepEqual(replies[1], { host, result: stopped ? null : result });
      const after = await state(next);
      assert.deepEqual(
        after,
        stopped
          ? { ...completed, status: "DEAD", error: "PERMANENT_ERROR" }
          : completed,
      );
      if (stopped) assert.deepEqual(await effects(observer), damaged);
      if (host === "manual") {
        const repair =
          id === "R4"
            ? `UPDATE in01_receipts r SET result=a.result FROM in01_applied a
             WHERE r.lock=a.key AND r.h=a.h AND r.result IS NULL`
            : `INSERT INTO in01_receipts(lock,h,result) SELECT key,h,result FROM in01_applied`;
        assert.equal((await observer.query(repair)).rowCount, 1);
        assert.deepEqual(await effects(observer), first);
        const queued = await app.admin.forTenant("T").requeue({
          id: next.id,
          expectedVersion: String(after.version),
          actor: "ops",
          reason: "restored protection",
        });
        assert.equal(queued.rowVersion, "4");
        assert.equal(await app.runOnce(), 1);
        assert.deepEqual(replies[2], { host: "recovered", result });
        if (id === "R5") assert.deepEqual(gaps, [0, 1, 0]);
      }
      const final = await state(next);
      assert.deepEqual(
        final,
        host === "manual"
          ? { ...completed, version: 6, token: 2, attempts: 2, requeues: 1 }
          : after,
      );
      const log = await effects(observer);
      const expected = structuredClone(first);
      if (id === "R2") {
        expected.applied.push({ ...first.applied[0], id: "N", result });
        expected.events.push({ id: "N", result });
        expected.receipts[0].result = result;
      }
      if (host !== "conflict")
        expected.completed.push({
          id: "N",
          host: id === "R2" ? "applied" : "recovered",
          result,
        });
      assert.deepEqual(log, expected);
      assert.equal(await app.runOnce(), 0);
      runs.push({
        id,
        deleted,
        gaps,
        replies,
        after,
        final,
        applied: log.applied.length,
        events: log.events.length,
        completed: log.completed.length,
      });
    } finally {
      await app.close();
      if (id === "R5")
        await observer.query("DROP TABLE IF EXISTS pg_temp.prior_protection");
    }
  }
  return runs;
}
