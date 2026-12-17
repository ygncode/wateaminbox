import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  db,
  getTenantSchemaName,
  reconcileChannelSpineConcurrentIndexes,
} from "@wateaminbox/database";
import { DEFAULT_SLA_WEEKLY_SCHEDULE } from "@wateaminbox/shared";
import { type Kysely, sql } from "kysely";
import {
  attachmentDue,
  dispatchNextChannelAttachmentFetch,
} from "./channel-attachment-fetch.service.js";
import {
  dispatchNextChannelEventRetry,
  eventRetryDue,
} from "./channel-event-retry.service.js";
import {
  dispatchNextChannelOutbound,
  leaseDue,
  outboundDue,
  recoverExpiredLeases,
} from "./channel-outbound.service.js";
import {
  type ChannelPollingCompany,
  type DueExpression,
  listChannelPollingCompanies,
  probeTenantQueueDue,
} from "./channel-polling-companies.js";
import {
  clearTenantConnection,
  createTenantSchema,
  getTenantConnection,
  type TenantDatabase,
} from "./tenant.service.js";

const integrationTest =
  process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

/**
 * Each due probe is a pre-filter in front of a real claim. It may report a
 * workspace due that the claim then skips, but it must never report "nothing
 * due" (or a future time) while the claim would take a row now: that row would
 * wait for a later probe that may say the same. These tests run the probe
 * expressions the pollers use, unchanged, against rows the claim can and cannot
 * take, and compare both answers.
 *
 * "Would the claim take it" is answered twice: by the claim's row predicate,
 * run on its own (the dispatchers gate on the probe, so only an independent
 * run can catch a probe that wrongly says "nothing due"), and by the real
 * dispatcher, which keeps that copy honest. The dispatchers here claim without
 * any network: an intent with no actor fails authorization, an attachment
 * without a credential fails its download, and an empty stored event is
 * quarantined - each still a real claim.
 */

const companyId = crypto.randomUUID();
const userId = crypto.randomUUID();
const schema = getTenantSchemaName(companyId);
let tenantDb: Kysely<TenantDatabase>;
let company: ChannelPollingCompany;

/** The probe's answer for this workspace, in ms from now (null = nothing). */
async function probe(expression: DueExpression): Promise<number | null> {
  const result = await probeTenantQueueDue([companyId], expression, new Date());
  return result.get(companyId) ?? null;
}

const probeSaysDueNow = (due: number | null) => due !== null && due <= 0;

/** Empty every queue between cases, keeping accounts and conversations. */
async function clearQueues() {
  await tenantDb.deleteFrom("outbound_message_intents").execute();
  await tenantDb.deleteFrom("channel_event_inbox").execute();
  await tenantDb.deleteFrom("message_attachments").execute();
  await tenantDb.deleteFrom("messages").execute();
  await db
    .deleteFrom("channel_message_delivery_outbox")
    .where("company_id", "=", companyId)
    .execute();
}

async function insertAccount(input: {
  provider: string;
  status?: "connected" | "disconnected";
  archived?: boolean;
}): Promise<string> {
  const id = crypto.randomUUID();
  await tenantDb
    .insertInto("channel_accounts")
    .values({
      id,
      channel: "telegram",
      provider: input.provider,
      display_name: `Parity ${input.provider}`,
      external_account_id: `parity-${id}`,
      external_scope_id: "telegram",
      status: input.status ?? "connected",
      connected_at: new Date(),
      archived_at: input.archived ? new Date() : null,
    })
    .execute();
  return id;
}

async function insertConversation(accountId: string): Promise<string> {
  const id = crypto.randomUUID();
  await tenantDb
    .insertInto("conversations")
    .values({
      id,
      channel_account_id: accountId,
      external_thread_id: `thread-${id}`,
      client_thread_key: `telegram:${id}`,
      kind: "direct",
      legacy_contact_id: null,
    })
    .execute();
  return id;
}

async function insertMessage(
  accountId: string,
  conversationId: string,
  direction: "inbound" | "outbound",
): Promise<string> {
  const message = await tenantDb
    .insertInto("messages")
    .values({
      from_me: direction === "outbound",
      message_type: "image",
      content: "",
      status: direction === "outbound" ? "pending" : "delivered",
      timestamp: new Date(),
      channel_account_id: accountId,
      conversation_id: conversationId,
      direction,
      normalized_type: "image",
      external_message_id: `m-${crypto.randomUUID()}`,
      external_identity_scope: "telegram:parity",
    } as never)
    .returning("id")
    .executeTakeFirstOrThrow();
  return message.id;
}

