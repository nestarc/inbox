import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { InboxPermanentError, InboxStateConflictError } from "@nestarc/inbox";
import { message, service, withDatabase } from "./db.mjs";
import { perform, effects } from "./host.mjs";

const runs = [];
await withDatabase(async ({ prisma, observer, reset }) => {
  for (const id of ["07", "08"]) {
    await reset();
    const app = service(prisma, async (payload, ctx) => {
      await perform(ctx.tx, "D", "O", ctx.scope.id, payload, null);
      if (ctx.attempt === 1) throw new InboxPermanentError();
    });
    try {
      const original = await app.accept(message());
      assert.equal(await app.runOnce(), 1);
      const admin = app.admin.forTenant("T");
      const args = {
        id: original.id,
        expectedVersion: "3",
        actor: "ops",
        reason: "fixed",
      };
      const state = async () =>
        (
          await observer.query(
            "SELECT status,row_version::int version,claim_token::int token,requeue_count requeues FROM nestarc_inbox",
          )
        ).rows;
      assert.deepEqual(await state(), [
        { status: "DEAD", version: 3, token: 1, requeues: 0 },
      ]);
      await admin.requeue(args); // drop the committed reply
      const committed = await state();
      assert.deepEqual(committed, [
        { status: "PENDING", version: 4, token: 1, requeues: 1 },
      ]);
      assert.equal((await effects(observer)).applied.length, 0);
      await assert.rejects(
        admin.requeue({ ...args, actor: id === "07" ? "ops" : "other" }),
        InboxStateConflictError,
      );
      assert.deepEqual(await state(), committed);
      assert.equal(await app.runOnce(), 1);
      const final = await state();
      assert.deepEqual(final, [
        { status: "COMPLETED", version: 6, token: 2, requeues: 1 },
      ]);
      const log = await effects(observer);
      for (const list of Object.values(log)) assert.equal(list.length, 1);
      runs.push({
        id,
        reply: "lost",
        committed,
        retry: "InboxStateConflictError",
        final,
        log,
      });
    } finally {
      await app.close();
    }
  }
});
console.log(runs.map((r) => r.id));
writeFileSync(
  new URL("./loss.json", import.meta.url),
  JSON.stringify(runs, null, 2) + "\n",
);
