import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const policies = ["A", "B", "C", "D"];
export function canonical(object) {
  return JSON.stringify(object, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  );
}
const digest = (value, domain = "in01") =>
  createHash("sha256")
    .update(domain + "\0" + canonical(value))
    .digest("hex");
const accept = (extra = {}) => ({
  op: "accept",
  tenant: "T",
  source: "orders",
  consumer: "ship",
  message: "M1",
  eventType: "order",
  schemaVersion: 1,
  payload: { action: "X", order: 1, content: "h1" },
  trace: "t1",
  ...extra,
});
const run = (id = "O", fail = false) => ({ op: "run", id, fail });
const issue = { op: "issue", grant: 2 };
const approve = (request = "R1", g = "G1", grant = 1, parent = "O") => ({
  op: "approve",
  tenant: "T",
  actor: "ops",
  grant,
  request,
  g,
  parent,
});
const replay = (request = "R1", extra = {}) => ({
  op: "replay",
  tenant: "T",
  parent: "O",
  request,
  version: 3,
  actor: "ops",
  reason: "restore",
  consumer: "rebuild",
  grant: 1,
  ...extra,
});
const requeue = (actor = "ops") => ({
  op: "requeue",
  tenant: "T",
  id: "O",
  actor,
  reason: "fixed",
  version: 3,
});
const purge = { op: "purge", tenant: "T" };
const evidence = (available) => ({ op: "evidence", available });

export function paths() {
  const done = [accept(), run()],
    dead = [accept(), run("O", true), requeue()];
  const approved = [...done, approve()],
    lost = [...approved, replay("R1", { lose: true })];
  const first = [...approved, replay()],
    rebuilt = [...first, run("C1")];
  const changed = { payload: { action: "X", order: 1, content: "h2" } };
  return [
    [accept({ loseAck: true }), accept(), run()],
    [...done, accept({ trace: "t2" })],
    [...done, accept(changed)],
    [...done, accept({ message: "M2" }), run("M2")],
    [...done, accept({ message: "M2", ...changed }), run("M2")],
    [...done, accept({ tenant: "U" }), run("U")],
    [...dead, run()],
    [...dead, requeue("other"), run()],
    [...done, requeue()],
    [
      ...done,
      approve("R1", null),
      replay("R1", { consumer: "ship" }),
      run("C1"),
    ],
    [...lost, replay(), run("C1")],
    [...lost, approve("R2"), replay("R2"), run("C1"), run("C2")],
    [...rebuilt, approve("R2", "G2"), replay("R2"), run("C2")],
    [...first, replay("R1", { reason: "changed" }), run("C1")],
    [...first, replay("R1", { consumer: "projection" }), run("C1")],
    [...lost, purge, replay(), run("C1")],
    [...done, purge, approve("R2"), replay("R2", { version: 4 })],
    [
      ...rebuilt,
      approve("R2", "G1", 1, "C1"),
      replay("R2", { parent: "C1" }),
      run("C2"),
    ],
    [
      ...approved,
      issue,
      replay(),
      approve("R2", "G1", 2),
      replay("R2", { grant: 2 }),
      run("C1"),
    ],
    [
      ...approved,
      evidence(false),
      replay(),
      evidence(true),
      replay(),
      run("C1"),
    ],
  ].map((commands, i) => ({
    id: String(i + 1).padStart(2, "0"),
    initial: { grant: 1, available: true },
    commands: structuredClone(commands),
  }));
}

function pending(id, c, fingerprint, replay = null) {
  return {
    id,
    tenant: c.tenant,
    source: c.source,
    consumer: c.consumer,
    message: c.message,
    trace: c.trace,
    fingerprint,
    payload: c.payload,
    parent: replay?.parent ?? null,
    request: replay?.request ?? null,
    sourceVersion: replay?.version ?? null,
    actor: replay?.actor ?? null,
    reason: replay?.reason ?? null,
    status: "PENDING",
    version: 1,
    token: 0,
    attempts: 0,
    cycle: 0,
    requeues: 0,
    purged: false,
    lease: false,
  };
}

