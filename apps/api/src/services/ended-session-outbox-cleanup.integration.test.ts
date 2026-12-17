import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import { DEFAULT_SLA_WEEKLY_SCHEDULE } from "@wateaminbox/shared";
import { type Kysely, sql } from "kysely";
import {
  deleteEndedSessionOutboxRows,
  findEndedSessionOutboxCandidates,
  runEndedSessionOutboxCleanupCycle,
} from "./ended-session-outbox-cleanup.service.js";
import {
  clearTenantConnection,
  createTenantSchema,
  getSchemaName,
  getTenantConnection,
  type TenantDatabase,
} from "./tenant.service.js";

/**
 * The sweep is pure SQL over a table every tenant shares, so it is pinned
 * against a real tenant schema: which sessions lose their rows and which -
 * unended, recently ended, live with retained history markers, or another
 * tenant's - must keep them.
 */
const integrationTest =
  process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

const companyId = crypto.randomUUID();
const otherCompanyId = crypto.randomUUID();
const userId = crypto.randomUUID();
let tenantDb: Kysely<TenantDatabase>;
const seededSessions: string[] = [];

const LONG_AGO = new Date(Date.now() - 2 * 60 * 60_000);
const JUST_NOW = new Date(Date.now() - 60_000);

async function createCompany(id: string): Promise<void> {
  await db
    .insertInto("companies")
    .values({
      id,
      name: "Ended session outbox sweep test",
      schema_name: getSchemaName(id),
      status: "active",
    })
    .execute();
  await db
    .insertInto("sla_policies")
    .values({
      company_id: id,
      target_minutes: 60,
      direct_resolution_target_minutes: 480,
      group_response_target_minutes: 120,
      group_resolution_target_minutes: 960,
      timezone: "UTC",
      weekly_schedule: JSON.stringify(DEFAULT_SLA_WEEKLY_SCHEDULE),
      exceptions: JSON.stringify([]),
      effective_from: new Date("1970-01-01T00:00:00Z"),
      created_by: userId,
    })
    .execute();
  await createTenantSchema(id);
}

async function seedSession(input: {
  status: "connected" | "disconnected" | "ended";
  endedAt: Date | null;
}): Promise<string> {
  const connectionId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  await tenantDb
    .insertInto("whatsapp_connections")
    .values({
      id: connectionId,
      status: input.status === "connected" ? "connected" : "disconnected",
      connected_by: userId,
    })
    .execute();
  await tenantDb
    .insertInto("whatsapp_connection_sessions")
    .values({
      id: sessionId,
      whatsapp_connection_id: connectionId,
      status: input.status,
      created_by: userId,
      started_at: LONG_AGO,
      connected_at: LONG_AGO,
      ended_at: input.endedAt,
      end_reason: input.endedAt ? "connection admission rejected" : null,
    })
    .execute();
  seededSessions.push(sessionId);
  return sessionId;
}

async function addOutbox(
  sessionId: string,
  type: string,
  options: { published?: boolean; company?: string } = {},
): Promise<void> {
  const company = options.company ?? companyId;
  await sql`INSERT INTO whatsapp_sessions.worker_event_outbox
      (connection_id, event_id, subject, payload, published_at)
    VALUES (${sessionId}::uuid, gen_random_uuid(),
      ${`WHATSAPP.events.${company}.${sessionId}.${type}`},
      ${Buffer.from("{}")}, ${options.published ? sql`now()` : sql`NULL`})`.execute(
    db,
  );
  if (!seededSessions.includes(sessionId)) seededSessions.push(sessionId);
}

async function outboxCount(sessionId: string): Promise<number> {
  const result = await sql<{ n: number }>`SELECT count(*)::int AS n
    FROM whatsapp_sessions.worker_event_outbox
    WHERE connection_id = ${sessionId}::uuid`.execute(db);
  return result.rows[0].n;
}

beforeAll(async () => {
  if (process.env.RUN_DB_INTEGRATION !== "1") return;
  await db
    .insertInto("users")
    .values({
      id: userId,
      email: `outbox-sweep-${userId}@example.com`,
      password_hash: "x",
    })
    .execute();
  await createCompany(companyId);
  await createCompany(otherCompanyId);
  tenantDb = getTenantConnection(companyId);
});

afterAll(async () => {
  if (process.env.RUN_DB_INTEGRATION !== "1") return;
  await sql`DELETE FROM whatsapp_sessions.worker_event_outbox
    WHERE connection_id = ANY(${seededSessions}::uuid[])`.execute(db);
  await sql`DELETE FROM public.worker_registry
    WHERE connection_id = ANY(${seededSessions}::uuid[])`.execute(db);
  for (const id of [companyId, otherCompanyId]) {
    await clearTenantConnection(id);
    await sql
      .raw(`DROP SCHEMA IF EXISTS "${getSchemaName(id)}" CASCADE`)
      .execute(db);
    await db.deleteFrom("sla_policies").where("company_id", "=", id).execute();
    await db.deleteFrom("companies").where("id", "=", id).execute();
  }
  await db.deleteFrom("users").where("id", "=", userId).execute();
});

