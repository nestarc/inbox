import assert from "node:assert/strict";
import { test } from "node:test";
import { histories } from "./model.mjs";

// Contract examples written separately from the transition rules. Match by
// operation so adding explicit approval steps cannot shift a check onto a
// different command.
const traces = histories();
const of = (steps, op) => steps.filter((s) => s.command.op === op);
const kinds = (steps, op) => of(steps, op).map((s) => s.reply.kind);
const row = (step, id) => step.inbox.find((r) => r.id === id);
const generations = (step) => step.effects.applied.map((a) => a.g);

function example(id, check) {
  test(`IN01-${id}`, () => {
    for (const policy of ["A", "B", "C", "D"]) {
      const { steps } = traces.find((t) => t.id === id && t.policy === policy);
      const last = steps.at(-1);
      const { applied, events, completed } = last.effects;
      assert.equal(events.length, applied.length, `${policy} follow-on events`);
      assert.deepEqual(
        completed.map((c) => c.id).sort(),
        last.inbox
          .filter((r) => r.status === "COMPLETED")
          .map((r) => r.id)
          .sort(),
        `${policy} receipt completions`,
      );
      check({ policy, steps, last, applied, completed });
    }
  });
}

example("01", ({ steps, last }) => {
  const [first, retry] = of(steps, "accept");
  assert.equal(first.reply.ack, "lost");
  assert.equal(first.effects.applied.length, 0);
  assert.equal(row(first, "O").status, "PENDING");
  assert.equal(retry.reply.kind, "duplicate");
  assert.equal(retry.reply.ack, "sent");
  assert.equal(retry.reply.id, "O");
  assert.deepEqual(retry.inbox, first.inbox);
  assert.deepEqual(generations(last), [null]);
});

for (const [id, kind] of [
  ["02", "duplicate"],
  ["03", "InboxConflictError"],
]) {
  example(id, ({ steps, last }) => {
    const [done] = of(steps, "run");
    assert.deepEqual(kinds(steps, "accept"), ["accepted", kind]);
    assert.equal(row(done, "O").status, "COMPLETED");
    assert.deepEqual(last.inbox, done.inbox);
    assert.deepEqual(last.effects, done.effects);
    if (kind === "duplicate") assert.equal(last.reply.status, "COMPLETED");
  });
}

function checkRepeat(
  { steps, policy, applied, completed, last },
  id,
  changed = false,
) {
  const decision = of(steps, "run").at(-1).reply.host;
  const expected = {
    A: "applied",
    B: "manual",
    C: "recovered",
    D: "recovered",
  };
  if (changed) expected.C = expected.D = "conflict";
  assert.equal(decision, expected[policy]);
  assert.equal(applied.length, policy === "A" ? 2 : 1);
  if (decision === "recovered") {
    assert.equal(completed.length, 2);
    assert.ok(applied[0].result);
    assert.equal(completed[1].result, applied[0].result);
  }
  const blocked = ["conflict", "manual"].includes(decision);
  assert.equal(row(last, id).status, blocked ? "DEAD" : "COMPLETED");
}

for (const id of ["04", "05"]) {
  example(id, (t) => {
    assert.deepEqual(kinds(t.steps, "accept"), ["accepted", "accepted"]);
    checkRepeat(t, "M2", id === "05");
  });
}

example("06", ({ last, applied }) => {
  assert.deepEqual(last.inbox.map((r) => r.tenant).sort(), ["T", "U"]);
  assert.equal(applied.length, 2);
  assert.notDeepEqual(applied[0].key, applied[1].key);
  assert.deepEqual(generations(last), [null, null]);
});

for (const id of ["07", "08"]) {
  example(id, ({ steps, last }) => {
    const [failure] = of(steps, "run");
    assert.equal(row(failure, "O").status, "DEAD");
    assert.equal(failure.effects.applied.length, 0);
    const [first, stale] = of(steps, "requeue");
    const r = row(first, "O");
    assert.equal(first.reply.kind, "requeued");
    assert.equal(r.status, "PENDING");
    assert.deepEqual(
      [r.version, r.token, r.attempts, r.cycle, r.requeues],
      [4, 1, 1, 0, 1],
    );
    if (id === "08") {
      assert.equal(stale.reply.kind, "InboxStateConflictError");
      assert.deepEqual(stale.inbox, first.inbox);
    }
    assert.equal(last.inbox.length, 1);
    const done = row(last, "O");
    assert.equal(done.status, "COMPLETED");
    assert.deepEqual(
      [done.version, done.token, done.attempts, done.cycle, done.requeues],
      [6, 2, 2, 1, 1],
    );
    assert.deepEqual(generations(last), [null]);
  });
}

