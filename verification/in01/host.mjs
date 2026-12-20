import { createHash } from "node:crypto";

// Only the protection table participates in deduplication. The other three
// are independent witnesses and must allow even identical duplicate writes.
export const hostSql = `
  CREATE TABLE in01_receipts (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    lock text PRIMARY KEY, h text, result text
  );
  CREATE TABLE in01_applied (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id text NOT NULL, key text NOT NULL, g text, h text NOT NULL, result text NOT NULL
  );
  CREATE TABLE in01_completed (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id text NOT NULL, host text NOT NULL, result text NOT NULL
  );
  CREATE TABLE in01_events (
    seq bigint GENERATED ALWAYS AS IDENTITY,
    id text NOT NULL, result text NOT NULL
  );
`;
export const resetHostSql = `
  TRUNCATE in01_receipts, in01_applied, in01_completed, in01_events RESTART IDENTITY;
`;

// The caller resolves the generation from a trusted approval before entry.
// On manual/conflict the caller must abort the worker transaction.
export async function perform(tx, policy, id, tenant, payload, g) {
  const { action, content, order } = payload;
  if (!["A", "B", "C", "D"].includes(policy)) throw Error("Unknown policy");
  if (
    typeof action !== "string" ||
    typeof content !== "string" ||
    !Number.isSafeInteger(order) ||
    !(g === null || (typeof g === "string" && g))
  ) {
    throw Error("Invalid host input");
  }
  const key = JSON.stringify([
    "tenant",
    tenant,
    action,
    g === null ? "ship" : "rebuild",
  ]);
  const h = createHash("sha256")
    .update("in01\0")
    .update(JSON.stringify({ content, order }))
    .digest("hex");
  let host = "applied";
  let result = `result-${id}`;
  if (policy !== "A") {
    const lock = policy === "D" && g !== null ? JSON.stringify([key, g]) : key;
    const inserted = await tx.$executeRawUnsafe(
      `INSERT INTO in01_receipts(lock,h,result) VALUES ($1,$2,$3)
         ON CONFLICT (lock) DO NOTHING`,
      lock,
      policy === "B" ? null : h,
      policy === "B" ? null : result,
    );
    if (!inserted) {
      // A new READ COMMITTED statement can see a concurrent winner.
      const [winner] = await tx.$queryRawUnsafe(
        "SELECT h,result FROM in01_receipts WHERE lock=$1 FOR SHARE",
        lock,
      );
      if (!winner?.h || !winner.result) return { host: "manual", result: null };
      if (winner.h !== h) return { host: "conflict", result: null };
      host = "recovered";
      result = winner.result;
    }
  }
  if (host === "applied") {
    await tx.$executeRawUnsafe(
      "INSERT INTO in01_applied(id,key,g,h,result) VALUES ($1,$2,$3,$4,$5)",
      id,
      key,
      g,
      h,
      result,
    );
    await tx.$executeRawUnsafe(
      "INSERT INTO in01_events(id,result) VALUES ($1,$2)",
      id,
      result,
    );
  }
  await tx.$executeRawUnsafe(
    "INSERT INTO in01_completed(id,host,result) VALUES ($1,$2,$3)",
    id,
    host,
    result,
  );
  return { host, result };
}

// Read all four logs at a single snapshot. Sequence order matches commit
// order for serial runs. Overlapping transactions need separate observations.
export async function effects(client) {
  const columns = ["applied", "completed", "receipts", "events"].map(
    (
      name,
    ) => `(SELECT COALESCE(jsonb_agg(to_jsonb(t) - 'seq' ORDER BY seq), '[]'::jsonb)
                FROM in01_${name} t) AS ${name}`,
  );
  return (await client.query(`SELECT ${columns.join(", ")}`)).rows[0];
}
