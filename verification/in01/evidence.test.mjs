import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { histories } from "./model.mjs";
import { compare, decode, loadInputs } from "./frozen.mjs";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const data = (name) => JSON.parse(read(name + ".json"));
const sha256 = (source) => createHash("sha256").update(source).digest("hex");
test("the current model, frozen corpus and observed source run match independently", () => {
  const actual = histories();
  assert.deepEqual(
    actual.map(({ steps, ...input }) => input),
    loadInputs(),
  );
  const totals = { histories: 80, steps: 432 };
  assert.deepEqual(compare(actual.flatMap((h) => h.steps)), totals);
  assert.deepEqual(compare(decode(read("observed.jsonl"))), totals);
  assert.equal(
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("./report.mjs", import.meta.url))],
      { encoding: "utf8" },
    ),
    read("prefixes.md"),
  );
});
test("bounded progress and installed comparisons have complete records", () => {
  assert.equal(
    sha256(read("progress-plan.json")),
    "7f232f5129217e8fe795e6152b9a5427d666523c7940057eb1db37526d899a6b",
  );
  const progress = data("progress");
  assert.deepEqual(progress.counts, {
    applied: 11,
    recovered: 5,
    conflict: 4,
  });
  const plan = data("progress-plan");
  const steps = decode(read("observed.jsonl")).filter((s) => s.policy === "D");
  assert.deepEqual(
    progress.paths.map((p) => p.id),
    Object.keys(plan).sort(),
  );
  for (const { id, limit, goal, key, reply, intermediate } of progress.paths) {
    const trace = steps.filter((s) => s.id === id);
    const [length, want, owner, step, expected] = plan[id];
    assert.deepEqual(
      [limit, goal, key, intermediate],
      [length, want, owner, expected],
    );
    assert.equal(trace.length, limit);
    assert.deepEqual(reply, trace.at(-1).reply);
    if (step) assert.equal(trace[step - 1].reply.kind, expected);
  }
  assert.deepEqual(progress.detected, ["hold", "missing", "unchecked"]);
  assert.deepEqual(
    data("controls").map((c) => c.fault),
    progress.detected,
  );
  const { pin, matrix } = data("installed");
  assert.deepEqual(pin, data("tarball"));
  assert.deepEqual(
    matrix
      .map((r) => r.node.split(".")[0] + "/" + r.postgres.split(".")[0])
      .sort(),
    ["v22/16", "v22/18", "v24/16", "v24/18"],
  );
  for (const r of matrix) {
    assert.equal(r.histories, 80);
    assert.equal(r.steps, 432);
    assert.equal(r.sha256, sha256(read("observed.jsonl")));
  }
});
test("race, crash, retention and two-cluster outcomes match the reported results", () => {
  const ids = (rows) => rows.map((r) => r.id).sort();
  const races = data("races");
  assert.deepEqual(ids(races), [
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
  assert.equal(races.filter((r) => r.barrier === "pg_blocking_pids").length, 5);
  const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));
  const race = byId(races);
  assert.equal(race.P3.barrier, "SKIP LOCKED");
  assert.equal(race.L1.total, 2);
  assert.equal(race.L2.total, 1);
  assert.deepEqual(
    ["Q1", "Q2", "Q3", "Q4"].map((id) => [race[id].second, race[id].children]),
    [
      ["duplicate", 1],
      ["InboxReplayConflictError", 1],
      ["accepted", 2],
      ["InboxReplayConflictError", 1],
    ],
  );
  const workers = data("workers");
  assert.deepEqual(ids(workers), [
    "W1",
    "W2",
    "W3",
    "W4",
    "W5",
    "W6",
    "W7",
    "W8",
  ]);
  const { W1, W2, W3, W4, W5, W6, W7, W8 } = byId(workers);
  function single(log, owner) {
    assert.deepEqual(
      log.applied.map((r) => r.id),
      [owner],
    );
    assert.deepEqual(log.events, [{ id: owner, result: "result-" + owner }]);
    assert.equal(log.receipts.length, 1);
    assert.equal(log.receipts[0].result, "result-" + owner);
  }
  single(W1.ledger, "next");
  single(W2.ledger, "next");
  single(W3.ledger, "first");
  assert.deepEqual(
    W2.states.map((s) => [s.v, s.token, s.cycle]),
    [
      [2, 1, 1],
      [3, 1, 1],
      [4, 1, 0],
      [5, 2, 1],
      [6, 2, 1],
    ],
  );
  assert.equal(W3.states[1].expired, true);
  assert.deepEqual([W4.boundary, W5.boundary], ["before", "after"]);
  for (const r of [W4, W5]) {
    assert.deepEqual(
      [r.signal, r.partial, r.token, r.status, r.applied, r.events],
      ["SIGKILL", 0, 2, "COMPLETED", 1, 1],
    );
  }
  assert.deepEqual(
    [W6, W7, W8].map((r) => [
      r.notice,
      r.after.count,
      r.final.count,
      r.final.token,
    ]),
    [
      ["completed", 1, 1, 1],
      ["RECONCILIATION_FAILED", 1, 1, 1],
      ["RECONCILIATION_FAILED", 0, 1, 2],
    ],
  );
  const lineage = data("lineage");
  assert.deepEqual(ids(lineage), [
    "F1",
    "F2",
    "F3",
    "R1",
    "R2",
    "R3",
    "R4",
    "R5",
  ]);
  const { F1, F2, F3, R1, R2, R3, R4, R5 } = byId(lineage);
  assert.deepEqual(F1.refused, ["O", "C1"]);
  assert.equal(F1.deleted, "C2");
  for (const f of [F1, F2, F3]) {
    single(f.log, "O");
    assert.equal(f.log.completed.length, f.id === "F3" ? 2 : 4);
    assert(f.log.completed.every((r) => r.result === "result-O"));
  }
  assert.deepEqual(
    [R1, R2, R3, R4, R5].map((r) => [r.applied, r.events, r.replies[1].host]),
    [
      [1, 1, "recovered"],
      [2, 2, "applied"],
      [1, 1, "conflict"],
      [1, 1, "manual"],
      [1, 1, "manual"],
    ],
  );
  assert.deepEqual(R5.gaps, [0, 1, 0]);
  for (const r of [R4, R5]) {
    assert.equal(r.final.requeues, 1);
    assert.deepEqual(r.replies.at(-1), {
      host: "recovered",
      result: "result-O",
    });
  }
  const loss = data("loss");
  assert.deepEqual(ids(loss), ["07", "08"]);
  for (const r of loss) {
    assert.equal(r.reply, "lost");
    assert.equal(r.retry, "InboxStateConflictError");
    assert.deepEqual(r.final, [
      { status: "COMPLETED", version: 6, token: 2, requeues: 1 },
    ]);
    single(r.log, "O");
  }
  const { records, final, additional } = data("workflow");
  assert.deepEqual(ids([...records, additional]), [
    "X1",
    "X2",
    "X3",
    "X4",
    "X5",
  ]);
  assert.equal(records[0].clustersDistinct, true);
  assert.deepEqual(records[0].replies, ["accepted", "duplicate"]);
  assert.deepEqual(records[1].lookup, ["unknown", "PENDING", "COMPLETED"]);
  assert.equal(records[2].staleCalls, 0);
  assert.equal(records[2].retry, "cache");
  assert.deepEqual(
    records.slice(2).map((r) => [r.issuance, r.calls, r.g]),
    [
      [2, 1, "G1"],
      [2, 1, "G2"],
    ],
  );
  assert.deepEqual(
    final.applied.map((r) => r.g),
    [null, "G1", "G2"],
  );
  assert.deepEqual(additional.original, ["unknown", "PENDING", "COMPLETED"]);
  assert.equal(additional.sender, "SENT");
  assert.deepEqual(additional.applied, [0, 0, 1]);
});
