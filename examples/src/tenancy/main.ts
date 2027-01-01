import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import {
  TenancyContext,
  TenancyModule,
  TenancyService,
} from "@nestarc/tenancy";
import {
  InboxModule,
  InboxService,
  createInboxTenancyContext,
  type InboxHandler,
  type InboxScope,
} from "@nestarc/inbox";
import { PrismaClient, Prisma } from "../generated/prisma/client";
import { exampleDatabaseUrl } from "../common";

type Payload = { targetTenant: string };
const consumer = "example.tenancy.v1";
const eventType = "example.tenant-work";

async function main() {
  // This credential is only the isolated fixture's schema administrator. Business
  // handlers use the separate role below, which cannot bypass RLS or own tables.
  const admin = new Pool({ connectionString: exampleDatabaseUrl(), max: 2 });
  const role = `inbox_example_${randomBytes(8).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  let roleCreated = false;
  let prisma: PrismaClient | undefined;
  let app:
    | Awaited<ReturnType<typeof NestFactory.createApplicationContext>>
    | undefined;
  try {
    await admin.query(
      await readFile(resolve(__dirname, "../../sql/tenancy.sql"), "utf8"),
    );
    // Identifiers and credentials here consist exclusively of generated hex.
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
    roleCreated = true;
    await admin.query(`
      GRANT USAGE ON SCHEMA public TO ${role};
      GRANT SELECT ON public.nestarc_inbox_schema TO ${role};
      GRANT SELECT, INSERT, UPDATE ON public.nestarc_inbox TO ${role};
      GRANT SELECT, INSERT, UPDATE ON public.example_tenancy_records TO ${role};
      GRANT SELECT, INSERT ON public.example_tenancy_shared TO ${role};
    `);
    const appUrl = new URL(exampleDatabaseUrl());
    appUrl.username = role;
    appUrl.password = password;
    const client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl.toString(), max: 1 }),
    });
    prisma = client;
    const tenancyModule = TenancyModule.forRoot({
      tenantExtractor: "x-tenant-id",
    });
    const legacyContext = process.argv.includes("--legacy-context");
    let stagedBeforeRejection: string | undefined;
    let rejectedWriteError: unknown;

    @Module({
      imports: [
        tenancyModule,
        InboxModule.forRootAsync({
          imports: [tenancyModule],
          inject: legacyContext
            ? [TenancyService]
            : [TenancyService, TenancyContext],
          useFactory: (tenancy: TenancyService, injected?: TenancyContext) => {
            // Only the 0.16.x compatibility run needs a separate context.
            // It shares the package's async-local storage with the service.
            const context = legacyContext ? new TenancyContext() : injected;
            assert.ok(context instanceof TenancyContext);
            const handler: InboxHandler<Payload, Prisma.TransactionClient> = {
              consumer,
              eventType,
              schemaVersion: 1,
              async handle(payload, ctx) {
                if (ctx.scope.kind === "global") {
                  assert.equal(tenancy.getCurrentTenant(), null);
                  assert.deepEqual(
                    await ctx.tx.$queryRawUnsafe(
                      "SELECT * FROM public.example_tenancy_records",
                    ),
                    [],
                  );
                  await ctx.tx.$executeRawUnsafe(
                    "INSERT INTO public.example_tenancy_shared VALUES ($1::uuid, $2::uuid)",
                    randomUUID(),
                    ctx.inboxId,
                  );
                  return;
                }
                assert.equal(tenancy.getCurrentTenantOrThrow(), ctx.scope.id);
                const tenantId = ctx.scope.id;
                const inserted = await ctx.tx.$executeRawUnsafe(
                  "INSERT INTO public.example_tenancy_records VALUES ($1::uuid, $2, $3::uuid, 'handled')",
                  randomUUID(),
                  tenantId,
                  ctx.inboxId,
                );
                assert.equal(inserted, 1);
                const rows = await ctx.tx.$queryRawUnsafe<
                  Array<{ tenant_id: string }>
                >("SELECT tenant_id FROM public.example_tenancy_records");
                assert.ok(rows.length > 0);
                assert.ok(rows.every((row) => row.tenant_id === tenantId));
                // The forged fixture must trigger WITH CHECK and roll back
                // the successful write above in the same transaction.
                if (payload.targetTenant !== tenantId) {
                  stagedBeforeRejection = ctx.inboxId;
                  try {
                    await ctx.tx.$executeRawUnsafe(
                      "INSERT INTO public.example_tenancy_records VALUES ($1::uuid, $2, $3::uuid, 'forged')",
                      randomUUID(),
                      payload.targetTenant,
                      ctx.inboxId,
                    );
                  } catch (error) {
                    rejectedWriteError = error;
                    throw error;
                  }
                }
              },
            };
            return {
              prisma: client,
              handlers: [handler],
              handlerContext: createInboxTenancyContext({
                context,
                tenancy,
                global: "shared",
              }),
              worker: { enabled: false, concurrency: 1, maxAttempts: 1 },
            };
          },
        }),
      ],
    })
    class AppModule {}
    app = await NestFactory.createApplicationContext(AppModule, {
      logger: ["error", "warn"],
      abortOnError: false,
    });
    const inbox = app.get(InboxService);
    const tenancy = app.get(TenancyService);
    const runId = randomUUID();
    const tenantA = `${runId}-a`;
    const tenantB = `${runId}-b`;
    const accept = (scope: InboxScope, targetTenant: string) =>
      inbox.accept({
        scope,
        source: "trusted-fixture-route",
        consumer,
        messageId: randomUUID(),
        eventType,
        schemaVersion: 1,
        payload: { targetTenant },
      });
    // Scope comes from trusted routing. A producer payload cannot choose its scope.
    const accepted = await Promise.all([
      accept({ kind: "tenant", id: tenantA }, tenantA),
      accept({ kind: "tenant", id: tenantB }, tenantB),
      accept({ kind: "tenant", id: tenantA }, tenantB),
      accept({ kind: "global" }, ""),
    ]);
    for (let i = 0; i < accepted.length; i++) {
      assert.equal(await inbox.runOnce(), 1);
      // Reuse the single connection immediately after each commit or rollback.
      assert.equal(tenancy.getCurrentTenant(), null);
      const [setting] = await client.$queryRawUnsafe<
        Array<{ tenant: string | null }>
      >(
        "SELECT NULLIF(current_setting('app.current_tenant', true), '') AS tenant",
      );
      assert.equal(setting.tenant, null);
    }
    const results = await Promise.all(
      accepted.map(async (receipt) => {
        const result = await admin.query<{ status: string }>(
          "SELECT status FROM public.nestarc_inbox WHERE id=$1",
          [receipt.id],
        );
        return result.rows[0].status;
      }),
    );
    assert.deepEqual(results, ["COMPLETED", "COMPLETED", "DEAD", "COMPLETED"]);
    assert.equal(stagedBeforeRejection, accepted[2].id);
    // A DEAD record alone could also reflect an unrelated database failure.
    assert.ok(
      rejectedWriteError instanceof Prisma.PrismaClientKnownRequestError,
    );
    assert.equal(rejectedWriteError.code, "P2010");
    const adapterError = rejectedWriteError.meta?.driverAdapterError;
    assert.ok(adapterError instanceof Error);
    assert.partialDeepStrictEqual(adapterError.cause, {
      originalCode: "42501",
    });
    const rejected = await admin.query(
      "SELECT * FROM public.example_tenancy_records WHERE inbox_id=$1",
      [accepted[2].id],
    );
    assert.equal(rejected.rowCount, 0);
    const shared = await admin.query(
      "SELECT 1 FROM public.example_tenancy_shared WHERE inbox_id=$1",
      [accepted[3].id],
    );
    assert.equal(shared.rowCount, 1);
    const [permissions] = await client.$queryRawUnsafe<
      Array<{ rolsuper: boolean; rolbypassrls: boolean }>
    >("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user");
    assert.equal(permissions.rolsuper, false);
    assert.equal(permissions.rolbypassrls, false);
    console.log(
      JSON.stringify({
        contextMode: legacyContext ? "constructor" : "injected",
        tenantsCompleted: 2,
        crossTenantWrite: "rejected",
        priorWriteRolledBack: true,
        globalShared: "completed",
        contextAfterProcessing: null,
      }),
    );
  } finally {
    try {
      await app?.close();
    } finally {
      try {
        await prisma?.$disconnect();
      } finally {
        try {
          if (roleCreated)
            await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
        } finally {
          await admin.end();
        }
      }
    }
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
