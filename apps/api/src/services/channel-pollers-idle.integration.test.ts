import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  db,
  getTenantSchemaName,
  reconcileChannelSpineConcurrentIndexes,
} from "@wateaminbox/database";
import { DEFAULT_SLA_WEEKLY_SCHEDULE } from "@wateaminbox/shared";
import { sql } from "kysely";
import pg from "pg";
import { dispatchNextChannelAttachmentFetch } from "./channel-attachment-fetch.service.js";
import { dispatchNextChannelEventRetry } from "./channel-event-retry.service.js";
import { runChannelMessageDeliveryLane } from "./channel-message-delivery.service.js";
import { dispatchNextChannelOutbound } from "./channel-outbound.service.js";
import {
  listChannelPollingCompanies,
  PROBE_FAILED,
  probeTenantQueueDue,
  tenantTable,
} from "./channel-polling-companies.js";
import {
  forgetChannelSpineTenantReadiness,
  isChannelSpineTenantReady,
} from "./channel-spine-readiness.service.js";
import {
  clearTenantConnection,
  createTenantSchema,
  getTenantConnection,
} from "./tenant.service.js";

const integrationTest =
  process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

/**
 * Idle cost of the channel pollers. Three neutral workspaces with valid
 * spine indexes and empty queues: the shape production has 53 of.
 */
const WORKSPACES = 3;
const userId = crypto.randomUUID();
const ids: string[] = Array.from({ length: WORKSPACES }, () =>
  crypto.randomUUID(),
).sort();
let ready = false;

