import assert from "node:assert/strict";
import { intercept } from "./barrier.mjs";
import { client, service } from "./db.mjs";
import { perform } from "./host.mjs";

const [, , boundary] = process.argv;
assert(process.send && ["before", "after"].includes(boundary));
process.once("disconnect", () => process.exit(1));

const prisma = client();
let written;
const wrapped = intercept(prisma, {
  async [boundary](sql, pid, changed) {
    if (!/UPDATE public\.nestarc_inbox\s+SET status='COMPLETED'/.test(sql))
      return;
    assert(written);
    if (boundary === "after") assert.equal(changed, 1);
    process.send({ boundary, pid, written });
    // The parent kills the process with the real transaction still open.
    await new Promise(() => {});
  },
});
const app = service(wrapped, async (payload, ctx) => {
  const outcome = await perform(
    ctx.tx,
    "D",
    "old",
    ctx.scope.id,
    payload,
    null,
  );
  assert.equal(outcome.host, "applied");
  written = ctx.inboxId;
});
try {
  await app.runOnce();
  throw Error("Worker returned without process termination");
} finally {
  await app.close();
  await prisma.$disconnect();
}
