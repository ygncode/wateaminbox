import { expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import {
  type ChannelGateway,
  channelGateways,
} from "../channel-spine/providers/external-gateway/gateways.js";
import { runAbandonedPairingSessionsCycle } from "./abandoned-pairing-session.service.js";
import { storeChannelCredential } from "./channel-credential.service.js";
import { dispatchNextEndpointAvatar } from "./channel-endpoint-avatar.service.js";
import { runConnectionEmailAlertsCycle } from "./connection-email-alerts.service.js";
import { runConnectionPurgeCleanupCycle } from "./connection-purge-cleanup.service.js";
import { runCleanupCycle } from "./message-cleanup.service.js";
import { periodicSweepCandidates } from "./periodic-sweep-candidates.js";
import { dispatchDueScheduledMessages } from "./scheduled-message.service.js";
import { runTelegramWebhookWatchCycle } from "./telegram-webhook-watch.service.js";
import {
  createTenantSchema,
  dropTenantSchema,
  getSchemaName,
  getTenantConnection,
} from "./tenant.service.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

async function fixture(run: (companyId: string) => Promise<void>) {
  const companyId = crypto.randomUUID();
  await db
    .insertInto("companies")
    .values({
      id: companyId,
      name: "Periodic sweep fixture",
      schema_name: getSchemaName(companyId),
      status: "active",
    })
    .execute();
  try {
    await createTenantSchema(companyId);
    await run(companyId);
  } finally {
    await dropTenantSchema(companyId);
    await db.deleteFrom("companies").where("id", "=", companyId).execute();
  }
}

async function seedAvatars(companyId: string) {
  const tenantDb = getTenantConnection(companyId);
  const account = await tenantDb
    .insertInto("channel_accounts")
    .values({
      channel: "telegram",
      provider: "external_gateway",
      status: "connected",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const endpoint = await tenantDb
    .insertInto("contact_endpoints")
    .values({
      channel: "telegram",
      provider: "external_gateway",
      endpoint_kind: "person",
      channel_account_id: account.id,
      external_id: "fixture-person",
      identity_scope: account.id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const group = await tenantDb
    .insertInto("conversations")
    .values({
      channel_account_id: account.id,
      kind: "group",
      client_thread_key: "fixture-group",
      external_thread_id: "fixture-group",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { tenantDb, endpoint, group };
}

integration(
  "alert candidates include either unfinished delivery and respect retry deadlines",
  async () => {
    const users = await db
      .insertInto("users")
      .values(
        Array.from({ length: 3 }, () => ({
          email: `${crypto.randomUUID()}@example.test`,
          password_hash: "fixture",
        })),
      )
      .returning("id")
      .execute();
    try {
      await fixture(async (companyId) => {
        const tenantDb = getTenantConnection(companyId);
        await runConnectionEmailAlertsCycle();
        const connection = await tenantDb
          .insertInto("whatsapp_connections")
          .values({
            status: "disconnected",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const now = new Date();
        const futureId = crypto.randomUUID();
        await tenantDb
          .insertInto("connection_email_alerts")
          .values([
            {
              connection_id: connection.id,
              user_id: users[0].id,
              kind: "disconnected",
              next_attempt_at: now,
              sent_at: now,
            },
            {
              connection_id: connection.id,
              user_id: users[1].id,
              kind: "disconnected",
              next_attempt_at: now,
              notification_created_at: now,
            },
            {
              id: futureId,
              connection_id: connection.id,
              user_id: users[2].id,
              kind: "disconnected",
              next_attempt_at: new Date(Date.now() + 60_000),
            },
          ])
          .execute();
        await runConnectionEmailAlertsCycle();
        // Users no longer in the workspace are removed by the canonical path,
        // before any mail or notification is sent.
        expect(
          await tenantDb
            .selectFrom("connection_email_alerts")
            .select("id")
            .execute(),
        ).toEqual([{ id: futureId }]);
      });
    } finally {
      await db
        .deleteFrom("users")
        .where(
          "id",
          "in",
          users.map(({ id }) => id),
        )
        .execute();
    }
  },
  30_000,
);

integration(
  "purge candidates retain suspended workspaces and leave leased items alone",
  async () => {
    await fixture(async (companyId) => {
      const tenantDb = getTenantConnection(companyId);
      await db
        .updateTable("companies")
        .set({ status: "suspended" })
        .where("id", "=", companyId)
        .execute();
      await runConnectionPurgeCleanupCycle();
      await tenantDb
        .insertInto("purge_cleanup_items")
        .values([
          {
            connection_id: crypto.randomUUID(),
            kind: "search_contact",
            reference: "due",
          },
          {
            connection_id: crypto.randomUUID(),
            kind: "search_contact",
            reference: "leased",
            next_attempt_at: new Date(Date.now() + 60_000),
          },
        ])
        .execute();
      await runConnectionPurgeCleanupCycle();
      expect(
        await tenantDb
          .selectFrom("purge_cleanup_items")
          .select("reference")
          .execute(),
      ).toEqual([{ reference: "leased" }]);
    });
  },
  30_000,
);

integration(
  "a missing tenant table falls back without suppressing healthy work",
  async () => {
    await fixture(async (companyId) => {
      const companies = [{ id: crypto.randomUUID() }, { id: companyId }];
      const candidates = await periodicSweepCandidates(
        companies,
        (id) => sql<boolean>`EXISTS (
      SELECT 1 FROM ${sql.table(`${getSchemaName(id)}.messages`)}
    )`,
      );
      // Even the empty healthy tenant is included: errors must not become a
      // negative cache entry, and the original sweep decides what can proceed.
      expect(candidates).toEqual(companies);
    });
  },
  30_000,
);

integration(
  "avatars with no photo drain once and stop the fast loop, including across replicas",
  async () => {
    await fixture(async (companyId) => {
      const { tenantDb, endpoint, group } = await seedAvatars(companyId);
      const gateways = channelGateways as Map<string, ChannelGateway>;
      const previous = gateways.get("telegram");
      let calls = 0;
      gateways.set("telegram", {
        client: {
          fetchAvatar: async () => {
            calls++;
            return null;
          },
        },
      } as unknown as ChannelGateway);
      try {
        const counts = await Promise.all([
          dispatchNextEndpointAvatar(),
          dispatchNextEndpointAvatar(),
        ]);
        expect(counts.reduce((sum, count) => sum + count, 0)).toBe(2);
        expect(calls).toBe(2);
        expect(await dispatchNextEndpointAvatar()).toBe(0);
        expect(await dispatchNextEndpointAvatar()).toBe(0);
        for (const [table, id] of [
          ["contact_endpoints", endpoint.id],
          ["conversations", group.id],
        ] as const) {
          const row = await tenantDb
            .selectFrom(table)
            .select("avatar_fetched_at")
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          expect(row.avatar_fetched_at!.getTime()).toBeGreaterThan(
            Date.now() - 30_000,
          );
        }
      } finally {
        if (previous) gateways.set("telegram", previous);
        else gateways.delete("telegram");
      }
    });
  },
  30_000,
);

integration(
  "failed avatar refreshes retain the ten-minute backoff rather than spinning",
  async () => {
    await fixture(async (companyId) => {
      const { tenantDb, endpoint, group } = await seedAvatars(companyId);
      const gateways = channelGateways as Map<string, ChannelGateway>;
      const previous = gateways.get("telegram");
      gateways.set("telegram", {
        client: {
          fetchAvatar: async () => {
            throw new Error("fixture gateway unavailable");
          },
        },
      } as unknown as ChannelGateway);
      try {
        expect(await dispatchNextEndpointAvatar()).toBe(1);
        expect(await dispatchNextEndpointAvatar()).toBe(1);
        expect(await dispatchNextEndpointAvatar()).toBe(0);
        for (const [table, id] of [
          ["contact_endpoints", endpoint.id],
          ["conversations", group.id],
        ] as const) {
          const row = await tenantDb
            .selectFrom(table)
            .select("avatar_fetched_at")
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          const dueIn =
            row.avatar_fetched_at!.getTime() + 86_400_000 - Date.now();
          expect(dueIn).toBeGreaterThan(570_000);
          expect(dueIn).toBeLessThanOrEqual(600_000);
        }
      } finally {
        if (previous) gateways.set("telegram", previous);
        else gateways.delete("telegram");
      }
    });
  },
  30_000,
);

integration(
  "scheduled work committed after an idle tick is processed on the next tick, including expired claims",
  async () => {
    await fixture(async (companyId) => {
      const tenantDb = getTenantConnection(companyId);
      expect(await dispatchDueScheduledMessages()).toBe(0);
      await sql`INSERT INTO ${sql.table(`${getSchemaName(companyId)}.scheduled_messages`)}
      (contact_id, content, scheduled_at, next_attempt_at, created_by, status)
      VALUES (${crypto.randomUUID()}, 'due', now(), now(), ${crypto.randomUUID()}, 'scheduled'),
             (${crypto.randomUUID()}, 'expired', now(), now() - interval '1 minute', ${crypto.randomUUID()}, 'processing'),
             (${crypto.randomUUID()}, 'future', now() + interval '1 hour', now() + interval '1 hour', ${crypto.randomUUID()}, 'scheduled')`.execute(
        db,
      );
      await dispatchDueScheduledMessages();
      const rows = await tenantDb
        .selectFrom("scheduled_messages")
        .select(["content", "status"])
        .orderBy("content")
        .execute();
      // Missing contacts fail permanently via the canonical dispatch path. No
      // network call is needed to prove the new gate admitted both due states.
      expect(rows).toEqual([
        { content: "due", status: "failed" },
        { content: "expired", status: "failed" },
        { content: "future", status: "scheduled" },
      ]);
    });
  },
  30_000,
);

integration(
  "media lease recovery still runs after an idle tick and leaves live leases alone",
  async () => {
    await fixture(async (companyId) => {
      const { tenantDb, group } = await seedAvatars(companyId);
      await runCleanupCycle({ cleanupMessages: async () => 0 });
      await sql`INSERT INTO ${sql.table(`${getSchemaName(companyId)}.messages`)}
      (conversation_id, message_id, timestamp, from_me, message_type, media_download_status, media_downloaded_at, media_direct_path)
      VALUES (${group.id}, 'expired', now(), false, 'image', 'downloading', now() - interval '1 day', '/fixture'),
             (${group.id}, 'live', now(), false, 'image', 'downloading', now(), '/fixture')`.execute(
        db,
      );
      await runCleanupCycle({ cleanupMessages: async () => 0 });
      expect(
        await tenantDb
          .selectFrom("messages")
          .select(["message_id", "media_download_status"])
          .orderBy("message_id")
          .execute(),
      ).toEqual([
        { message_id: "expired", media_download_status: "pending" },
        { message_id: "live", media_download_status: "downloading" },
      ]);
    });
  },
  30_000,
);

integration(
  "abandoned pairing cycle: the pre-filter admits a stale attempt and the sweep closes it",
  async () => {
    await fixture(async (companyId) => {
      const tenantDb = getTenantConnection(companyId);
      const userId = crypto.randomUUID();
      await db
        .insertInto("users")
        .values({
          id: userId,
          email: `pairing-cycle-${userId}@example.com`,
          password_hash: "test-only",
        })
        .execute();
      try {
        const longAgo = new Date(Date.now() - 2 * 60 * 60_000);
        const seed = async (updatedAt: Date) => {
          const connectionId = crypto.randomUUID();
          const sessionId = crypto.randomUUID();
          await tenantDb
            .insertInto("whatsapp_connections")
            .values({
              id: connectionId,
              status: "pending",
              connected_by: userId,
            })
            .execute();
          await tenantDb
            .insertInto("whatsapp_connection_sessions")
            .values({
              id: sessionId,
              whatsapp_connection_id: connectionId,
              status: "pending",
              created_by: userId,
              started_at: longAgo,
              connected_at: null,
              updated_at: updatedAt,
            })
            .execute();
          return sessionId;
        };
        const ended = async (id: string) =>
          (
            await tenantDb
              .selectFrom("whatsapp_connection_sessions")
              .select("ended_at")
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).ended_at !== null;

        // Only a recent attempt: the pre-filter skips the workspace.
        const recent = await seed(new Date());
        expect(
          (
            await periodicSweepCandidates(
              [{ id: companyId }],
              (id) => sql<boolean>`EXISTS (
            SELECT 1 FROM ${sql.table(`${getSchemaName(id)}.whatsapp_connection_sessions`)}
            WHERE ended_at IS NULL AND status <> 'connected'
              AND updated_at < now() - ${15 * 60_000} * interval '1 millisecond')`,
            )
          ).map(({ id }) => id),
        ).toEqual([]);
        await runAbandonedPairingSessionsCycle();
        expect(await ended(recent)).toBe(false);

        // A stale attempt is admitted and closed by the real cycle.
        const stale = await seed(longAgo);
        await runAbandonedPairingSessionsCycle();
        expect(await ended(stale)).toBe(true);
        expect(await ended(recent)).toBe(false);
      } finally {
        await db.deleteFrom("users").where("id", "=", userId).execute();
      }
    });
  },
  30_000,
);

integration(
  "telegram webhook cycle: only workspaces with a connected bot are checked, and a takeover is flagged",
  async () => {
    // The flag audit row references the user and goes with the workspace, so
    // the user is removed only after the fixture has deleted the workspace.
    const userId = crypto.randomUUID();
    await db
      .insertInto("users")
      .values({
        id: userId,
        email: `webhook-cycle-${userId}@example.com`,
        password_hash: "test-only",
      })
      .execute();
    try {
      await fixture(async (companyId) => {
        const tenantDb = getTenantConnection(companyId);
        await db
          .insertInto("channel_spine_workspace_flags")
          .values({
            company_id: companyId,
            write_authority: "neutral",
            write_authority_revision: "test",
            enabled_providers: sql<string[]>`ARRAY['telegram_bot']::text[]`,
            provider_enable_revision: "test",
            revision: "1",
            created_by: userId,
            updated_by: userId,
          })
          .execute();
        const realFetch = globalThis.fetch;
        let telegramCalls = 0;
        globalThis.fetch = (async (
          input: RequestInfo | URL,
          init?: RequestInit,
        ) => {
          const target = String(input instanceof Request ? input.url : input);
          if (!target.startsWith("https://api.telegram.org/"))
            return realFetch(input, init);
          telegramCalls++;
          return Response.json({
            ok: true,
            result: {
              url: "https://elsewhere.example/hook",
              pending_update_count: 0,
            },
          });
        }) as typeof fetch;
        try {
          // No bot yet: the pre-filter skips the workspace; Telegram is not asked.
          await runTelegramWebhookWatchCycle();
          expect(telegramCalls).toBe(0);

          const accountId = crypto.randomUUID();
          await tenantDb
            .insertInto("channel_accounts")
            .values({
              id: accountId,
              channel: "telegram",
              provider: "telegram_bot",
              display_name: "Cycle bot",
              external_account_id: "7654321",
              external_scope_id: "telegram-bot",
              status: "connected",
              connected_at: new Date(),
            })
            .execute();
          await storeChannelCredential(
            tenantDb,
            companyId,
            accountId,
            "telegram_bot_token",
            `7654321:${"C".repeat(35)}`,
          );
          await runTelegramWebhookWatchCycle();
          expect(telegramCalls).toBeGreaterThanOrEqual(1);
          const account = await tenantDb
            .selectFrom("channel_accounts")
            .select(["status", "provider_status"])
            .where("id", "=", accountId)
            .executeTakeFirstOrThrow();
          expect(account).toEqual({
            status: "error",
            provider_status: "webhook_taken_over",
          });

          // Flagged (no longer connected): the next cycle skips it again.
          const before = telegramCalls;
          await runTelegramWebhookWatchCycle();
          expect(telegramCalls).toBe(before);
        } finally {
          globalThis.fetch = realFetch;
          await db
            .deleteFrom("channel_spine_workspace_flags")
            .where("company_id", "=", companyId)
            .execute();
        }
      });
    } finally {
      await db.deleteFrom("users").where("id", "=", userId).execute();
    }
  },
  30_000,
);