describe("ended pairing session outbox sweep", () => {
  integrationTest(
    "deletes only rows of sessions ended past the grace period",
    async () => {
      // The production shape: a row written two seconds after the session
      // ended for a rejected admission, after PurgeSession had already run.
      const endedLongAgo = await seedSession({
        status: "ended",
        endedAt: LONG_AGO,
      });
      await addOutbox(endedLongAgo, "history_contact");
      // A retained (published) history row of a dead session is just as dead.
      await addOutbox(endedLongAgo, "history_message", { published: true });

      // The worker may still be exiting: inside the grace period.
      const endedRecently = await seedSession({
        status: "ended",
        endedAt: JUST_NOW,
      });
      await addOutbox(endedRecently, "receipt");

      // Disconnected but resumable: its worker flushes the row on resume.
      const disconnected = await seedSession({
        status: "disconnected",
        endedAt: null,
      });
      await addOutbox(disconnected, "receipt");

      // A live session holding history markers behind an unapplied row.
      const live = await seedSession({ status: "connected", endedAt: null });
      await addOutbox(live, "history_contact", { published: true });
      await addOutbox(live, "history_sync_page", { published: true });
      await addOutbox(live, "history_sync_page", { published: true });

      // An ended session that still has a registered worker is not touched
      // until the orchestrator removes it.
      const endedWithWorker = await seedSession({
        status: "ended",
        endedAt: LONG_AGO,
      });
      await addOutbox(endedWithWorker, "message");
      await sql`INSERT INTO public.worker_registry
          (connection_id, company_id, tenant_schema, pid, database_url,
           artifact_normalized)
        VALUES (${endedWithWorker}::uuid, ${companyId}::uuid,
          ${getSchemaName(companyId)}, 0, '', false)`.execute(db);

      // A row whose subject claims another tenant is never resolved against
      // this tenant's sessions, even though the session id matches.
      await addOutbox(endedLongAgo, "receipt", { company: otherCompanyId });

      const candidates = await findEndedSessionOutboxCandidates();
      const mine = candidates.find((c) => c.companyId === companyId);
      expect(mine?.sessionIds.sort()).toEqual(
        [endedLongAgo, endedRecently, disconnected, live].sort(),
      );

      await runEndedSessionOutboxCleanupCycle();

      // Only the two same-tenant rows of the long-ended session went.
      const left = await sql<{ subject: string }>`SELECT subject
        FROM whatsapp_sessions.worker_event_outbox
        WHERE connection_id = ${endedLongAgo}::uuid`.execute(db);
      expect(left.rows.map((row) => row.subject)).toEqual([
        `WHATSAPP.events.${otherCompanyId}.${endedLongAgo}.receipt`,
      ]);
      expect(await outboxCount(endedRecently)).toBe(1);
      expect(await outboxCount(disconnected)).toBe(1);
      expect(await outboxCount(live)).toBe(3);
      expect(await outboxCount(endedWithWorker)).toBe(1);

      // Once the grace period has passed, the recently ended one goes too.
      expect(
        await deleteEndedSessionOutboxRows(companyId, [endedRecently], {
          graceMs: 0,
        }),
      ).toBe(1);
      expect(await outboxCount(endedRecently)).toBe(0);
      // A second pass is a no-op.
      expect(
        await deleteEndedSessionOutboxRows(companyId, [
          endedLongAgo,
          disconnected,
          live,
        ]),
      ).toBe(0);
    },
  );

  integrationTest("drains a backlog in bounded batches", async () => {
    const ended = await seedSession({ status: "ended", endedAt: LONG_AGO });
    for (let i = 0; i < 7; i++) await addOutbox(ended, "receipt");
    // Two batches of three this call; one row waits for the next tick.
    expect(
      await deleteEndedSessionOutboxRows(companyId, [ended], {
        batchSize: 3,
        maxBatches: 2,
      }),
    ).toBe(6);
    expect(await outboxCount(ended)).toBe(1);
    expect(
      await deleteEndedSessionOutboxRows(companyId, [ended], { batchSize: 3 }),
    ).toBe(1);
    expect(await outboxCount(ended)).toBe(0);
  });

  integrationTest(
    "a batch boundary never leaves a history marker unblocked",
    async () => {
      const ended = await seedSession({ status: "ended", endedAt: LONG_AGO });
      await addOutbox(ended, "history_message", { published: true });
      await addOutbox(ended, "history_contact", { published: true });
      await addOutbox(ended, "history_sync_page", { published: true });
      // One row per call: the marker (newest) must be the first to go.
      expect(
        await deleteEndedSessionOutboxRows(companyId, [ended], {
          batchSize: 1,
          maxBatches: 1,
        }),
      ).toBe(1);
      const left = await sql<{ type: string }>`SELECT
          split_part(subject, '.', 5) AS type
        FROM whatsapp_sessions.worker_event_outbox
        WHERE connection_id = ${ended}::uuid
        ORDER BY event_order`.execute(db);
      expect(left.rows.map((row) => row.type)).toEqual([
        "history_message",
        "history_contact",
      ]);
    },
  );
});
