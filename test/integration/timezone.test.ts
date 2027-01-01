import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InboxAdminService } from "../../src/inbox-admin.service";
import {
  consumer,
  createFixture,
  envelope,
  runOptions,
  tenant,
} from "./fixture";

describe.each(["UTC", "Asia/Seoul", "America/New_York"])(
  "PostgreSQL session time zone %s",
  (zone) => {
    let fixture: Awaited<ReturnType<typeof createFixture>>;
    beforeAll(async () => {
      fixture = await createFixture(true, zone);
      const [session] = await fixture.prisma.$queryRawUnsafe<
        { zone: string }[]
      >("SELECT current_setting('TimeZone') AS zone");
      expect(session.zone).toBe(zone);
    });
    beforeEach(async () => fixture.reset());
    afterAll(async () => fixture?.close());

    async function claim() {
      const [record] = await fixture.storage.claim(
        [consumer],
        1,
        "worker",
        5000,
        3,
      );
      return record!;
    }

    // Compare Prisma reads with the actual instants decoded independently by pg.
    async function times(id: string) {
      const { rows } = await fixture.pool.query(
        `SELECT received_at AS "receivedAt", completed_at AS "completedAt",
          next_attempt_at AS "nextAttemptAt", lease_expires_at AS "leaseExpiresAt",
          last_requeue_at AS "lastRequeueAt", replayed_at AS "requestedAt"
         FROM public.nestarc_inbox WHERE id=$1`,
        [id],
      );
      const { requestedAt, ...dates } = rows[0];
      return requestedAt ? { ...dates, replay: { requestedAt } } : dates;
    }

    it.each(["2026-01-14T12:00:00.123Z", "2026-07-14T12:00:00.123Z"])(
      "purges strictly before %s and preserves receipts and other scopes",
      async (iso) => {
        const before = new Date(iso);
        const admin = new InboxAdminService(fixture.storage).forTenant(
          tenant.id,
        );
        const samples = [];
        for (const [deltaMs, scope] of [
          [-3600000, tenant],
          [-1, tenant],
          [0, tenant],
          [1, tenant],
          [3600000, tenant],
          [-3600000, { kind: "tenant", id: "tenant-b" }],
        ] as const) {
          const message = envelope({ scope });
          const { id } = await fixture.storage.accept(message);
          await fixture.storage.run(await claim(), async () => {}, runOptions);
          const completedAt = new Date(before.getTime() + deltaMs);
          await fixture.pool.query(
            `UPDATE public.nestarc_inbox
             SET completed_at=$1::timestamptz, received_at=$1::timestamptz - interval '1 second'
             WHERE id=$2`,
            [completedAt.toISOString(), id],
          );
          samples.push({ id, message, scope, completedAt });
        }
        const pending = await fixture.storage.accept(envelope());
        expect(await admin.purgeCompletedPayload({ before })).toBe(2);
        expect(await admin.purgeCompletedPayload({ before })).toBe(0);
        expect(await admin.get(pending.id)).toMatchObject({
          status: "PENDING",
          payloadPurged: false,
        });
        for (const { id, message, scope, completedAt } of samples) {
          const purged = scope.id === tenant.id && completedAt < before;
          expect(await fixture.storage.get(id, scope)).toMatchObject({
            completedAt,
            payloadPurged: purged,
            payload: purged ? null : message.payload,
            fingerprint: message.fingerprint,
          });
          expect(await fixture.storage.accept(message)).toEqual({
            kind: "duplicate",
            id,
            status: "COMPLETED",
          });
        }
      },
    );

    it("preserves instants across claim, requeue, completion, replay and stats", async () => {
      const { storage } = fixture;
      const admin = new InboxAdminService(storage).forTenant(tenant.id);
      const { id } = await storage.accept(envelope());
      const pending = await times(id);
      expect((await admin.stats()).oldestPendingAt).toEqual(pending.receivedAt);
      expect(await admin.get(id)).toMatchObject(pending);
      const claimed = await claim();
      expect(claimed).toMatchObject(await times(id));
      await storage.fail(
        id,
        claimed.claimToken,
        { code: "ERR", message: "Failed" },
        true,
        0,
        3,
      );
      const requeued = await admin.requeue({
        id,
        expectedVersion: (await admin.get(id))!.rowVersion,
        reason: "Retry",
        actor: "operator",
      });
      expect(requeued).toMatchObject(await times(id));
      await storage.run(await claim(), async () => {}, runOptions);
      const [completed] = (await admin.list()).records;
      expect(completed).toMatchObject(await times(id));
      expect((await admin.stats()).oldestPendingAt).toBeNull();
      const request = {
        id,
        expectedVersion: completed!.rowVersion,
        requestId: randomUUID(),
        targetConsumer: consumer,
        actor: "operator",
        reason: "Rebuild",
      };
      const replay = await admin.replay(request);
      const expected = await times(replay.record.id);
      expect(replay.record).toMatchObject(expected);
      expect((await admin.replay(request)).record).toMatchObject(expected);
      expect(await claim()).toMatchObject(await times(replay.record.id));
    });
  },
);
