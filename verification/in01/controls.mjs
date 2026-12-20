import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { InboxPermanentError } from "@nestarc/inbox";
import { withDatabase, message, service, order } from "./db.mjs";
import { perform, effects } from "./host.mjs";

const cases = [];
await withDatabase(async ({ prisma, observer, reset }) => {
  for (const fault of ["hold", "missing", "unchecked"]) {
    await reset();
    const unchecked = fault === "unchecked";
    let reply;
    const app = service(prisma, async (payload, ctx) => {
      if (ctx.messageId === "M1")
        return void (await perform(ctx.tx, "D", "O", "T", payload, null));
      if (unchecked) {
        const [{ result }] = await ctx.tx.$queryRawUnsafe(
          "SELECT result FROM in01_receipts",
        );
        await ctx.tx.$executeRawUnsafe(
          "INSERT INTO in01_completed(id,host,result) VALUES ('M2','recovered',$1)",
          result,
        );
        reply = { host: "recovered", result };
      } else if (fault === "missing") {
        reply = await perform(ctx.tx, "D", "M2", "T", payload, null);
      } else reply = { host: "manual", result: null };
      if (!reply.result) throw new InboxPermanentError();
    });
    try {
      await app.accept(message());
      assert.equal(await app.runOnce(), 1);
      await app.accept(
        message("M2", "ship", unchecked ? { ...order, content: "h2" } : order),
      );
      if (fault === "missing")
        await observer.query("UPDATE in01_receipts SET result=NULL");
      const before = await effects(observer);
      assert.equal(await app.runOnce(), 1);
      assert(reply);
      const {
        rows: [{ status }],
      } = await observer.query(
        "SELECT status FROM nestarc_inbox WHERE message_id='M2'",
      );
      cases.push({
        fault,
        id: unchecked ? "05" : "04",
        before,
        reply: { ...reply, status },
        effects: await effects(observer),
      });
    } finally {
      await app.close();
    }
  }
});
writeFileSync(
  new URL("./controls.json", import.meta.url),
  JSON.stringify(cases, null, 2) + "\n",
);
