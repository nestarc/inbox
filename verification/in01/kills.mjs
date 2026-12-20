import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { message, service } from "./db.mjs";
import { effects, perform } from "./host.mjs";

async function terminate(observer, receipt, boundary, checkClaim) {
  const child = fork(new URL("./kill-worker.mjs", import.meta.url), [boundary]);
  const exit = once(child, "exit");
  let pid;
  try {
    const [ready] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(15000) }),
      exit.then(([code, signal]) => {
        throw Error(
          `Worker exited before ${boundary} UPDATE: ${code ?? signal}`,
        );
      }),
    ]);
    assert.equal(ready.written, receipt.id);
    assert.equal(ready.boundary, boundary);
    pid = ready.pid;
    await checkClaim();
    const visible = await observer.query(
      "SELECT id FROM nestarc_inbox WHERE id=$1 FOR UPDATE SKIP LOCKED",
      [receipt.id],
    );
    assert.equal(visible.rowCount, boundary === "before" ? 1 : 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    const [, signal] = await exit;
    assert.equal(signal, "SIGKILL");
  }
  // Process exit may precede the backend closing its transaction.
  const deadline = Date.now() + 5000;
  while (
    (
      await observer.query("SELECT pid FROM pg_stat_activity WHERE pid=$1", [
        pid,
      ])
    ).rowCount
  ) {
    assert(Date.now() < deadline, "PostgreSQL backend survived worker exit");
    await delay(10);
  }
  await checkClaim();
}

export async function kills({ prisma, observer, reset }) {
  const results = [];
  for (const [id, boundary] of [
    ["W4", "before"],
    ["W5", "after"],
  ]) {
    await reset();
    const replacement = service(prisma, async (payload, ctx) => {
      const out = await perform(
        ctx.tx,
        "D",
        "new",
        ctx.scope.id,
        payload,
        null,
      );
      assert.equal(out.host, "applied");
    });
    try {
      const receipt = await replacement.accept(message());
      assert.equal(receipt.kind, "accepted");
      const read = async () =>
        (
          await observer.query(
            `SELECT status, row_version::int AS version, claim_token::int AS token,
                  attempt_count AS attempts, cycle_attempt_count AS cycle,
                  requeue_count AS requeues, lease_expires_at IS NOT NULL AS leased
           FROM nestarc_inbox WHERE id=$1`,
            [receipt.id],
          )
        ).rows[0];
      await terminate(observer, receipt, boundary, async () => {
        assert.deepEqual(await read(), {
          status: "PROCESSING",
          version: 2,
          token: 1,
          attempts: 1,
          cycle: 1,
          requeues: 0,
          leased: true,
        });
        assert.deepEqual(await effects(observer), {
          applied: [],
          completed: [],
          receipts: [],
          events: [],
        });
      });
      assert.equal(await replacement.runOnce(), 0);
      const expired = await observer.query(
        `UPDATE nestarc_inbox SET lease_expires_at=clock_timestamp()-interval '1 second'
         WHERE id=$1 AND status='PROCESSING' AND claim_token=1`,
        [receipt.id],
      );
      assert.equal(expired.rowCount, 1);
      assert.equal(await replacement.runOnce(), 1);
      const final = await read();
      assert.deepEqual(final, {
        status: "COMPLETED",
        version: 4,
        token: 2,
        attempts: 2,
        cycle: 2,
        requeues: 0,
        leased: false,
      });
      const logs = await effects(observer);
      for (const entries of Object.values(logs)) {
        assert.equal(entries.length, 1);
        assert.equal(entries[0].result, "result-new");
      }
      results.push({
        id,
        boundary,
        signal: "SIGKILL",
        partial: 0,
        ...final,
        applied: logs.applied.length,
        events: logs.events.length,
      });
    } finally {
      await replacement.close();
    }
  }
  return results;
}
