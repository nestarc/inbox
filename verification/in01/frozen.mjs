import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const base = fileURLToPath(new URL("./frozen/base/", import.meta.url));
const hash = (data) => createHash("sha256").update(data).digest("hex");
export function encode(x) {
  if (Array.isArray(x)) return "[" + x.map(encode).join(",") + "]";
  if (x !== null && typeof x === "object")
    return (
      "{" +
      Object.keys(x)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + encode(x[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(x);
}
export function decode(data) {
  const lines = data.split("\n");
  assert.equal(lines.pop(), "");
  return lines.map((line) => {
    const row = JSON.parse(line);
    assert.equal(encode(row), line);
    return row;
  });
}
function read(dir, name) {
  const manifest = readFileSync(join(dir, "SHA256SUMS"), "utf8");
  assert.equal(
    hash(manifest),
    "33ceee4b241642aee2a11b63a7847dd8f0ccddc7a27855e3d2672f562fa2a2ab",
    "manifest",
  );
  const data = readFileSync(join(dir, name));
  assert(
    manifest.split("\n").includes(hash(data) + "  " + name),
    "hash " + name,
  );
  return decode(data.toString("utf8"));
}
export function loadInputs(dir = base) {
  const inputs = read(dir, "inputs.jsonl");
  assert.equal(inputs.length, 80);
  let steps = 0;
  inputs.forEach(({ id, policy, initial, commands }, i) => {
    assert.equal(id, String(1 + Math.floor(i / 4)).padStart(2, "0"));
    assert.equal(policy, "ABCD"[i % 4]);
    assert.deepEqual(initial, inputs[i - (i % 4)].initial);
    assert.deepEqual(commands, inputs[i - (i % 4)].commands);
    steps += commands.length;
  });
  assert.equal(steps, 432);
  return inputs;
}
export function compare(observed, dir = base) {
  const inputs = loadInputs(dir);
  const expected = read(dir, "expected.jsonl");
  let i = 0;
  for (const { id, policy, commands } of inputs) {
    for (const [index, command] of commands.entries()) {
      const step = index + 1;
      const record = expected[i];
      assert.deepEqual(
        {
          id: record.id,
          policy: record.policy,
          step: record.step,
          command: record.command,
        },
        { id, policy, step, command },
      );
      try {
        assert.deepEqual(observed[i], record);
      } catch (cause) {
        throw new Error(
          JSON.stringify({
            id,
            policy,
            step,
            previous: index ? observed[i - 1] : null,
            expected: record,
            actual: observed[i] ?? null,
          }),
          { cause },
        );
      }
      i++;
    }
  }
  assert.equal(expected.length, i);
  assert.equal(observed.length, i);
  return { histories: inputs.length, steps: i };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const observed = decode(readFileSync(process.argv[2], "utf8"));
  console.log(compare(observed));
}
