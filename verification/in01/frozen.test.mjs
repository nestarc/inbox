import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compare, loadInputs } from "./frozen.mjs";

const base = fileURLToPath(new URL("./frozen/base/", import.meta.url));
const fixture = readFileSync(join(base, "expected.jsonl"), "utf8")
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line));

test("all frozen histories and commands line up, including intermediate observations", () => {
  const inputs = loadInputs(base);
  assert.equal(inputs.length, 80);
  const keys = inputs.flatMap(({ id, policy, commands }, i) => {
    assert.equal(id, String(Math.floor(i / 4) + 1).padStart(2, "0"));
    assert.equal(policy, "ABCD"[i % 4]);
    assert.deepEqual(commands, inputs[i - (i % 4)].commands);
    return commands.map((command, j) => ({ id, policy, step: j + 1, command }));
  });
  assert.equal(keys.length, 432);
  assert.deepEqual(
    fixture.map(({ id, policy, step, command }) => ({
      id,
      policy,
      step,
      command,
    })),
    keys,
  );
  assert.deepEqual(compare(fixture, base), { histories: 80, steps: 432 });
});

function reject(name, mutate) {
  test("comparison rejects " + name, () => {
    const observed = structuredClone(fixture);
    mutate(observed);
    assert.throws(() => compare(observed, base));
  });
}

reject("a missing last step", (rows) => rows.pop());
reject("a missing history", (rows) => rows.splice(0, 3));
reject("a repeated step with unchanged total count", (rows) => {
  rows[1] = rows[0];
});
reject("reordered steps", (rows) => {
  [rows[0], rows[1]] = [rows[1], rows[0]];
});
reject("exchanged policies with otherwise identical observations", (rows) => {
  const [a, b] = rows.filter((r) => r.id === "01" && r.step === 1);
  [a.policy, b.policy] = [b.policy, a.policy];
});
reject("a false successful reply before an identical final state", (rows) => {
  const step = rows.find(
    (r) => r.id === "11" && r.policy === "D" && r.reply.kind === "lost",
  );
  step.reply = { kind: "accepted", id: "C1", status: "PENDING" };
});
reject("a changed effect with the same worker reply", (rows) => {
  rows.at(-1).effects.events.pop();
});

function copyBase(t) {
  const dir = mkdtempSync(join(tmpdir(), "in01-frozen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(base, dir, { recursive: true });
  return dir;
}

test("inputs load independently of the expected observations", (t) => {
  const dir = copyBase(t);
  const file = join(dir, "expected.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replace('"lost"', '"sent"'));
  assert.deepEqual(loadInputs(dir), loadInputs(base));
  assert.throws(() => compare(fixture, dir));
});

test("reject valid JSONL with an altered input digest", (t) => {
  const dir = copyBase(t);
  const file = join(dir, "inputs.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll('"h1"', '"h8"'));
  assert.throws(() => loadInputs(dir));
});

test("reject modified checksums with intact data", (t) => {
  const dir = copyBase(t);
  const file = join(dir, "SHA256SUMS");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replaceAll(/[a-f0-9]{64}/g, "0".repeat(64)),
  );
  assert.throws(() => loadInputs(dir));
  assert.throws(() => compare(fixture, dir));
});