const ago = (ms: number) => new Date(Date.now() - ms);
const ahead = (ms: number) => new Date(Date.now() + ms);

describe("channel due probes agree with their claims", () => {
  // Accounts per shape, shared by every case.
  const accounts = {} as Record<
    "online" | "offline" | "archived" | "disabled",
    { account: string; conversation: string }
  >;

  beforeAll(async () => {
    if (process.env.RUN_DB_INTEGRATION !== "1") return;
    await db
      .insertInto("users")
      .values({
        id: userId,
        email: `probe-parity-${userId}@example.com`,
        password_hash: "test-only",
      })
      .execute();
    await db
      .insertInto("companies")
      .values({
        id: companyId,
        name: "Probe parity",
        schema_name: schema,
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
        created_by: userId,
      })
      .execute();
    await db
      .insertInto("channel_spine_workspace_flags")
      .values({
        company_id: companyId,
        write_authority: "neutral",
        write_authority_revision: "test",
        // Only telegram_bot: external_gateway accounts are "disabled".
        enabled_providers: sql<string[]>`ARRAY['telegram_bot']::text[]`,
        provider_enable_revision: "test",
        revision: "1",
        created_by: userId,
        updated_by: userId,
      })
      .execute();
    await createTenantSchema(companyId);
    await reconcileChannelSpineConcurrentIndexes(db, schema);
    tenantDb = getTenantConnection(companyId);
    for (const [shape, input] of [
      ["online", { provider: "telegram_bot" }],
      ["offline", { provider: "telegram_bot", status: "disconnected" }],
      ["archived", { provider: "telegram_bot", archived: true }],
      ["disabled", { provider: "external_gateway" }],
    ] as const) {
      const account = await insertAccount(input);
      accounts[shape] = {
        account,
        conversation: await insertConversation(account),
      };
    }
    const found = (await listChannelPollingCompanies()).find(
      ({ id }) => id === companyId,
    );
    if (!found) throw new Error("fixture workspace is not a polling candidate");
    company = found;
  }, 120_000);

  afterAll(async () => {
    if (process.env.RUN_DB_INTEGRATION !== "1") return;
    await clearTenantConnection(companyId);
    await db
      .deleteFrom("channel_message_delivery_outbox")
      .where("company_id", "=", companyId)
      .execute();
    await sql.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).execute(db);
    await db
      .deleteFrom("channel_spine_workspace_flags")
      .where("company_id", "=", companyId)
      .execute();
    await db
      .deleteFrom("sla_policies")
      .where("company_id", "=", companyId)
      .execute();
    await db.deleteFrom("companies").where("id", "=", companyId).execute();
    await db.deleteFrom("users").where("id", "=", userId).execute();
  });

  describe("outbound", () => {
    async function insertIntent(input: {
      shape: keyof typeof accounts;
      status?: "pending" | "dispatching" | "confirmed";
      nextAttemptAt?: Date;
      leaseExpiresAt?: Date | null;
    }) {
      const { account, conversation } = accounts[input.shape];
      await tenantDb
        .insertInto("outbound_message_intents")
        .values({
          channel_account_id: account,
          conversation_id: conversation,
          message_id: await insertMessage(account, conversation, "outbound"),
          scheduled_message_id: null,
          operation: "send",
          idempotency_key: crypto.randomUUID(),
          request_fingerprint: "0".repeat(64),
          normalized_payload: {},
          status: input.status ?? "pending",
          next_attempt_at: input.nextAttemptAt ?? ago(1_000),
          lease_token: input.leaseExpiresAt ? crypto.randomUUID() : null,
          lease_expires_at: input.leaseExpiresAt ?? null,
          provider_request_id: null,
          last_error_code: null,
        })
        .execute();
    }

    /** The claim's row predicate, run read-only (no lock, no update). */
    async function claimable(): Promise<boolean> {
      const row = await tenantDb
        .selectFrom("outbound_message_intents as intent")
        .innerJoin(
          "channel_accounts as account",
          "account.id",
          "intent.channel_account_id",
        )
        .innerJoin(
          "conversations as conversation",
          "conversation.id",
          "intent.conversation_id",
        )
        .select("intent.id")
        .where("intent.status", "=", "pending")
        .where("intent.next_attempt_at", "<=", new Date())
        .where("account.archived_at", "is", null)
        .where("account.legacy_whatsapp_connection_id", "is", null)
        .where("account.status", "=", "connected")
        .where("conversation.archived_at", "is", null)
        .where("account.provider", "in", company.authority.enabledProviders)
        .executeTakeFirst();
      return row !== undefined;
    }

    const cases: Array<{
      name: string;
      seed: () => Promise<void>;
      probe: "due" | "future" | "empty" | "any";
      claim: boolean;
    }> = [
      {
        name: "pending and due on an online, enabled account",
        seed: () => insertIntent({ shape: "online" }),
        probe: "due",
        claim: true,
      },
      {
        name: "pending but not due yet",
        seed: () =>
          insertIntent({ shape: "online", nextAttemptAt: ahead(60_000) }),
        probe: "future",
        claim: false,
      },
      {
        name: "leased (dispatching)",
        seed: () =>
          insertIntent({
            shape: "online",
            status: "dispatching",
            leaseExpiresAt: ahead(30_000),
          }),
        probe: "empty",
        claim: false,
      },
      {
        name: "settled (confirmed)",
        seed: () => insertIntent({ shape: "online", status: "confirmed" }),
        probe: "empty",
        claim: false,
      },
      {
        // The probe is a superset here: it does not check the account.
        name: "due on an archived account",
        seed: () => insertIntent({ shape: "archived" }),
        probe: "any",
        claim: false,
      },
      {
        name: "due on an offline account",
        seed: () => insertIntent({ shape: "offline" }),
        probe: "any",
        claim: false,
      },
      {
        name: "due on a provider the workspace has not enabled",
        seed: () => insertIntent({ shape: "disabled" }),
        probe: "empty",
        claim: false,
      },
    ];

    for (const c of cases) {
      integrationTest(c.name, async () => {
        await clearQueues();
        await c.seed();
        const due = await probe((s) => outboundDue(s, company));
        const claims = await claimable();
        expect(claims).toBe(c.claim);
        expect(await dispatchNextChannelOutbound()).toBe(c.claim ? 1 : 0);
        if (claims) expect(probeSaysDueNow(due)).toBe(true);
        if (c.probe === "due") expect(probeSaysDueNow(due)).toBe(true);
        if (c.probe === "empty") expect(due).toBeNull();
        if (c.probe === "future") {
          expect(due).toBeGreaterThan(55_000);
          expect(due).toBeLessThanOrEqual(60_000);
        }
      });
    }
  });

  describe("outbound lease recovery", () => {
    async function insertDispatching(leaseExpiresAt: Date): Promise<string> {
      const { account, conversation } = accounts.online;
      const row = await tenantDb
        .insertInto("outbound_message_intents")
        .values({
          channel_account_id: account,
          conversation_id: conversation,
          message_id: await insertMessage(account, conversation, "outbound"),
          scheduled_message_id: null,
          operation: "action:typing",
          idempotency_key: crypto.randomUUID(),
          request_fingerprint: "0".repeat(64),
          normalized_payload: {},
          status: "dispatching",
          lease_token: crypto.randomUUID(),
          lease_expires_at: leaseExpiresAt,
          provider_request_id: null,
          last_error_code: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    }

    const statusOf = async (id: string) =>
      (
        await tenantDb
          .selectFrom("outbound_message_intents")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).status;

    integrationTest(
      "an expired lease is probed due and recovered by the real recovery",
      async () => {
        await clearQueues();
        const expired = await insertDispatching(ago(5_000));
        const live = await insertDispatching(ahead(60_000));
        const due = await probe(leaseDue);
        expect(probeSaysDueNow(due)).toBe(true);
        await recoverExpiredLeases();
        expect(await statusOf(expired)).toBe("uncertain");
        expect(await statusOf(live)).toBe("dispatching");
        // Only the live lease is left, due when it expires.
        const next = await probe(leaseDue);
        expect(next).toBeGreaterThan(55_000);
      },
    );

    integrationTest(
      "a lease that has not expired is neither probed due nor recovered",
      async () => {
        await clearQueues();
        const live = await insertDispatching(ahead(30_000));
        expect(probeSaysDueNow(await probe(leaseDue))).toBe(false);
        await recoverExpiredLeases();
        expect(await statusOf(live)).toBe("dispatching");
      },
    );
  });

  describe("event retry", () => {
    async function insertEvent(input: {
      shape: keyof typeof accounts;
      status?: "pending" | "applied" | "quarantined";
      nextAttemptAt?: Date;
    }) {
      const { account } = accounts[input.shape];
      const provider =
        input.shape === "disabled" ? "external_gateway" : "telegram_bot";
      await tenantDb
        .insertInto("channel_event_inbox")
        .values({
          channel_account_id: account,
          external_event_scope: provider,
          external_event_id: crypto.randomUUID(),
          kind: "message.upsert",
          payload_digest: "0".repeat(64),
          normalized_event: {},
          status: input.status ?? "pending",
          next_attempt_at: input.nextAttemptAt ?? ago(1_000),
          last_error_code: null,
          applied_at: null,
        })
        .execute();
    }

    /** The claim's own selection, as runChannelEventRetryPass runs it. */
    async function claimable(): Promise<boolean> {
      const row = await tenantDb
        .selectFrom("channel_event_inbox")
        .select("external_event_id")
        .where("status", "=", "pending")
        .where("next_attempt_at", "<=", new Date())
        .where("external_event_scope", "in", company.authority.enabledProviders)
        .executeTakeFirst();
      return row !== undefined;
    }

    const cases: Array<{
      name: string;
      seed: () => Promise<void>;
      claim: boolean;
      probe: "due" | "future" | "empty";
    }> = [
      {
        name: "pending and due",
        seed: () => insertEvent({ shape: "online" }),
        claim: true,
        probe: "due",
      },
      {
        name: "pending in backoff",
        seed: () =>
          insertEvent({ shape: "online", nextAttemptAt: ahead(60_000) }),
        claim: false,
        probe: "future",
      },
      {
        name: "applied",
        seed: () => insertEvent({ shape: "online", status: "applied" }),
        claim: false,
        probe: "empty",
      },
      {
        name: "quarantined",
        seed: () => insertEvent({ shape: "online", status: "quarantined" }),
        claim: false,
        probe: "empty",
      },
      {
        name: "due for a provider the workspace has not enabled",
        seed: () => insertEvent({ shape: "disabled" }),
        claim: false,
        probe: "empty",
      },
    ];

    for (const c of cases) {
      integrationTest(c.name, async () => {
        await clearQueues();
        await c.seed();
        const due = await probe((s) => eventRetryDue(s, company));
        const claims = await claimable();
        expect(claims).toBe(c.claim);
        expect(await dispatchNextChannelEventRetry()).toBe(c.claim ? 1 : 0);
        if (claims) expect(probeSaysDueNow(due)).toBe(true);
        if (c.probe === "due") expect(probeSaysDueNow(due)).toBe(true);
        if (c.probe === "empty") expect(due).toBeNull();
        if (c.probe === "future") expect(due).toBeGreaterThan(55_000);
      });
    }
  });

  describe("attachment fetch", () => {
    async function insertAttachment(input: {
      shape: keyof typeof accounts;
      status?: "pending" | "available" | "failed";
      providerAttachmentId?: string | null;
      nextFetchAt?: Date;
      leaseExpiresAt?: Date | null;
    }) {
      const { account, conversation } = accounts[input.shape];
      const messageId = await insertMessage(account, conversation, "inbound");
      await tenantDb
        .insertInto("message_attachments")
        .values({
          message_id: messageId,
          ordinal: 0,
          kind: "image",
          provider_attachment_id:
            input.providerAttachmentId === undefined
              ? "file-1"
              : input.providerAttachmentId,
          file_name: null,
          content_type: null,
          byte_size: null,
          storage_uri: null,
          provider_locator: null,
          content_id: null,
          content_disposition: null,
          status: input.status ?? "pending",
          error_code: null,
          next_fetch_at: input.nextFetchAt ?? ago(1_000),
          fetch_lease_token: input.leaseExpiresAt ? crypto.randomUUID() : null,
          fetch_lease_expires_at: input.leaseExpiresAt ?? null,
        })
        .execute();
    }

    /** The claim's row predicate, as runChannelAttachmentFetchPass runs it. */
    async function claimable(): Promise<boolean> {
      const providers = ["telegram_bot", "external_gateway"].filter((p) =>
        company.authority.enabledProviders.includes(p as never),
      );
      const now = new Date();
      const row = await tenantDb
        .selectFrom("message_attachments as attachment")
        .innerJoin("messages as message", "message.id", "attachment.message_id")
        .innerJoin(
          "channel_accounts as account",
          "account.id",
          "message.channel_account_id",
        )
        .select("attachment.id")
        .where("attachment.status", "=", "pending")
        .where("attachment.provider_attachment_id", "is not", null)
        .where("attachment.next_fetch_at", "<=", now)
        .where((eb) =>
          eb.or([
            eb("attachment.fetch_lease_token", "is", null),
            eb("attachment.fetch_lease_expires_at", "<", now),
          ]),
        )
        .where("account.provider", "in", providers)
        .where("account.archived_at", "is", null)
        .executeTakeFirst();
      return row !== undefined;
    }

    const cases: Array<{
      name: string;
      seed: () => Promise<void>;
      claim: boolean;
      probe: "due" | "future" | "empty";
    }> = [
      {
        name: "pending and due",
        seed: () => insertAttachment({ shape: "online" }),
        claim: true,
        probe: "due",
      },
      {
        name: "pending in backoff",
        seed: () =>
          insertAttachment({ shape: "online", nextFetchAt: ahead(60_000) }),
        claim: false,
        probe: "future",
      },
      {
        name: "leased, lease still held",
        seed: () =>
          insertAttachment({ shape: "online", leaseExpiresAt: ahead(60_000) }),
        claim: false,
        probe: "future",
      },
      {
        name: "leased, lease expired",
        seed: () =>
          insertAttachment({ shape: "online", leaseExpiresAt: ago(5_000) }),
        claim: true,
        probe: "due",
      },
      {
        name: "already available",
        seed: () => insertAttachment({ shape: "online", status: "available" }),
        claim: false,
        probe: "empty",
      },
      {
        name: "no provider attachment id",
        seed: () =>
          insertAttachment({ shape: "online", providerAttachmentId: null }),
        claim: false,
        probe: "empty",
      },
      {
        name: "on an archived account",
        seed: () => insertAttachment({ shape: "archived" }),
        claim: false,
        probe: "empty",
      },
      {
        name: "on a provider the workspace has not enabled",
        seed: () => insertAttachment({ shape: "disabled" }),
        claim: false,
        probe: "empty",
      },
    ];

    for (const c of cases) {
      integrationTest(c.name, async () => {
        await clearQueues();
        await c.seed();
        const due = await probe((s) => attachmentDue(s, company));
        const claims = await claimable();
        expect(claims).toBe(c.claim);
        expect(await dispatchNextChannelAttachmentFetch()).toBe(
          c.claim ? 1 : 0,
        );
        if (claims) expect(probeSaysDueNow(due)).toBe(true);
        if (c.probe === "due") expect(probeSaysDueNow(due)).toBe(true);
        if (c.probe === "empty") expect(due).toBeNull();
        if (c.probe === "future") expect(due).toBeGreaterThan(55_000);
      });
    }
  });
  integrationTest(
    "a broken workspace ordered first does not starve attachment fetch for the rest",
    async () => {
      await clearQueues();
      // A neutral workspace with a fetching provider but no tenant schema:
      // its probe fails, so it is reported due and visited - and throws.
      const broken = `00000000-0000-4000-8000-${crypto.randomUUID().slice(-12)}`;
      await db
        .insertInto("companies")
        .values({
          id: broken,
          name: "Broken schema",
          schema_name: getTenantSchemaName(broken),
          status: "active",
        })
        .execute();
      await db
        .insertInto("channel_spine_workspace_flags")
        .values({
          company_id: broken,
          write_authority: "neutral",
          write_authority_revision: "test",
          enabled_providers: sql<string[]>`ARRAY['telegram_bot']::text[]`,
          provider_enable_revision: "test",
          revision: "1",
          created_by: userId,
          updated_by: userId,
        })
        .execute();
      try {
        expect(broken < companyId).toBe(true);
        const { account, conversation } = accounts.online;
        const messageId = await insertMessage(account, conversation, "inbound");
        await tenantDb
          .insertInto("message_attachments")
          .values({
            message_id: messageId,
            ordinal: 0,
            kind: "image",
            provider_attachment_id: "file-isolation",
            status: "pending",
            next_fetch_at: ago(1_000),
          } as never)
          .execute();
        // Before per-workspace isolation this threw out of the pass on the
        // broken workspace and never reached the healthy one.
        expect(await dispatchNextChannelAttachmentFetch()).toBe(1);
        const row = await tenantDb
          .selectFrom("message_attachments")
          .select("fetch_attempts")
          .where("message_id", "=", messageId)
          .executeTakeFirstOrThrow();
        expect(row.fetch_attempts).toBe(1);
      } finally {
        await db
          .deleteFrom("channel_spine_workspace_flags")
          .where("company_id", "=", broken)
          .execute();
        await db.deleteFrom("companies").where("id", "=", broken).execute();
      }
    },
  );
});