// effects.applied is independent ground truth. Only receipts are available to the policy.
function perform(policy, row, g, effects, mutation) {
  const { action, order, content } = row.payload;
  const key = canonical(["tenant", row.tenant, action, g ? "rebuild" : "ship"]);
  const h = digest({ order, content });
  const lock =
    policy === "A" ? null : policy === "D" && g ? canonical([key, g]) : key;
  const prior = effects.receipts.find((x) => x.lock === lock);
  if (mutation === "denyAll") return { host: "manual", result: null };
  if (prior && mutation !== "allowAll") {
    if (policy === "B") return { host: "manual", result: null };
    if (prior.h !== h) return { host: "conflict", result: null };
    return { host: "recovered", result: prior.result };
  }
  const result = "result-" + row.id;
  effects.applied.push({ id: row.id, key, h, g, result });
  effects.events.push({ id: row.id, result });
  if (lock && !prior)
    effects.receipts.push({
      lock,
      h: policy === "B" ? null : h,
      result: policy === "B" ? null : result,
    });
  return { host: "applied", result };
}

export function simulate({ id, policy, initial, commands }, mutation) {
  assert(policies.includes(policy));
  const inbox = [],
    operations = { ...initial, approvals: [], commits: [] };
  const effects = { applied: [], completed: [], receipts: [], events: [] };
  const find = (id) => inbox.find((r) => r.id === id);
  const proof = (tenant, q) =>
    operations.approvals.find((a) => a.tenant === tenant && a.request === q);
  function transition(c) {
    const commit = (row) =>
      operations.commits.push({
        op: c.op,
        id: row.id,
        version: row.version,
        request: c.request ?? null,
      });
    const stateError = { kind: "InboxStateConflictError" };
    switch (c.op) {
      case "issue":
        operations.grant = c.grant;
        return { kind: "ok" };
      case "approve":
        assert(!proof(c.tenant, c.request));
        operations.approvals.push(c);
        return { kind: "ok" };
      case "evidence":
        operations.available = c.available;
        return { kind: "ok" };
      case "accept": {
        const { eventType, schemaVersion, payload } = c;
        const fingerprint = digest(
          { eventType, schemaVersion, payload },
          "nestarc.inbox.fingerprint.v1",
        );
        const old = inbox.find((r) =>
          ["tenant", "source", "consumer", "message"].every(
            (k) => c[k] === r[k],
          ),
        );
        if (old && old.fingerprint !== fingerprint)
          return { kind: "InboxConflictError" };
        const row =
          old ??
          pending(
            !inbox.length ? "O" : c.tenant === "T" ? c.message : c.tenant,
            c,
            fingerprint,
          );
        if (!old) {
          inbox.push(row);
          commit(row);
        }
        return {
          kind: old ? "duplicate" : "accepted",
          id: row.id,
          status: row.status,
          ack: c.loseAck ? "lost" : "sent",
        };
      }
      case "requeue": {
        const row = find(c.id);
        if (
          row?.tenant !== c.tenant ||
          row.status !== "DEAD" ||
          row.version !== c.version
        )
          return stateError;
        row.status = "PENDING";
        row.version++;
        row.requeues++;
        row.cycle = 0;
        commit(row);
        return { kind: "requeued", id: row.id, status: row.status };
      }
      case "replay": {
        const a = proof(c.tenant, c.request);
        if (!operations.available || !a) return { kind: "manual" };
        if (
          c.grant !== operations.grant ||
          a.grant !== c.grant ||
          a.actor !== c.actor ||
          a.parent !== c.parent
        )
          return { kind: "denied" };
        const parent = find(c.parent);
        if (parent?.tenant !== c.tenant) return stateError;
        const old = inbox.find(
          (r) => r.tenant === c.tenant && r.request === c.request,
        );
        if (old) {
          if (
            old.sourceVersion !== c.version ||
            ["actor", "reason", "consumer", "parent"].some(
              (k) => c[k] !== old[k],
            )
          )
            return { kind: "InboxReplayConflictError" };
          return { kind: "duplicate", id: old.id, status: old.status };
        }
        if (
          parent.status !== "COMPLETED" ||
          parent.purged ||
          parent.version !== c.version
        )
          return stateError;
        const child = pending(
          "C" + (1 + inbox.filter((r) => r.request).length),
          {
            ...parent,
            consumer: c.consumer,
            message: "replay:" + parent.id + ":" + c.request,
          },
          parent.fingerprint,
          c,
        );
        inbox.push(child);
        commit(child);
        return { kind: "accepted", id: child.id, status: child.status };
      }
      case "purge": {
        const eligible = inbox.filter(
          (r) => r.tenant === c.tenant && r.status === "COMPLETED" && !r.purged,
        );
        for (const row of eligible) {
          row.purged = true;
          row.version++;
          row.payload = null;
        }
        return { kind: "purged", count: eligible.length };
      }
      case "run": {
        const row = find(c.id);
        assert.equal(row.status, "PENDING");
        row.token++;
        row.version++;
        row.attempts++;
        row.cycle++;
        row.lease = true;
        row.status = "PROCESSING";
        const a = proof(row.tenant, row.request);
        let verdict;
        if (c.fail) verdict = { host: "failed", result: null };
        else if (
          row.request &&
          (!operations.available || !a || a.parent !== row.parent)
        )
          verdict = { host: "manual", result: null };
        else if (
          row.request &&
          (a.grant !== operations.grant || a.actor !== row.actor)
        )
          verdict = { host: "denied", result: null };
        else verdict = perform(policy, row, a?.g ?? null, effects, mutation);
        row.lease = false;
        row.version++;
        row.status = verdict.result ? "COMPLETED" : "DEAD";
        if (verdict.result) effects.completed.push({ id: row.id, ...verdict });
        return {
          kind: "ran",
          id: row.id,
          claimed: 1,
          status: row.status,
          ...verdict,
        };
      }
      default:
        throw Error(c.op);
    }
  }
  // Losing a response only affects the caller. A duplicate lookup can
  // lose its response too, without causing a second admission.
  function observe(command) {
    const reply = transition(command);
    return command.lose ? { kind: "lost" } : reply;
  }
  return commands.map((command, i) =>
    structuredClone({
      id,
      policy,
      step: i + 1,
      command,
      reply: observe(command),
      inbox,
      operations,
      effects,
    }),
  );
}

