import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { withDatabase, client, message, service, request } from "./db.mjs";
import { gate, blocked, intercept } from "./barrier.mjs";
import { perform, effects } from "./host.mjs";
import { restore } from "./restore.mjs";

const outcomes = [];
await withDatabase(async (db) => {
  const { prisma, observer, reset } = db;
  for (const id of ["F1", "F2", "F3"]) {
    await reset();
    const other = client();
    const pause = gate(),
      names = new Map(),
      authorized = new Map();
    let armed = false,
      first,
      second;
    const handle = async (payload, ctx) => {
      const { tx, inboxId, scope, replay } = ctx;
      if (replay) {
        const proof = authorized.get(replay.requestId);
        assert.deepEqual(proof, {
          parent: replay.originalInboxId,
          tenant: scope.id,
          actor: replay.actor,
          g: null,
        });
      }
      const name = names.get(inboxId);
      await perform(tx, "D", name, scope.id, payload, null);
      // Recovered readers normally take compatible SHARE locks. Hold the
      // winner for maintenance in F2 to force a conflicting reader.
      if (id === "F2" && name === "C2")
        await tx.$queryRawUnsafe("SELECT * FROM in01_receipts FOR UPDATE");
    };
    const primary = service(
      intercept(prisma, {
        async before(sql, pid) {
          if (armed && sql.includes("SET status='COMPLETED'"))
            await pause.hold(pid);
        },
      }),
      handle,
      {
        worker: {
          consumers: ["ship", "rebuild"],
          concurrency: 1,
          lockTimeoutMs: 8000,
        },
      },
    );
    const peer = service(other, handle, {
      worker: {
        consumers: ["projection"],
        concurrency: 1,
        lockTimeoutMs: 8000,
      },
    });
    const admin = primary.admin.forTenant("T");
    const add = async (r, name) => {
      assert.equal(r.kind, "accepted");
      const uuid = r.id ?? r.record.id;
      names.set(uuid, name);
      return uuid;
    };
    const child = async (parent, name, consumer) => {
      const q = request(await admin.get(parent), undefined, consumer);
      authorized.set(q.requestId, {
        parent,
        tenant: "T",
        actor: q.actor,
        g: null,
      });
      return add(await admin.replay(q), name);
    };
    const read = async () =>
      (await observer.query("SELECT * FROM nestarc_inbox")).rows
        .map((r) => ({
          id: names.get(r.id),
          parent: names.get(r.replay_of) ?? null,
          status: r.status,
          consumer: r.consumer,
          purged: r.payload_purged,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    try {
      const o = await add(await primary.accept(message()), "O");
      if (id !== "F3") {
        assert.equal(await primary.runOnce(), 1);
        const c1 = await child(o, "C1", "rebuild");
        assert.equal(await primary.runOnce(), 1);
        const c2 = await child(c1, "C2", "ship");
        if (id === "F1") {
          assert.equal(await primary.runOnce(), 1);
          await add(await primary.accept(message("M2", "projection")), "M2");
          assert.equal(await peer.runOnce(), 1);
          for (const key of [o, c1]) {
            await assert.rejects(
              observer.query("DELETE FROM nestarc_inbox WHERE id=$1", [key]),
              { code: "23503", constraint: "nestarc_inbox_replay_original_fk" },
            );
          }
          assert.equal(
            await admin.purgeCompletedPayload({
              before: new Date("2100-01-01"),
            }),
            4,
          );
          const before = await read();
          assert(before.every((r) => r.purged && r.status === "COMPLETED"));
          assert.deepEqual(
            before.map((r) => r.parent),
            ["O", "C1", null, null],
          );
          assert.equal(
            (
              await observer.query("DELETE FROM nestarc_inbox WHERE id=$1", [
                c2,
              ])
            ).rowCount,
            1,
          );
          assert.deepEqual(await primary.accept(message()), {
            kind: "duplicate",
            id: o,
            status: "COMPLETED",
          });
          const log = await effects(observer);
          assert.equal(log.applied.length, 1);
          assert.equal(log.events.length, 1);
          assert.equal(log.completed.length, 4);
          outcomes.push({
            id,
            before,
            after: await read(),
            refused: ["O", "C1"],
            deleted: "C2",
            log,
          });
          continue;
        }
      }
      await add(await primary.accept(message("M2", "projection")), "M2");
      armed = true;
      first = primary.runOnce();
      const owner = await pause.wait(first);
      second = peer.runOnce();
      await blocked(observer, owner);
      const before = await read();
      assert.equal(before.filter((r) => r.status === "PROCESSING").length, 2);
      const pending = await effects(observer);
      assert.equal(pending.applied.length, id === "F2" ? 1 : 0);
      assert.equal(pending.completed.length, id === "F2" ? 2 : 0);
      pause.release();
      assert.deepEqual(await Promise.all([first, second]), [1, 1]);
      const after = await read();
      assert(after.every((r) => r.status === "COMPLETED"));
      const log = await effects(observer);
      assert.equal(log.completed.length, id === "F2" ? 4 : 2);
      assert.equal(log.applied.length, 1);
      assert.equal(log.events.length, 1);
      assert.equal(log.receipts.length, 1);
      assert(
        log.completed.every(
          (r) =>
            r.result === "result-O" &&
            r.host === (r.id === "O" ? "applied" : "recovered"),
        ),
      );
      outcomes.push({ id, before, barrier: "pg_blocking_pids", after, log });
    } finally {
      pause.release();
      await Promise.allSettled([first, second]);
      await Promise.all([primary.close(), peer.close()]);
      await other.$disconnect();
    }
  }
  outcomes.push(...(await restore(db)));
});
assert.deepEqual(
  outcomes.map((r) => r.id),
  ["F1", "F2", "F3", "R1", "R2", "R3", "R4", "R5"],
);
writeFileSync(
  new URL("./lineage.json", import.meta.url),
  JSON.stringify(outcomes, null, 2) + "\n",
);
console.log(outcomes.map((r) => r.id));
