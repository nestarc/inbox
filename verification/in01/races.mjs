import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { withDatabase, service, message, client, request } from "./db.mjs";
import { blocked, intercept, gate } from "./barrier.mjs";
import { cleanup } from "./cleanup.mjs";

const outcomes = [];
const observe = (task) =>
  task.then(
    (r) => r.kind,
    (e) => {
      if (
        !["InboxReplayConflictError", "InboxBackpressureError"].includes(e.name)
      )
        throw e;
      return e.name;
    },
  );
await withDatabase(async (db) => {
  const { prisma, observer, reset } = db;
  const other = client();
  const stats = async () =>
    (
      await observer.query(
        "SELECT count(*)::int AS total,count(replay_of)::int AS children,count(distinct replay_request_id)::int AS requests FROM nestarc_inbox",
      )
    ).rows[0];
  try {
    for (const [id, second] of Object.entries({
      Q1: "duplicate",
      Q2: "InboxReplayConflictError",
      Q3: "accepted",
      Q4: "InboxReplayConflictError",
      P3: "skip",
      L1: "accepted",
      L2: "duplicate",
    })) {
      await reset();
      const pause = gate(),
        both = gate();
      let armed = false;
      const after = async (sql, pid, result) => {
        if (
          armed &&
          /INSERT INTO public.nestarc_inbox/.test(sql) &&
          result.length === 1 &&
          id !== "L1"
        )
          await pause.hold(pid);
      };
      const options = id.startsWith("L") ? { maxPendingMessages: 1 } : {};
      const make = (p, g) =>
        service(
          intercept(p, {
            after,
            beforeCommit: async (pid) => {
              if (armed && id === "L1") await g.hold(pid);
            },
          }),
          async () => {},
          options,
        );
      const a = make(prisma, pause),
        b = make(other, both);
      const admin = a.admin.forTenant("T"),
        peer = b.admin.forTenant("T");
      let first, secondCall;
      try {
        await Promise.all([a.initialize(), b.initialize()]);
        const original = async (name) => {
          const r = await a.accept(message(name));
          assert.equal(await a.runOnce(), 1);
          return admin.get(r.id);
        };
        const accept = id.startsWith("L");
        const q = accept ? null : request(await original("M1"));
        const follow =
          id === "Q4"
            ? request(await original("M2"), q.requestId)
            : id === "Q3"
              ? request(await admin.get(q.id))
              : id === "Q2"
                ? { ...q, reason: "changed" }
                : q;
        const before = await stats();
        armed = true;
        first = observe(accept ? a.accept(message()) : admin.replay(q));
        const owner = await pause.wait(first);
        assert.deepEqual(await stats(), before);
        let barrier;
        if (id === "P3") {
          const purge = () =>
            peer.purgeCompletedPayload({ before: new Date("2100-01-01") });
          assert.equal(await purge(), 0);
          pause.release();
          assert.equal(await first, "accepted");
          assert.equal(await purge(), 1);
          assert.equal((await peer.get(q.id)).payloadPurged, true);
          barrier = "SKIP LOCKED";
        } else {
          secondCall = observe(
            accept
              ? b.accept(message(id === "L1" ? "M2" : "M1"))
              : peer.replay(follow),
          );
          if (id === "L1") {
            assert.notEqual(owner, await both.wait(secondCall));
            barrier = "two uncommitted accepts";
          } else {
            await blocked(observer, owner);
            barrier = "pg_blocking_pids";
          }
          assert.deepEqual(await stats(), before);
          armed = false;
          pause.release();
          both.release();
          assert.deepEqual(await Promise.all([first, secondCall]), [
            "accepted",
            second,
          ]);
          if (accept) {
            assert.equal(
              await observe(a.accept(message("M3"))),
              "InboxBackpressureError",
            );
            assert.equal(await observe(b.accept(message())), "duplicate");
          }
        }
        const afterState = await stats();
        const added = ["Q3", "L1"].includes(id) ? 2 : 1;
        assert.equal(afterState.total, before.total + added);
        assert.equal(afterState.children, accept ? 0 : added);
        assert.equal(afterState.requests, afterState.children);
        if (!accept) assert.equal((await admin.replay(q)).kind, "duplicate");
        outcomes.push({
          id,
          barrier,
          first: await first,
          second: secondCall ? await secondCall : "skip",
          ...afterState,
        });
      } finally {
        pause.release();
        both.release();
        await Promise.allSettled([first, secondCall]);
        await Promise.all([a.close(), b.close()]);
      }
    }
    outcomes.push(...(await cleanup(db)));
  } finally {
    await other.$disconnect();
  }
});
assert.deepEqual(outcomes.map((x) => x.id).sort(), [
  "L1",
  "L2",
  "P1",
  "P2",
  "P3",
  "Q1",
  "Q2",
  "Q3",
  "Q4",
  "S1",
]);
console.table(outcomes);
writeFileSync(
  new URL("./races.json", import.meta.url),
  JSON.stringify(outcomes, null, 2) + "\n",
);
