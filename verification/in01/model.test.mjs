import "./paths.test.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { histories, simulate, violations, policies } from "./model.mjs";
const all = histories();
test("20 × 4 identical inputs and independent ledgers", () => {
  assert.equal(all.length, 80);
  for (let i = 0; i < 20; i++) {
    const group = all.slice(i * 4, i * 4 + 4);
    assert.deepEqual(
      group.map((h) => h.policy),
      policies,
    );
    for (const h of group) {
      assert.equal(h.id, String(i + 1).padStart(2, "0"));
      assert.deepEqual(h.initial, group[0].initial);
      assert.deepEqual(
        h.steps.map((s) => s.command),
        group[0].commands,
      );
      for (const { operations, inbox, effects, reply } of h.steps) {
        assert.equal(
          operations.commits.length,
          inbox.length + inbox.reduce((n, r) => n + r.requeues, 0),
        );
        assert.equal(
          effects.completed.length,
          inbox.filter((r) => r.status === "COMPLETED").length,
        );
        assert.deepEqual(
          effects.events,
          effects.applied.map(({ id, result }) => ({ id, result })),
        );
        if (reply.kind === "lost") assert.deepEqual(reply, { kind: "lost" });
        if (h.policy === "D") {
          const keys = effects.applied.map((r) => JSON.stringify([r.key, r.g]));
          assert.equal(new Set(keys).size, keys.length);
          assert.deepEqual(
            effects.receipts.map((r) => r.result),
            effects.applied.map((r) => r.result),
          );
        }
      }
    }
  }
});
test("first failing prefixes, including progress", () => {
  const failures = violations(all);
  assert.deepEqual(
    policies.map((p) =>
      failures.filter((f) => f.policy === p).map((f) => f.id + "/" + f.step),
    ),
    [
      ["04/4", "05/4", "10/5", "12/8", "18/8"],
      ["04/4", "05/4", "10/5", "12/8", "13/8", "18/8"],
      ["13/8"],
      [],
    ],
  );
});
for (const [fault, id, got] of [
  ["denyAll", "01", "manual"],
  ["allowAll", "05", "applied"],
]) {
  test("reject " + fault, () => {
    const h = all.find((h) => h.id === id && h.policy === "D");
    assert.equal(violations([{ ...h, steps: simulate(h, fault) }])[0].got, got);
  });
}

test("admission and requeue can commit without a visible response", () => {
  for (const h of all.filter((h) => ["01", "07", "08", "11"].includes(h.id))) {
    const commands = structuredClone(h.commands);
    const index = h.id === "01" ? 0 : h.id === "11" ? 4 : 2;
    commands[index].lose = true;
    const lost = simulate({ ...h, commands });
    assert.deepEqual(lost[index].reply, { kind: "lost" });
    for (const [i, s] of lost.entries()) {
      assert.deepEqual(s.operations, h.steps[i].operations);
      assert.deepEqual(s.effects, h.steps[i].effects);
      assert.deepEqual(s.inbox, h.steps[i].inbox);
    }
    if (h.id === "08") {
      assert.equal(lost[index + 1].reply.kind, "InboxStateConflictError");
      assert.equal(lost.at(-1).inbox[0].requeues, 1);
    }
  }
});