export function histories() {
  return paths().flatMap((p) =>
    policies.map((policy) => {
      const input = structuredClone({ ...p, policy });
      return { ...input, steps: simulate(input) };
    }),
  );
}

// Independent obligations per attempted operation, in command order.
const runs = {
  "04": ["recovered"],
  "05": ["conflict"],
  "06": ["applied"],
  "07": ["applied"],
  "08": ["applied"],
  10: ["recovered"],
  11: ["applied"],
  12: ["applied", "recovered"],
  13: ["applied", "applied"],
  14: ["applied"],
  15: ["applied"],
  16: ["applied"],
  18: ["applied", "recovered"],
  19: ["applied"],
  20: ["applied"],
};
export function violations(histories) {
  const failures = [];
  for (const { id, steps, policy } of histories) {
    const required = [
      ["07", "08"].includes(id) ? "failed" : "applied",
      ...(runs[id] ?? []),
    ];
    for (const { command, reply, effects, step } of steps) {
      if (command.op !== "run") continue;
      const want = required.shift();
      const prior = effects.applied.find(
        (r) => r.g === (["10", "04"].includes(id) ? null : "G1"),
      );
      if (
        reply.host !== want ||
        (want === "recovered" && reply.result !== prior?.result)
      ) {
        failures.push({ id, policy, step, want, got: reply.host });
        break;
      }
    }
    if (
      required.length &&
      !failures.some((f) => f.id === id && f.policy === policy)
    )
      throw Error("incomplete " + id);
  }
  return failures.sort((a, b) => a.step - b.step || a.id.localeCompare(b.id));
}
