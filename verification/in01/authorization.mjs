import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import pg from "pg";

const require = createRequire(import.meta.url);
const {
  Action,
  ActionError,
  ActionsService,
} = require("../../../actions/dist");
const {
  PostgresActionStore,
  bindApproval,
} = require("../../../actions/dist/postgres");
const { PostgresStorage } = require("../../../idempotency/dist/postgres");
const actor = {
  tenantId: "T",
  principalId: "operator",
  agentId: "agent",
  grantId: "rebuild",
};
const reviewer = { tenantId: "T", approverId: "reviewer" };

class Rebuild {
  preview({ input }) {
    return { version: "order-1", summary: { order: 1, generation: input.g } };
  }
  async execute({ actionId, input }, tx) {
    // Publish only an authorized intent here. No remote side effect can
    // precede the Actions transaction's successful COMMIT.
    const requestId = randomUUID();
    const { rows } = await tx.query(
      `INSERT INTO in01_intent(action_id,request_id,g,issuance)
       SELECT $1,$2,$3,issuance FROM in01_grant WHERE active RETURNING issuance`,
      [actionId, requestId, input.g],
    );
    assert.equal(rows.length, 1);
    return { requestId, g: input.g, issuance: rows[0].issuance };
  }
}
Action({
  name: "order.rebuild",
  permission: "order:rebuild",
  mode: "write",
  parse(input) {
    if (Object.keys(input).length !== 1 || !["G1", "G2"].includes(input.g))
      throw new ActionError("INVALID_INPUT");
    return input;
  },
})(Rebuild);

async function policy(check, tx) {
  if (
    check.name !== "order.rebuild" ||
    check.permission !== "order:rebuild" ||
    Object.keys(actor).some((k) => check.actor[k] !== actor[k])
  )
    return false;
  const bind = ["approve", "execute"].includes(check.phase);
  const {
    rows: [grant],
  } = await tx.query(
    "SELECT issuance FROM in01_grant WHERE active" + (bind ? " FOR SHARE" : ""),
  );
  if (!grant) return false;
  if (bind) {
    if (check.approverId !== reviewer.approverId) return false;
    await bindApproval(check, tx, {
      issuanceId: String(grant.issuance),
      generationId: check.input.g,
    });
  }
  return { allowed: true, version: "v1" };
}

