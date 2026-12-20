import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../test/prisma/generated/index.js";
import { requireTestDatabase } from "../../test/prisma/fixture-guard.ts";
import { InboxService } from "@nestarc/inbox";
import { hostSql, resetHostSql } from "./host.mjs";
const require = createRequire(import.meta.url);
export const connectionString = requireTestDatabase();
export const sql = readFileSync(
  require.resolve("@nestarc/inbox/sql/create-inbox-table.sql"),
  "utf8",
);
export const order = { action: "X", order: 1, content: "h1" };
export function message(
  messageId = "M1",
  consumer = "ship",
  payload = order,
  tenant = "T",
) {
  return {
    scope: { kind: "tenant", id: tenant },
    source: "orders",
    messageId,
    consumer,
    payload,
    eventType: "order",
    schemaVersion: 1,
  };
}
export function request(
  row,
  requestId = randomUUID(),
  targetConsumer = "rebuild",
) {
  return {
    id: row.id,
    expectedVersion: row.rowVersion,
    actor: "ops",
    reason: "restore",
    requestId,
    targetConsumer,
  };
}
export function client() {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString, max: 6 }),
  });
}
export function service(prisma, handle, options = {}) {
  const handlers = ["ship", "rebuild", "projection"].map((consumer) => ({
    consumer,
    eventType: "order",
    schemaVersion: 1,
    handle,
  }));
  return new InboxService({
    prisma,
    handlers,
    worker: { concurrency: 1 },
    ...options,
  });
}
export async function withDatabase(work) {
  const observer = new pg.Client({ connectionString });
  const prisma = client();
  await observer.connect();
  try {
    const {
      rows: [info],
    } = await observer.query(
      "select current_database() as db,current_user as usr,pg_backend_pid() pid,version() as version",
    );
    assert.equal(info.db, process.env.INBOX_TEST_DATABASE_NAME);
    assert.equal(info.usr, "inbox_test");
    assert.notEqual(
      info.pid,
      (await prisma.$queryRawUnsafe("select pg_backend_pid() pid"))[0].pid,
    );
    console.log(info.version, process.version);
    await observer.query(sql);
    await observer.query(hostSql);
    const reset = async () => {
      await observer.query("TRUNCATE nestarc_inbox");
      await observer.query(resetHostSql);
    };
    await work({ prisma, observer, reset });
  } finally {
    await Promise.all([prisma.$disconnect(), observer.end()]);
  }
}