async function createWorkspace(id: string): Promise<void> {
  await db
    .insertInto("companies")
    .values({
      id,
      name: "Idle pollers",
      schema_name: getTenantSchemaName(id),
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
  await db
    .insertInto("channel_spine_workspace_flags")
    .values({
      company_id: id,
      write_authority: "neutral",
      write_authority_revision: "test",
      enabled_providers: sql<
        string[]
      >`ARRAY['telegram_bot','external_gateway']::text[]`,
      provider_enable_revision: "test",
      revision: "1",
      created_by: userId,
      updated_by: userId,
    })
    .execute();
  await createTenantSchema(id);
  await reconcileChannelSpineConcurrentIndexes(db, getTenantSchemaName(id));
}

async function dropWorkspace(id: string): Promise<void> {
  await clearTenantConnection(id);
  await sql
    .raw(`DROP SCHEMA IF EXISTS "${getTenantSchemaName(id)}" CASCADE`)
    .execute(db);
  await db
    .deleteFrom("channel_spine_workspace_flags")
    .where("company_id", "=", id)
    .execute();
  await db.deleteFrom("sla_policies").where("company_id", "=", id).execute();
  await db.deleteFrom("companies").where("id", "=", id).execute();
}

/** Count statements sent through every node-postgres client while `run` runs. */
async function countQueries(run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    seen.push(typeof first === "string" ? first : (first?.text ?? "?"));
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    await run();
  } finally {
    pg.Client.prototype.query = original;
  }
  return seen;
}

describe("channel pollers while idle", () => {
  beforeAll(async () => {
    if (process.env.RUN_DB_INTEGRATION !== "1") return;
    await db
      .insertInto("users")
      .values({
        id: userId,
        email: `idle-pollers-${userId}@example.com`,
        password_hash: "test-only",
      })
      .execute();
    for (const id of ids) await createWorkspace(id);
    ready = true;
  }, 300_000);

  afterAll(async () => {
    if (process.env.RUN_DB_INTEGRATION !== "1") return;
    for (const id of ids) await dropWorkspace(id);
    await db.deleteFrom("users").where("id", "=", userId).execute();
  }, 120_000);

  integrationTest(
    "the candidate list carries each workspace's validated authority",
    async () => {
      expect(ready).toBe(true);
      const mine = (await listChannelPollingCompanies()).filter(({ id }) =>
        ids.includes(id),
      );
      expect(mine.map(({ id }) => id)).toEqual(ids);
      for (const { authority } of mine) {
        expect(authority.source).toBe("configured");
        expect(authority.writeAuthority).toBe("neutral");
        expect(authority.enabledProviders).toEqual([
          "telegram_bot",
          "external_gateway",
        ]);
      }
    },
  );

  integrationTest(
    "readiness caches a positive answer only, and forgets it on demand",
    async () => {
      const id = ids[1]!;
      const tenantDb = getTenantConnection(id);
      forgetChannelSpineTenantReadiness(id);
      const first = await countQueries(() =>
        isChannelSpineTenantReady(tenantDb, id),
      );
      expect(first).toHaveLength(1);
      const cached = await countQueries(async () => {
        expect(await isChannelSpineTenantReady(tenantDb, id)).toBe(true);
      });
      expect(cached).toHaveLength(0);

      // A missing schema is "not ready" (not an error) and is never cached.
      const missing: string = crypto.randomUUID();
      const notReady = await countQueries(async () => {
        expect(
          await isChannelSpineTenantReady(
            getTenantConnection(missing),
            missing,
          ),
        ).toBe(false);
        expect(
          await isChannelSpineTenantReady(
            getTenantConnection(missing),
            missing,
          ),
        ).toBe(false);
      });
      expect(notReady).toHaveLength(2);

      // Dropping the schema's connection handle forgets the cached answer.
      await clearTenantConnection(id);
      const after = await countQueries(() =>
        isChannelSpineTenantReady(getTenantConnection(id), id),
      );
      expect(after).toHaveLength(1);
    },
  );

  integrationTest(
    "readiness turns false once an index is gone and the cache is forgotten",
    async () => {
      const id = ids[2]!;
      const schema = getTenantSchemaName(id);
      expect(await isChannelSpineTenantReady(getTenantConnection(id), id)).toBe(
        true,
      );
      await sql.raw(`DROP INDEX "${schema}"."ma_fetch_due_idx"`).execute(db);
      try {
        forgetChannelSpineTenantReadiness(id);
        expect(
          await isChannelSpineTenantReady(getTenantConnection(id), id),
        ).toBe(false);
        // Still not ready on the next call: negatives are re-checked.
        expect(
          await isChannelSpineTenantReady(getTenantConnection(id), id),
        ).toBe(false);
      } finally {
        await reconcileChannelSpineConcurrentIndexes(db, schema);
      }
      expect(await isChannelSpineTenantReady(getTenantConnection(id), id)).toBe(
        true,
      );
    },
  );

  integrationTest(
    "the probe reports empty, due, future and failed workspaces",
    async () => {
      const [empty, due, future] = ids as [string, string, string];
      const reference = new Date();
      const accountId = crypto.randomUUID();
      const insert = async (id: string, nextAttemptAt: Date) => {
        await getTenantConnection(id)
          .insertInto("channel_accounts")
          .values({
            id: accountId,
            channel: "telegram",
            provider: "telegram_bot",
            display_name: "Probe",
            external_account_id: `probe-${accountId}`,
            external_scope_id: "telegram",
            status: "disconnected",
          })
          .execute();
        await getTenantConnection(id)
          .insertInto("channel_event_inbox")
          .values({
            channel_account_id: accountId,
            external_event_scope: "telegram_bot",
            external_event_id: crypto.randomUUID(),
            kind: "message.upsert",
            payload_digest: "0".repeat(64),
            normalized_event: {},
            last_error_code: null,
            applied_at: null,
            next_attempt_at: nextAttemptAt,
          })
          .execute();
      };
      await insert(due, new Date(reference.getTime() - 1_000));
      await insert(future, new Date(reference.getTime() + 60_000));
      const missing: string = crypto.randomUUID();
      try {
        const probe = await probeTenantQueueDue(
          [empty, due, future, missing],
          (schema) =>
            sql`SELECT min(next_attempt_at) FROM ${tenantTable(schema, "channel_event_inbox")} WHERE status = 'pending'`,
          reference,
        );
        expect(probe.get(empty)).toBeNull();
        expect(probe.get(due)).toBeLessThanOrEqual(0);
        expect(probe.get(future)).toBeGreaterThan(59_000);
        expect(probe.get(future)).toBeLessThanOrEqual(60_000);
        // A schema without the table fails its own probe only, and is
        // reported due so its dispatcher runs the path it always ran.
        expect(probe.get(missing)).toBe(PROBE_FAILED);
      } finally {
        for (const id of [due, future]) {
          await getTenantConnection(id)
            .deleteFrom("channel_event_inbox")
            .where("channel_account_id", "=", accountId)
            .execute();
          await getTenantConnection(id)
            .deleteFrom("channel_accounts")
            .where("id", "=", accountId)
            .execute();
        }
      }
    },
  );

  integrationTest(
    "an idle pass costs a fixed number of statements, not one set per workspace",
    async () => {
      const pass = async () => {
        await dispatchNextChannelOutbound();
        await dispatchNextChannelEventRetry();
        await dispatchNextChannelAttachmentFetch();
        await runChannelMessageDeliveryLane("realtime");
        await runChannelMessageDeliveryLane("push");
      };
      // Other suites may leave active workspaces behind in a shared database,
      // so measure only that the cost does not grow with this fixture.
      const queries = await countQueries(pass);
      const perPoller = {
        outbound: 2,
        eventRetry: 2,
        attachmentFetch: 2,
        delivery: 2,
      };
      expect(queries.length).toBe(
        perPoller.outbound +
          perPoller.eventRetry +
          perPoller.attachmentFetch +
          perPoller.delivery,
      );
      // No catalog readiness lookups and no per-workspace flag reads.
      expect(queries.some((text) => text.includes("pg_class"))).toBe(false);
      expect(
        queries.filter((text) =>
          text.includes('from "channel_spine_workspace_flags" where'),
        ),
      ).toHaveLength(0);
    },
  );
});
