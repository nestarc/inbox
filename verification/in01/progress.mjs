import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { compare, decode } from "./frozen.mjs";

const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url)));
const observed = decode(
  readFileSync(
    process.argv[2] ?? new URL("./observed.jsonl", import.meta.url),
    "utf8",
  ),
);
const plan = read("./progress-plan.json");
const controls = read("./controls.json");
const verified = compare(observed);

function check({ id, reply, effects, before }) {
  const [, goal, key] = plan[id];
  if (goal === "conflict") {
    assert.equal(reply.host ?? reply.kind, key);
    if (reply.host) assert.equal(reply.status, "DEAD");
    assert.deepEqual(effects, before);
  } else if (key === "duplicate") {
    assert.equal(reply.kind, key);
    assert.equal(reply.status, "COMPLETED");
    assert.equal(reply.id, "O");
    assert.deepEqual(effects, before);
  } else {
    assert.equal(reply.host, goal);
    assert.equal(reply.status, "COMPLETED");
    assert.equal(reply.result, "result-" + key);
    assert.equal(effects.completed.at(-1).result, reply.result);
    assert.equal(
      effects.applied.length - before.applied.length,
      Number(goal === "applied"),
    );
    assert.equal(effects.events.length, effects.applied.length);
    assert.equal(effects.receipts.length, effects.applied.length);
    assert(effects.receipts.every((r) => r.result && r.h));
    if (goal === "recovered") assert.deepEqual(effects.applied, before.applied);
  }
}
const paths = [];
for (const [id, [limit, goal, key, step, needed]] of Object.entries(
  plan,
).sort()) {
  const steps = observed.filter((s) => s.id === id && s.policy === "D");
  assert.equal(steps.length, limit);
  if (step) {
    const point = steps[step - 1];
    assert.equal(point.reply.kind, needed);
    if (needed !== "accepted") {
      assert.deepEqual(point.inbox, steps[step - 2].inbox);
      assert.deepEqual(point.effects, steps[step - 2].effects);
    }
  }
  check({ ...steps.at(-1), before: steps.at(-2).effects });
  paths.push({
    id,
    limit,
    goal,
    key,
    intermediate: needed,
    reply: steps.at(-1).reply,
  });
}
assert.equal(paths.length, 20);
assert.deepEqual(
  controls.map((c) => c.fault),
  ["hold", "missing", "unchecked"],
);
for (const c of controls) {
  assert.equal(c.reply.host, c.fault === "unchecked" ? "recovered" : "manual");
  assert.throws(() => check(c), assert.AssertionError);
}
const counts = Object.fromEntries(
  ["applied", "recovered", "conflict"].map((g) => [
    g,
    paths.filter((p) => p.goal === g).length,
  ]),
);
const result = {
  verified,
  counts,
  paths,
  detected: controls.map((c) => c.fault),
};
console.log(verified, counts, result.detected);
writeFileSync(
  new URL("./progress.json", import.meta.url),
  JSON.stringify(result, null, 2) + "\n",
);
