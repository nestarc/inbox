import { spawn } from "node:child_process";
import { requireTestDatabase } from "../../test/prisma/fixture-guard.ts";
const url = requireTestDatabase();
const child = spawn(
  process.execPath,
  [
    "scripts/with-test-db.mjs",
    process.execPath,
    "verification/in01/workflow.mjs",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      IN01_SENDER_URL: url,
      IN01_SENDER_NAME: process.env.INBOX_TEST_DATABASE_NAME,
    },
  },
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => child.kill(signal));
child.once("exit", (code) => (process.exitCode = code ?? 1));
