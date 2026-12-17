import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  db,
  reconcileChannelSpineConcurrentIndexes,
} from "@wateaminbox/database";
import {
  DEFAULT_SLA_WEEKLY_SCHEDULE,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import { sql } from "kysely";
import {
  CHANNEL_POLLERS,
  registerChannelPoller,
  snapshotChannelPollers,
} from "../../services/channel-poller.js";
import type { DispatchPoller } from "../../services/dispatch-poller.js";
import {
  clearTenantConnection,
  createTenantSchema,
  getSchemaName,
  getTenantConnection,
} from "../../services/tenant.service.js";
import {
  applyNormalizedChannelEvent,
  ChannelEventIdentityCollisionError,
  fireQueuedWakes,
} from "./event-processor.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

/** Stand-in pollers that only count wakes, by registry name. */
let woken: string[] = [];
let restore: () => void = () => {};
beforeEach(() => {
  restore = snapshotChannelPollers();
  woken = [];
  for (const name of Object.values(CHANNEL_POLLERS)) {
    registerChannelPoller(name, {
      wake: () => woken.push(name),
    } as unknown as DispatchPoller);
  }
});
afterEach(() => restore());

describe("post-commit wakes", () => {
  test("fire only for the queues that received a row", () => {
    fireQueuedWakes(new Set());
    expect(woken).toEqual([]);
    fireQueuedWakes(new Set(["deliveryRealtime"]));
    expect(woken).toEqual([CHANNEL_POLLERS.deliveryRealtime]);
    woken = [];
    fireQueuedWakes(new Set(["deliveryPush"]));
    expect(woken).toEqual([CHANNEL_POLLERS.deliveryPush]);
    woken = [];
    fireQueuedWakes(
      new Set(["deliveryRealtime", "deliveryPush", "attachmentFetch"]),
    );
    expect(woken.sort()).toEqual(
      [
        CHANNEL_POLLERS.attachmentFetch,
        CHANNEL_POLLERS.deliveryPush,
        CHANNEL_POLLERS.deliveryRealtime,
      ].sort(),
    );
  });
});

describe("applied events wake what they queued", () => {
  const companyId = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  const schemaName = getSchemaName(companyId);

  beforeAll(async () => {
    if (process.env.RUN_DB_INTEGRATION !== "1") return;
    await db
      .insertInto("companies")
      .values({
        id: companyId,
        name: "Event wakes",
        schema_name: schemaName,
        status: "active",
      })
      .execute();
    await db
      .insertInto("sla_policies")
      .values({
        company_id: companyId,
        target_minutes: 60,
        direct_resolution_target_minutes: 480,
        group_response_target_minutes: 120,
        group_resolution_target_minutes: 960,
        timezone: "UTC",
        weekly_schedule: JSON.stringify(DEFAULT_SLA_WEEKLY_SCHEDULE),
        exceptions: JSON.stringify([]),
        effective_from: new Date("1970-01-01T00:00:00Z"),
      })
      .execute();
    await createTenantSchema(companyId);
    await reconcileChannelSpineConcurrentIndexes(db, schemaName);
    await getTenantConnection(companyId)
      .insertInto("channel_accounts")
      .values({
        id: accountId,
        channel: "telegram",
        provider: "telegram_bot",
        display_name: "Wake bot",
        external_account_id: `wake-${accountId}`,
        external_scope_id: "telegram",
        status: "connected",
        connected_at: new Date(),
      })
      .execute();
  }, 120_000);

  afterAll(async () => {
    if (process.env.RUN_DB_INTEGRATION !== "1") return;
    await clearTenantConnection(companyId);
    await sql.raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).execute(db);
    await db
      .deleteFrom("channel_message_delivery_outbox")
      .where("company_id", "=", companyId)
      .execute();
    await db
      .deleteFrom("sla_policies")
      .where("company_id", "=", companyId)
      .execute();
    await db.deleteFrom("companies").where("id", "=", companyId).execute();
  });

  integration("a plain text message wakes delivery only", async () => {
    const tenantDb = getTenantConnection(companyId);
    const event = message("text-1", "hello");
    expect((await applyNormalizedChannelEvent(tenantDb, event)).outcome).toBe(
      "applied",
    );
    expect(woken.sort()).toEqual(
      [CHANNEL_POLLERS.deliveryPush, CHANNEL_POLLERS.deliveryRealtime].sort(),
    );

    // A duplicate queues nothing and wakes nothing.
    woken = [];
    expect((await applyNormalizedChannelEvent(tenantDb, event)).outcome).toBe(
      "duplicate",
    );
    expect(woken).toEqual([]);

    // A replay that re-applies while the fanout rows are still queued adds
    // no row (ON CONFLICT DO NOTHING), so it wakes nothing either.
    woken = [];
    const replay = { ...event, eventId: "text-1-replay" };
    expect((await applyNormalizedChannelEvent(tenantDb, replay)).outcome).toBe(
      "applied",
    );
    expect(woken).toEqual([]);
  });

  integration(
    "a message with a fetchable attachment also wakes attachment fetch",
    async () => {
      const tenantDb = getTenantConnection(companyId);
      await applyNormalizedChannelEvent(
        tenantDb,
        message("photo-1", "", [
          {
            ordinal: 0,
            kind: "image",
            providerAttachmentId: "file-1",
            status: "pending",
          },
        ]),
      );
      expect(woken).toContain(CHANNEL_POLLERS.attachmentFetch);

      // An attachment already available needs no fetch.
      woken = [];
      await applyNormalizedChannelEvent(
        tenantDb,
        message("photo-2", "", [
          {
            ordinal: 0,
            kind: "image",
            storageUri: "s3://bucket/key",
            status: "available",
          },
        ]),
      );
      expect(woken).not.toContain(CHANNEL_POLLERS.attachmentFetch);
    },
  );

  integration(
    "a recorded failure does not wake event retry: it is scheduled ahead",
    async () => {
      const tenantDb = getTenantConnection(companyId);
      await applyNormalizedChannelEvent(tenantDb, message("collide", "one"));
      woken = [];
      await expect(
        applyNormalizedChannelEvent(tenantDb, message("collide", "two")),
      ).rejects.toBeInstanceOf(ChannelEventIdentityCollisionError);
      expect(woken).toEqual([]);

      // A retryable failure is rescheduled at least 5 s ahead before throwing.
      const orphan: NormalizedChannelEvent = {
        ...message("orphan", ""),
        eventId: "orphan-attachment",
        kind: "attachment.available",
        payload: {
          messageExternalId: "missing-message",
          messageIdentityScope: "telegram:chat-wake",
          attachment: { ordinal: 0, kind: "image", status: "available" },
        },
      } as NormalizedChannelEvent;
      await expect(
        applyNormalizedChannelEvent(tenantDb, orphan),
      ).rejects.toThrow("message_dependency_missing");
      expect(woken).toEqual([]);
      const pending = await tenantDb
        .selectFrom("channel_event_inbox")
        .select(
          sql<number>`EXTRACT(EPOCH FROM next_attempt_at - now())`.as("ahead"),
        )
        .where("external_event_id", "=", "orphan-attachment")
        .executeTakeFirstOrThrow();
      expect(Number(pending.ahead)).toBeGreaterThan(4);
    },
  );

  function message(
    eventId: string,
    textContent: string,
    attachments?: Extract<
      NormalizedChannelEvent,
      { kind: "message.upsert" }
    >["payload"]["attachments"],
  ): Extract<NormalizedChannelEvent, { kind: "message.upsert" }> {
    return {
      contractVersion: 1,
      eventId,
      companyId,
      channelAccountId: accountId,
      channel: "telegram",
      provider: "telegram_bot",
      kind: "message.upsert",
      providerOccurredAt: "2026-12-16T12:00:00.000Z",
      receivedAt: "2026-12-16T12:00:01.000Z",
      payload: {
        conversation: {
          externalThreadId: "chat-wake",
          clientThreadKey: "telegram:chat-wake:root",
          kind: "direct",
        },
        externalMessageId: `message-${eventId}`,
        externalIdentityScope: "telegram:chat-wake",
        direction: "inbound",
        sender: {
          externalId: "user-wake",
          identityScope: "telegram:user",
          endpointKind: "person",
          displayName: "Wake",
        },
        normalizedType: attachments ? "image" : "text",
        textContent,
        attachments,
      },
    };
  }
});
