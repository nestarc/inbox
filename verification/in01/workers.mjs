import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { InboxLeaseLostError } from "@nestarc/inbox";
import { service, withDatabase, message, client } from "./db.mjs";
import { gate, intercept } from "./barrier.mjs";
import { perform, effects } from "./host.mjs";
import { kills } from "./kills.mjs";
import { reconcile } from "./reconcile.mjs";

const options = { timeoutMs: 10000, maxWaitMs: 5000, lockTimeoutMs: 1000 };
const results = [];
await withDatabase(async (db) => {
  const { prisma, observer, reset } = db;
  const peer = client();
  const next = service(peer, async () => {
    throw Error("manual claim only");
  });
  const claim = (store, lease = 30000, max = 3) =>
    store.claim(["ship"], 1, "worker", lease, max);
  const read = async () =>
    (
      await observer.query(
        "SELECT status,claim_token::int AS token,row_version::int AS v,attempt_count AS attempts,cycle_attempt_count AS cycle,requeue_count AS queues,lease_expires_at<=clock_timestamp() AS expired FROM nestarc_inbox",
      )
    ).rows[0];
  const empty = async () =>
    assert.deepEqual(await effects(observer), {
      applied: [],
      completed: [],
      events: [],
      receipts: [],
    });
  try {
    for (const id of ["W1", "W2", "W3"]) {
      await reset();
      const locked = id === "W3",
        requeue = id === "W2";
      const pause = gate();
      const first = service(
        intercept(prisma, {
          async after(sql, pid, count) {
            if (locked && sql.includes("SET status='COMPLETED'")) {
              assert.equal(count, 1);
              await pause.hold(pid);
            }
          },
        }),
        async () => {
          throw Error("manual claim only");
        },
      );
      let running;
      try {
        const receipt = await first.accept(message());
        const old = first.storage,
          fresh = next.storage;
        const [one] = await claim(old, locked ? 1200 : 30000, requeue ? 1 : 3);
        const heartbeat = () => old.heartbeat(one.id, one.claimToken, 30000);
        const report = () =>
          old.fail(
            one.id,
            one.claimToken,
            { code: "STALE", message: "stale" },
            true,
            0,
            3,
          );
        assert.equal(one.claimToken, "1");
        if (!locked) assert.equal(await heartbeat(), true);
        running = old.run(
          one,
          async (tx) => {
            await perform(tx, "D", "first", "T", one.payload, null);
            if (!locked) await pause.hold();
          },
          options,
        );
        await pause.wait(running);
        await empty();
        const states = [await read()];
        assert.equal(states[0].status, "PROCESSING");
        if (locked) {
          const until = Date.now() + 5000;
          while (!(await read()).expired) {
            assert(Date.now() < until);
            await delay(20);
          }
          assert.deepEqual(await claim(fresh), []);
          states.push(await read());
          assert.equal(states.at(-1).expired, true);
          await empty();
          pause.release();
          await running;
        } else {
          await observer.query(
            "UPDATE nestarc_inbox SET lease_expires_at=clock_timestamp()-interval '1 second'",
          );
          assert.equal(await heartbeat(), false);
          assert.equal(await report(), false);
          if (requeue) {
            assert.deepEqual(await claim(fresh, 30000, 1), []);
            const dead = await read();
            assert.equal(dead.status, "DEAD");
            assert.equal(dead.v, 3);
            const again = await next.admin.forTenant("T").requeue({
              id: receipt.id,
              actor: "ops",
              reason: "retry",
              expectedVersion: "3",
            });
            assert.equal(again.rowVersion, "4");
            states.push(dead, await read());
            assert.equal(states.at(-1).cycle, 0);
          }
          const [two] = await claim(fresh);
          assert.equal(two.claimToken, "2");
          states.push(await read());
          assert.equal(await heartbeat(), false);
          assert.equal(await report(), false);
          const lost = assert.rejects(running, InboxLeaseLostError);
          pause.release();
          await lost;
          await empty();
          await fresh.run(
            two,
            (tx) => perform(tx, "D", "next", "T", two.payload, null),
            options,
          );
        }
        const final = await read();
        states.push(final);
        assert.deepEqual(final, {
          status: "COMPLETED",
          token: locked ? 1 : 2,
          v: locked ? 3 : requeue ? 6 : 4,
          attempts: locked ? 1 : 2,
          cycle: locked || requeue ? 1 : 2,
          queues: requeue ? 1 : 0,
          expired: null,
        });
        const ledger = await effects(observer);
        for (const records of Object.values(ledger))
          assert.equal(records.length, 1);
        assert.equal(ledger.applied[0].id, locked ? "first" : "next");
        results.push({ id, states, ledger });
      } finally {
        pause.release();
        await running?.catch(() => {});
        await first.close();
      }
    }
  } finally {
    await next.close();
    await peer.$disconnect();
  }
  results.push(...(await kills(db)), ...(await reconcile(db)));
});
assert.deepEqual(
  results.map((r) => r.id),
  Array.from({ length: 8 }, (_, i) => "W" + (i + 1)),
);
writeFileSync(
  new URL("./workers.json", import.meta.url),
  JSON.stringify(results, null, 2) + "\n",
);
console.log(results.map((r) => r.id));