export async function authorize({
  prisma,
  observer,
  connectionString,
  execute,
}) {
  assert.ok(connectionString);
  const migrations = await Promise.all(
    [
      "actions/sql/001-actions.sql",
      "actions/sql/003-approval-bindings.sql",
      "idempotency/sql/init.sql",
    ].map((file) =>
      readFile(new URL(`../../../${file}`, import.meta.url), "utf8"),
    ),
  );
  for (const sql of migrations) await observer.query(sql);
  await observer.query(`
    CREATE TABLE in01_grant (issuance int PRIMARY KEY, active boolean NOT NULL);
    CREATE UNIQUE INDEX in01_active ON in01_grant(active) WHERE active;
    INSERT INTO in01_grant VALUES(1,true);
    CREATE TABLE in01_intent(action_id text PRIMARY KEY, request_id uuid UNIQUE NOT NULL,
      g text NOT NULL, issuance int REFERENCES in01_grant NOT NULL);
    SET nestarc.tenant_id = 'T'`);
  const pool = new pg.Pool({ connectionString });
  const store = new PostgresActionStore(pool);
  const storage = new PostgresStorage({ pool });
  const actions = () =>
    new ActionsService([new Rebuild()], { store, authorize: policy });
  const calls = [];
  async function approve(key, g) {
    const { actionId } = await actions().propose(actor, "order.rebuild", key, {
      g,
    });
    assert.equal(
      (await actions().decide(reviewer, actionId, "approve")).state,
      "approved",
    );
    return actionId;
  }
  const cacheKey = (actionId) =>
    JSON.stringify(["T", "operator", "order.rebuild", actionId]);
  async function submit(actionId, lose = false) {
    const key = cacheKey(actionId);
    const hash = createHash("sha256").update(actionId).digest("hex");
    const cached = await storage.get(key);
    if (cached) {
      assert.equal(cached.status, "COMPLETED");
      assert.equal(cached.statusCode, 200);
      assert.equal(cached.fingerprint, hash);
      const current = await actions().get(actor, actionId);
      assert.equal(current.state, "executed");
      const value = JSON.parse(cached.responseBody);
      assert.equal(value.requestId, current.result.requestId);
      return { source: "cache", value };
    }
    const action = await actions().execute(actor, actionId);
    assert.equal(action.state, "executed");
    const { requestId, issuance, g } = action.result;
    const committed = await observer.query(
      `SELECT i.g,i.issuance,i.request_id FROM in01_intent i
       JOIN nestarc_actions a USING(action_id)
       JOIN nestarc_action_events e USING(tenant_id,action_id)
       JOIN nestarc_approval_bindings b USING(tenant_id,action_id)
       JOIN in01_grant p ON p.issuance=i.issuance
       WHERE a.tenant_id='T' AND i.action_id=$1 AND p.active
         AND b.issuance_id=i.issuance::text AND b.generation_id=i.g
         AND a.state='executed' AND e.state='executed'
         AND a.xmin=i.xmin AND e.xmin=i.xmin`,
      [actionId],
    );
    assert.deepEqual(committed.rows, [{ g, issuance, request_id: requestId }]);
    const lease = await storage.create(key, hash, 300);
    assert.equal(lease.acquired, true);
    calls.push({ g, issuance, requestId });
    const value = await execute(g, issuance, requestId);
    assert.equal(value.requestId, requestId);
    assert.equal(typeof value.result, "string");
    assert.equal(
      await storage.complete(
        key,
        lease.token,
        { statusCode: 200, body: JSON.stringify(value) },
        300,
      ),
      "ok",
    );
    return lose ? null : { source: "receiver", value };
  }
  try {
    const stale = await approve("old", "G1");
    assert.equal(
      await prisma.$executeRawUnsafe(
        "UPDATE in01_grant SET active=false WHERE issuance=1",
      ),
      1,
    );
    assert.equal(
      await prisma.$executeRawUnsafe("INSERT INTO in01_grant VALUES(2,true)"),
      1,
    );
    await assert.rejects(
      submit(stale),
      (err) => err instanceof ActionError && err.code === "STALE_PLAN",
    );
    assert.equal(calls.length, 0);
    assert.equal(
      (await observer.query("SELECT * FROM in01_intent")).rowCount,
      0,
    );
    const binding = await observer.query(
      `SELECT a.state,b.issuance_id FROM nestarc_actions a JOIN nestarc_approval_bindings b
        USING(tenant_id,action_id) WHERE a.action_id=$1`,
      [stale],
    );
    assert.deepEqual(binding.rows, [{ state: "approved", issuance_id: "1" }]);
    const one = await approve("renewed", "G1");
    assert.equal(await submit(one, true), null);
    const saved = await observer.query(
      "SELECT response_body FROM idempotency_records WHERE key=$1 AND status='COMPLETED'",
      [cacheKey(one)],
    );
    assert.equal(saved.rowCount, 1);
    const retry = await submit(one);
    assert.equal(retry.source, "cache");
    assert.deepEqual(retry.value, JSON.parse(saved.rows[0].response_body));
    assert.equal(calls.length, 1);
    const two = await approve("second", "G2");
    const rebuilt = await submit(two);
    assert.equal(rebuilt.source, "receiver");
    assert.notEqual(rebuilt.value.result, retry.value.result);
    assert.notEqual(rebuilt.value.requestId, retry.value.requestId);
    assert.deepEqual(
      calls.map(({ g, issuance }) => [g, issuance]),
      [
        ["G1", 2],
        ["G2", 2],
      ],
    );
    assert.equal(
      (
        await observer.query(
          "SELECT * FROM idempotency_records WHERE status='COMPLETED'",
        )
      ).rowCount,
      2,
    );
    return [
      {
        id: "X3",
        old: "STALE_PLAN",
        staleCalls: 0,
        issuance: 2,
        g: "G1",
        request: "Q1",
        calls: 1,
        response: "lost",
        retry: retry.source,
        result: retry.value.result,
      },
      {
        id: "X4",
        issuance: 2,
        g: "G2",
        request: "Q2",
        calls: 1,
        result: rebuilt.value.result,
      },
    ];
  } finally {
    await pool.end();
  }
}
