import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { InboxPermanentError } from "@nestarc/inbox";
import { loadInputs, encode } from "./frozen.mjs";
import { service, withDatabase } from "./db.mjs";
import { perform, effects } from "./host.mjs";

// Audit only changes committed by admission and requeue, even when the reply is lost.
const setup = `
CREATE TABLE approvals (seq serial, tenant text, request uuid, spec jsonb, PRIMARY KEY(tenant,request));
CREATE TABLE authority (issuance int,available boolean);
CREATE TABLE changes (seq serial,op text,receipt uuid,version int,request uuid);
CREATE FUNCTION record_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR (OLD.status='DEAD' AND NEW.status='PENDING') THEN
    INSERT INTO changes(op,receipt,version,request) VALUES
      (CASE WHEN TG_OP='UPDATE' THEN 'requeue' WHEN NEW.replay_of IS NULL THEN 'accept' ELSE 'replay' END,
       NEW.id,NEW.row_version,NEW.replay_request_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER admission AFTER INSERT OR UPDATE ON nestarc_inbox FOR EACH ROW EXECUTE FUNCTION record_change();`;
const inputs = loadInputs(),
  observed = [];
await withDatabase(async ({ prisma, observer, reset }) => {
  await observer.query(setup);
  const rows = async (sql) => (await observer.query(sql)).rows;
  for (const { id, policy, initial, commands } of inputs) {
    await reset();
    await observer.query(
      "TRUNCATE approvals,authority,changes RESTART IDENTITY",
    );
    await observer.query("INSERT INTO authority VALUES ($1,$2)", [
      initial.grant,
      initial.available,
    ]);
    const ids = new Map(),
      symbols = new Map([[null, null]]);
    const bind = (key, value) => {
      assert(!ids.has(key) && !symbols.has(value));
      ids.set(key, value);
      symbols.set(value, key);
    };
    const symbol = (uuid) => {
      assert(symbols.has(uuid), String(uuid));
      return symbols.get(uuid);
    };
    for (const request of ["R1", "R2"]) bind(request, randomUUID());
    let attempt, command;
    const app = service(prisma, async (payload, ctx) => {
      const { tx, replay, scope } = ctx;
      const receipt = symbol(ctx.inboxId);
      let generation = null;
      if (replay) {
        const [approval] = await tx.$queryRawUnsafe(
          "SELECT spec,issuance,available FROM approvals CROSS JOIN authority WHERE tenant=$1 AND request=$2::uuid",
          scope.id,
          replay.requestId,
        );
        assert(approval.available);
        assert.equal(approval.spec.grant, approval.issuance);
        assert.equal(ids.get(approval.spec.parent), replay.originalInboxId);
        assert.equal(approval.spec.actor, replay.actor);
        generation = approval.spec.g;
      }
      const outcome = await perform(
        tx,
        policy,
        receipt,
        scope.id,
        payload,
        generation,
      );
      // Inject failure after all writes, so a partial commit would be visible.
      attempt = {
        id: receipt,
        ...(command.fail ? { host: "failed", result: null } : outcome),
      };
      if (!attempt.result) throw new InboxPermanentError();
    });
    await app.initialize();
    async function call(c) {
      const admin = app.admin.forTenant(c.tenant ?? "T");
      try {
        switch (c.op) {
          case "approve":
            await prisma.$executeRawUnsafe(
              "INSERT INTO approvals(tenant,request,spec) VALUES ($1,$2::uuid,$3::jsonb)",
              c.tenant,
              ids.get(c.request),
              JSON.stringify(c),
            );
            return { kind: "ok" };
          case "evidence":
            await prisma.$executeRawUnsafe(
              "UPDATE authority SET available=$1",
              c.available,
            );
            return { kind: "ok" };
          case "issue":
            await prisma.$executeRawUnsafe(
              "UPDATE authority SET issuance=$1::integer",
              c.grant,
            );
            return { kind: "ok" };
          case "accept": {
            const res = await app.accept({
              scope: { kind: "tenant", id: c.tenant },
              source: c.source,
              consumer: c.consumer,
              eventType: c.eventType,
              schemaVersion: c.schemaVersion,
              payload: c.payload,
              messageId: c.message,
              headers: { traceparent: c.trace },
            });
            if (res.kind === "accepted")
              bind(
                !ids.has("O") ? "O" : c.tenant === "T" ? c.message : c.tenant,
                res.id,
              );
            return {
              ...res,
              id: symbol(res.id),
              ack: c.loseAck ? "lost" : "sent",
            };
          }
          case "run": {
            attempt = null;
            const claimed = await app.runOnce();
            assert(attempt, "worker did not reach host verdict");
            const current = await adminForId(attempt.id);
            if (!attempt.result)
              assert.equal(current.last_error_code, "PERMANENT_ERROR");
            return { kind: "ran", claimed, ...attempt, status: current.status };
          }
          case "requeue": {
            const row = await admin.requeue({
              id: ids.get(c.id),
              expectedVersion: String(c.version),
              actor: c.actor,
              reason: c.reason,
            });
            return { kind: "requeued", id: symbol(row.id), status: row.status };
          }
          case "replay": {
            const requestId = ids.get(c.request);
            const [a] = await prisma.$queryRawUnsafe(
              "SELECT spec,available,issuance FROM authority LEFT JOIN approvals ON tenant=$1 AND request=$2::uuid",
              c.tenant,
              requestId,
            );
            if (!a.available || !a.spec) return { kind: "manual" };
            if (
              a.issuance !== c.grant ||
              a.spec.grant !== c.grant ||
              a.spec.parent !== c.parent ||
              a.spec.actor !== c.actor
            )
              return { kind: "denied" };
            const res = await admin.replay({
              id: ids.get(c.parent),
              expectedVersion: String(c.version),
              requestId,
              actor: c.actor,
              reason: c.reason,
              targetConsumer: c.consumer,
            });
            if (c.lose) return { kind: "lost" };
            return {
              kind: res.kind,
              id: res.record.id,
              status: res.record.status,
            };
          }
          case "purge":
            return {
              kind: "purged",
              count: await admin.purgeCompletedPayload({
                before: new Date("2100-01-01"),
              }),
            };
          default:
            throw Error(c.op);
        }
      } catch (error) {
        if (
          [
            "InboxStateConflictError",
            "InboxReplayConflictError",
            "InboxConflictError",
          ].includes(error.name)
        )
          return { kind: error.name };
        throw error;
      }
    }
    async function adminForId(label) {
      return (
        await observer.query(
          "SELECT status,last_error_code FROM nestarc_inbox WHERE id=$1",
          [ids.get(label)],
        )
      ).rows[0];
    }
    try {
      for (const [index, c] of commands.entries()) {
        command = c;
        const reply = await call(c);
        const changes = await rows("SELECT * FROM changes ORDER BY seq");
        for (const change of changes) {
          if (change.op === "replay" && !symbols.has(change.receipt))
            bind(ids.has("C1") ? "C2" : "C1", change.receipt);
        }
        if (c.op === "replay" && reply.id) reply.id = symbol(reply.id);
        const commits = changes.map((r) => ({
          op: r.op,
          id: symbol(r.receipt),
          version: r.version,
          request: symbol(r.request),
        }));
        const [{ issuance: grant, available }] = await rows(
          "SELECT * FROM authority",
        );
        const approvals = (
          await rows("SELECT spec FROM approvals ORDER BY seq")
        ).map((r) => r.spec);
        const inbox = (
          await rows(
            "SELECT i.* FROM nestarc_inbox i LEFT JOIN changes c ON i.id=c.receipt AND c.op!='requeue' ORDER BY c.seq",
          )
        ).map((r) => {
          const parent = symbol(r.replay_of),
            request = symbol(r.replay_request_id);
          if (parent)
            assert.equal(
              r.message_id,
              "replay:" + r.replay_of + ":" + r.replay_request_id,
            );
          assert.equal(r.scope_kind, "tenant");
          assert.equal(r.status === "COMPLETED", r.completed_at !== null);
          if (parent) assert(r.replayed_at);
          return {
            id: symbol(r.id),
            tenant: r.scope_id,
            source: r.source,
            consumer: r.consumer,
            message: parent ? "replay:" + parent + ":" + request : r.message_id,
            trace: r.headers.traceparent,
            fingerprint: r.fingerprint,
            payload: r.payload,
            parent,
            request,
            sourceVersion:
              r.replay_source_version === null
                ? null
                : Number(r.replay_source_version),
            actor: r.replay_actor,
            reason: r.replay_reason,
            status: r.status,
            version: Number(r.row_version),
            token: Number(r.claim_token),
            attempts: r.attempt_count,
            cycle: r.cycle_attempt_count,
            requeues: r.requeue_count,
            purged: r.payload_purged,
            lease: r.lease_expires_at !== null,
          };
        });
        observed.push({
          id,
          policy,
          step: index + 1,
          command: c,
          reply,
          inbox,
          operations: { grant, available, approvals, commits },
          effects: await effects(observer),
        });
      }
    } catch (error) {
      console.error({ id, policy, command, previous: observed.at(-1) });
      throw error;
    } finally {
      await app.close();
    }
  }
});
writeFileSync(
  process.argv[2] ?? new URL("./observed.jsonl", import.meta.url),
  observed.map(encode).join("\n") + "\n",
);
console.log(inputs.length, observed.length);
