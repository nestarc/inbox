import assert from "node:assert/strict";
import { intercept } from "./barrier.mjs";
import { message, service } from "./db.mjs";
import { effects, perform } from "./host.mjs";

async function snapshot(observer, inboxId) {
  const { rows } = await observer.query(
    `SELECT status, row_version::int AS version, claim_token::int AS token,
            attempt_count AS attempts, cycle_attempt_count AS cycle,
            requeue_count AS requeues, last_error_code AS error
       FROM nestarc_inbox WHERE id=$1`,
    [inboxId],
  );
  assert.equal(rows.length, 1);
  const log = await effects(observer);
  const count = log.applied.length;
  for (const values of Object.values(log)) {
    assert.equal(values.length, count);
    for (const value of values) assert.equal(value.result, "result-O");
  }
  return { ...rows[0], count };
}

export async function reconcile({ prisma, observer, reset }) {
  const outcomes = [];
  for (const id of ["W6", "W7", "W8"]) {
    await reset();
    const rollback = id === "W8";
    let inboxId, pending, boundary;
    const notices = [],
      reads = [],
      attempts = [];
    const intercepted = intercept(prisma, {
      after(sql, pid, affected) {
        if (/SET status='COMPLETED'/.test(sql) && affected === 1) pending = pid;
      },
      async beforeCommit(pid) {
        if (pid !== pending || boundary) return;
        boundary = await snapshot(observer, inboxId);
        if (rollback) throw Error("Injected rollback before COMMIT");
      },
      committed(pid) {
        if (pid === pending && !rollback) {
          pending = null;
          throw Error("Injected loss after COMMIT");
        }
      },
    });
    // Only the worker's top-level storage.get is faulted. Transactional reads
    // and the independent observer connection always reach PostgreSQL.
    const worker = new Proxy(intercepted, {
      get(target, prop) {
        if (prop !== "$queryRawUnsafe") return target[prop];
        return async (sql, ...args) => {
          if (/SELECT \* FROM public\.nestarc_inbox\s+WHERE id=/.test(sql)) {
            reads.push(args[0]);
            if (id !== "W6") throw Error("Injected reconciliation outage");
          }
          return target[prop](sql, ...args);
        };
      },
    });
    const handle = async (payload, ctx) => {
      attempts.push(ctx.attempt);
      await perform(ctx.tx, "D", "O", ctx.scope.id, payload, null);
    };
    const options = {
      observer: (event) => notices.push(event.code ?? event.type),
    };
    const first = service(worker, handle, options);
    const next = service(prisma, handle, options);
    try {
      ({ id: inboxId } = await first.accept(message()));
      assert.equal(await first.runOnce(), 1);
      assert.deepEqual(reads, [inboxId]);
      const notice = id === "W6" ? "completed" : "RECONCILIATION_FAILED";
      assert.deepEqual(notices, ["accepted", notice]);
      const processing = {
        status: "PROCESSING",
        version: 2,
        token: 1,
        attempts: 1,
        cycle: 1,
        requeues: 0,
        error: null,
        count: 0,
      };
      const completed = {
        ...processing,
        status: "COMPLETED",
        version: 3,
        count: 1,
      };
      assert.deepEqual(boundary, processing);
      const after = await snapshot(observer, inboxId);
      assert.deepEqual(after, rollback ? processing : completed);
      assert.equal(await next.runOnce(), 0);
      if (rollback) {
        const expired = await observer.query(
          `UPDATE nestarc_inbox SET lease_expires_at=clock_timestamp()-interval '1 second'
             WHERE id=$1 AND status='PROCESSING'`,
          [inboxId],
        );
        assert.equal(expired.rowCount, 1);
        assert.equal(await next.runOnce(), 1);
        assert.equal(await next.runOnce(), 0);
      }
      const final = await snapshot(observer, inboxId);
      assert.deepEqual(
        final,
        rollback
          ? { ...completed, token: 2, version: 4, attempts: 2, cycle: 2 }
          : completed,
      );
      assert.deepEqual(attempts, rollback ? [1, 2] : [1]);
      assert.deepEqual(
        notices,
        rollback ? ["accepted", notice, "completed"] : ["accepted", notice],
      );
      outcomes.push({ id, notice, boundary, after, final });
    } finally {
      await Promise.all([first.close(), next.close()]);
    }
  }
  return outcomes;
}