example("09", ({ steps, last }) => {
  assert.deepEqual(kinds(steps, "requeue"), ["InboxStateConflictError"]);
  assert.deepEqual(last.inbox, of(steps, "run")[0].inbox);
  assert.deepEqual(generations(last), [null]);
});

example("10", (t) => {
  assert.deepEqual(kinds(t.steps, "replay"), ["accepted"]);
  assert.equal(row(t.last, "C1").parent, "O");
  checkRepeat(t, "C1");
});

for (const id of ["11", "12", "16"]) {
  example(id, ({ steps, last, policy }) => {
    const [lost, retry] = of(steps, "replay");
    assert.equal(lost.reply.kind, "lost");
    assert.equal(row(lost, "C1").request, "R1");
    assert.equal(row(lost, "C1").status, "PENDING");
    assert.deepEqual(generations(lost), [null]);
    assert.equal(retry.reply.kind, id === "12" ? "accepted" : "duplicate");
    assert.equal(retry.reply.id, id === "12" ? "C2" : "C1");
    assert.equal(last.inbox.length, id === "12" ? 3 : 2);
    if (id === "16") {
      assert.equal(row(retry, "O").purged, true);
      assert.equal(row(retry, "O").version, 4);
      assert.equal(row(retry, "C1").purged, false);
    }
    if (id === "12") {
      assert.equal(row(retry, "C2").request, "R2");
      assert.equal(row(retry, "C2").parent, "O");
      assert.equal(
        row(last, "C2").status,
        policy === "B" ? "DEAD" : "COMPLETED",
      );
    }
    if (id !== "16") {
      const doubled = id === "12" && policy === "A";
      assert.deepEqual(
        generations(last),
        doubled ? [null, "G1", "G1"] : [null, "G1"],
      );
    }
  });
}

example("13", ({ policy, last, steps, completed }) => {
  assert.deepEqual(kinds(steps, "replay"), ["accepted", "accepted"]);
  const proceed = policy === "A" || policy === "D";
  assert.deepEqual(
    generations(last),
    proceed ? [null, "G1", "G2"] : [null, "G1"],
  );
  if (policy === "B") assert.equal(row(last, "C2").status, "DEAD");
  if (policy === "C") {
    assert.equal(completed[2].host, "recovered");
    assert.equal(completed[2].result, completed[1].result);
  }
  if (proceed) assert.notEqual(completed[2].result, completed[1].result);
});

for (const id of ["14", "15"]) {
  example(id, ({ steps, last }) => {
    const [first, changed] = of(steps, "replay");
    assert.equal(first.reply.kind, "accepted");
    assert.equal(changed.reply.kind, "InboxReplayConflictError");
    assert.deepEqual(changed.inbox, first.inbox);
    assert.deepEqual(changed.effects, first.effects);
    assert.equal(last.inbox.length, 2);
  });
}

example("17", ({ steps, last }) => {
  assert.deepEqual(kinds(steps, "replay"), ["InboxStateConflictError"]);
  assert.equal(last.inbox.length, 1);
  assert.equal(row(last, "O").purged, true);
  assert.deepEqual(generations(last), [null]);
});

example("18", ({ last, policy }) => {
  assert.equal(row(last, "C1").parent, "O");
  assert.equal(row(last, "C2").parent, "C1");
  assert.deepEqual(
    generations(last),
    policy === "A" ? [null, "G1", "G1"] : [null, "G1"],
  );
  if (policy === "D") {
    const [, child, grandchild] = last.effects.completed;
    assert.equal(grandchild.host, "recovered");
    assert.equal(grandchild.result, child.result);
  }
});

for (const [id, refusal] of [
  ["19", "denied"],
  ["20", "manual"],
]) {
  example(id, ({ steps, last }) => {
    const [blocked, allowed] = of(steps, "replay");
    assert.equal(blocked.reply.kind, refusal);
    assert.deepEqual(blocked.inbox, of(steps, "run")[0].inbox);
    assert.deepEqual(blocked.effects, of(steps, "run")[0].effects);
    assert.equal(allowed.reply.kind, "accepted");
    assert.equal(last.inbox.length, 2);
    assert.deepEqual(generations(last), [null, "G1"]);
  });
}
