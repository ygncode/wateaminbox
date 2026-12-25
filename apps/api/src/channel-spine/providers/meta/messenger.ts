import { createHash } from "node:crypto";
import {
  downloadMessengerAttachment,
  downloadMessengerProfilePicture,
  fileNameFromUrl,
  getMessengerTokenPage,
  getMessengerUserProfile,
  isMessengerPsid,
  isMetaObjectId,
  isUsableMetaAccessToken,
  MESSENGER_MESSAGE_SCOPE,
  MESSENGER_REQUIRED_PERMISSIONS,
  MESSENGER_USER_SCOPE,
  MessengerAdapter,
  type MessengerOutboundContext,
  type MessengerOutboundFile,
  type MessengerOutboundTarget,
  type MessengerOwnEcho,
  type MessengerReceipt,
  MessengerTransport,
  type MessengerTransportPorts,
  type MessengerUserProfile,
  type MetaGraphClient,
  MetaGraphError,
  MetaLocalFailureError,
  type MetaNormalizationContext,
  type MetaRoutedDelivery,
  messengerThreadKey,
  normalizeMessengerDelivery,
  subscribeMessengerPage,
  unsubscribeMessengerPage,
} from "@wateaminbox/adapter-meta";
import {
  getTenantSchemaName,
  type TenantDatabase,
} from "@wateaminbox/database";
import { type Kysely, sql, type Transaction } from "kysely";
import { z } from "zod";
import { createLogger, formatError } from "../../../lib/logger.js";
import {
  getMediaObjectReference,
  readMediaRange,
} from "../../../lib/storage.js";
import { readChannelCredential } from "../../../services/channel-credential.service.js";
import { wakeChannelMessageDelivery } from "../../../services/channel-poller.js";
import {
  dueChannelPollingCompanies,
  tenantTable,
} from "../../../services/channel-polling-companies.js";
import { getChannelSpineWorkspaceAuthority } from "../../../services/channel-spine-authority.service.js";
import {
  DispatchPoller,
  type TickResult,
} from "../../../services/dispatch-poller.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import { META_ACCESS_TOKEN_CREDENTIAL, type MetaAppConfig } from "./config.js";
import { type MetaChannelModule, MetaConnectError } from "./module.js";
import {
  assertTokenBelongsToApp,
  lastInboundAt,
  META_TOKEN_INVALID_STATUS,
  MIN_META_TOKEN_LIFETIME_SECONDS,
  readMetaAccessTokenForSend,
} from "./shared.js";

const logger = createLogger("MessengerChannel");

/** A form sends the opt-in as text; an API client may send a boolean. */
const optIn = z
  .union([z.boolean(), z.enum(["true", "false", ""])])
  .optional()
  .transform((value) => value === true || value === "true");

const connectSchema = z.object({
  pageId: z
    .string()
    .trim()
    .regex(/^\d{5,32}$/),
  accessToken: z.string().trim().min(20).max(1024),
  /**
   * Answer for up to 7 days with the `HUMAN_AGENT` tag. Off unless asked
   * for: it needs the Human Agent permission on the Meta app, and without it
   * Meta refuses every tagged message.
   */
  humanAgent: optIn,
});

/** How many stored messages one receipt may move at a time. */
const MAX_RECEIPT_MESSAGES = 250;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function humanAgentEnabled(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as Record<string, unknown>).humanAgent === true
  );
}

async function resolveOutboundContext(
  target: MessengerOutboundTarget,
): Promise<MessengerOutboundContext> {
  const tenantDb = getTenantConnection(target.companyId);
  const [accessToken, conversation, last] = await Promise.all([
    readMetaAccessTokenForSend(
      target.companyId,
      target.channelAccountId,
      "messenger",
    ),
    tenantDb
      .selectFrom("conversations as conversation")
      .innerJoin(
        "channel_accounts as account",
        "account.id",
        "conversation.channel_account_id",
      )
      .select([
        "conversation.external_thread_id",
        "conversation.kind",
        "account.status as account_status",
        "account.external_account_id",
        "account.provider_metadata",
      ])
      .where("conversation.id", "=", target.conversationId)
      .where("conversation.channel_account_id", "=", target.channelAccountId)
      .where("conversation.archived_at", "is", null)
      .where("account.archived_at", "is", null)
      .executeTakeFirst(),
    lastInboundAt(target.companyId, target.conversationId),
  ]);
  if (
    !conversation?.external_thread_id ||
    !conversation.external_account_id ||
    conversation.account_status !== "connected"
  ) {
    throw new MetaLocalFailureError("messenger_conversation_unavailable");
  }
  if (
    conversation.kind !== "direct" ||
    !isMessengerPsid(conversation.external_thread_id)
  ) {
    throw new MetaLocalFailureError("messenger_conversation_invalid");
  }
  return {
    accessToken,
    pageId: conversation.external_account_id,
    recipient: conversation.external_thread_id,
    lastInboundAt: last ? last.toISOString() : null,
    humanAgent: humanAgentEnabled(conversation.provider_metadata),
  };
}

async function readAttachment(
  companyId: string,
  attachment: Record<string, unknown> | undefined,
): Promise<MessengerOutboundFile> {
  const storageUri =
    attachment && typeof attachment.storageUri === "string"
      ? attachment.storageUri
      : undefined;
  if (!storageUri) {
    throw new MetaLocalFailureError("messenger_attachment_missing");
  }
  let reference: Awaited<ReturnType<typeof getMediaObjectReference>>;
  try {
    // Resolves the key and refuses an object of another workspace.
    reference = await getMediaObjectReference(storageUri, companyId);
  } catch {
    throw new MetaLocalFailureError("messenger_attachment_missing");
  }
  let data: Buffer;
  try {
    data = await readMediaRange(reference.key, 0, reference.size - 1);
  } catch {
    // Object storage is this deployment's own; it will be back.
    throw new MetaLocalFailureError("messenger_attachment_unavailable", true);
  }
  return {
    data,
    contentType: reference.mimeType,
    fileName: reference.filename,
  };
}

/** A revoked token must not disable an account that already replaced it. */
async function markMessengerTokenInvalid(
  target: Omit<MessengerOutboundTarget, "conversationId">,
  accessToken: string,
): Promise<void> {
  try {
    const tenantDb = getTenantConnection(target.companyId);
    await tenantDb.transaction().execute(async (trx) => {
      const connected = trx
        .selectFrom("channel_accounts")
        .where("id", "=", target.channelAccountId)
        .where("channel", "=", "messenger")
        .where("provider", "=", "meta_cloud")
        .where("status", "=", "connected")
        .where("archived_at", "is", null);
      if (!(await connected.select("id").forUpdate().executeTakeFirst()))
        return;
      const current = await readChannelCredential(
        trx,
        target.companyId,
        target.channelAccountId,
        META_ACCESS_TOKEN_CREDENTIAL,
      );
      if (current !== accessToken) return;
      await trx
        .updateTable("channel_accounts")
        .set({
          status: "error",
          provider_status: META_TOKEN_INVALID_STATUS,
          updated_at: new Date(),
        })
        .where("id", "=", target.channelAccountId)
        .execute();
    });
  } catch {
    logger.warn(
      {
        companyId: target.companyId,
        channelAccountId: target.channelAccountId,
      },
      "Could not record Messenger credential failure",
    );
  }
}

const ports: MessengerTransportPorts = {
  resolveOutboundContext,
  readAttachment,
  onTokenInvalid: markMessengerTokenInvalid,
};

/**
 * Receipts address a whole conversation and own echoes address a send
 * intent, neither of which is a generic per-message event. Use a separate
 * scope in the durable inbox table so the generic retry lane leaves these
 * rows to Messenger. No in-memory queue or new tenant schema is needed.
 */
const FOLLOW_UP_SCOPE = "messenger:follow-up:v1";
const RECEIPT_SCOPE = "messenger-status";
const DEPENDENCY_TTL_MS = 10 * 60_000;
const DEPENDENCY_RETRY_MS = 5_000;

type FollowUp =
  | { kind: "echo"; echo: MessengerOwnEcho }
  | { kind: "receipt"; receipt: MessengerReceipt };

async function reserveFollowUp(
  tenantDb: Kysely<TenantDatabase>,
  delivery: MetaRoutedDelivery,
  context: MetaNormalizationContext,
  appId: string,
): Promise<void> {
  const { receipts, ownEchoes } = normalizeMessengerDelivery(
    delivery,
    context,
    {
      appId,
      followUpOnly: true,
    },
  );
  const jobs: FollowUp[] = [
    ...ownEchoes
      .filter((echo) => UUID.test(echo.reference))
      .map((echo): FollowUp => ({ kind: "echo", echo })),
    ...receipts.map(
      (receipt): FollowUp => ({
        kind: "receipt",
        receipt: {
          ...receipt,
          messageIds: [...new Set(receipt.messageIds)].sort(),
        },
      }),
    ),
  ];
  if (jobs.length === 0) return;
  await tenantDb
    .insertInto("channel_event_inbox")
    .values(
      jobs.map((job) => {
        const digest = createHash("sha256")
          .update(JSON.stringify(job))
          .digest("hex");
        return {
          channel_account_id: context.channelAccountId,
          external_event_scope: FOLLOW_UP_SCOPE,
          external_event_id: digest,
          payload_digest: digest,
          kind: `messenger.${job.kind}`,
          normalized_event: job,
          last_error_code: null,
          applied_at: null,
        };
      }),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
  followUpPoller.wake();
}

async function settleFromEcho(
  trx: Transaction<TenantDatabase>,
  channelAccountId: string,
  echo: MessengerOwnEcho,
): Promise<string | undefined> {
  // Metadata is an intent reference, not permission to touch it. Scope it
  // to the routed account, its customer thread and an actual sent intent.
  const intent = await trx
    .selectFrom("outbound_message_intents as intent")
    .innerJoin(
      "conversations as conversation",
      "conversation.id",
      "intent.conversation_id",
    )
    .select([
      "intent.id",
      "intent.message_id",
      "intent.status",
      "intent.conversation_id",
    ])
    .where("intent.id", "=", echo.reference)
    .where("intent.channel_account_id", "=", channelAccountId)
    .where("conversation.channel_account_id", "=", channelAccountId)
    .where("conversation.external_thread_id", "=", echo.psid)
    .where("intent.operation", "=", "send")
    .where("intent.status", "in", [
      "dispatching",
      "uncertain",
      "confirmed",
      "handed_off",
    ])
    .forUpdate("intent")
    .executeTakeFirst();
  if (!intent?.message_id) return undefined;
  const recover =
    intent.status === "dispatching" || intent.status === "uncertain";
  const occurredAt = echo.occurredAt ? new Date(echo.occurredAt) : null;
  if (!recover && !occurredAt) return undefined;
  const message = await trx
    .updateTable("messages")
    .set({
      ...(occurredAt ? { provider_occurred_at: occurredAt } : {}),
      ...(recover
        ? {
            message_id: echo.messageId,
            external_message_id: echo.messageId,
            external_identity_scope: MESSENGER_MESSAGE_SCOPE,
            status: sql<"sent">`CASE WHEN status = 'pending' THEN 'sent' ELSE status END`,
            metadata: sql`COALESCE(metadata, '{}'::jsonb) - 'error' - 'error_message'`,
          }
        : {}),
    })
    .where("id", "=", intent.message_id)
    .where("channel_account_id", "=", channelAccountId)
    .where("conversation_id", "=", intent.conversation_id)
    .where("direction", "=", "outbound")
    .where((eb) =>
      recover
        ? eb("external_message_id", "is", null)
        : eb.and([
            eb("external_message_id", "=", echo.messageId),
            eb("external_identity_scope", "=", MESSENGER_MESSAGE_SCOPE),
          ]),
    )
    .returning("id")
    .executeTakeFirst();
  if (!message || !recover) return undefined;
  // Fence an in-flight dispatcher too. A matching echo proves acceptance;
  // the dispatcher will find this claim no longer dispatching and do nothing.
  await trx
    .updateTable("outbound_message_intents")
    .set({
      status: "confirmed",
      lease_token: null,
      lease_expires_at: null,
      last_error_code: null,
      updated_at: new Date(),
    })
    .where("id", "=", intent.id)
    .execute();
  return message.id;
}

async function applyReceipt(
  trx: Transaction<TenantDatabase>,
  channelAccountId: string,
  receipt: MessengerReceipt,
): Promise<{ realtime: string[]; more?: boolean; missing?: boolean }> {
  const conversation = await trx
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", channelAccountId)
    .where("client_thread_key", "=", messengerThreadKey(receipt.psid))
    .executeTakeFirst();
  if (!conversation) return { realtime: [], missing: true };
  const watermark = receipt.watermark ? new Date(receipt.watermark) : null;
  let queuedEcho = false;
  if (watermark) {
    // The shared ingress may have reserved a Page-inbox echo but left its
    // application to the generic retry worker. Don't finish the watermark
    // while an earlier outbound message in this thread is still queued.
    const pending = await trx
      .selectFrom("channel_event_inbox")
      .select("external_event_id")
      .where("channel_account_id", "=", channelAccountId)
      .where("external_event_scope", "=", "meta_cloud")
      .where("kind", "=", "message.upsert")
      .where("status", "=", "pending")
      .where(
        sql<string>`normalized_event #>> '{payload,direction}'`,
        "=",
        "outbound",
      )
      .where(
        sql<string>`normalized_event #>> '{payload,conversation,clientThreadKey}'`,
        "=",
        messengerThreadKey(receipt.psid),
      )
      .where(
        sql<string>`COALESCE(normalized_event ->> 'providerOccurredAt', normalized_event ->> 'receivedAt')`,
        "<=",
        watermark.toISOString(),
      )
      .limit(1)
      .executeTakeFirst();
    queuedEcho = Boolean(pending);
  }
  const ids = receipt.messageIds;
  const scoped = trx
    .selectFrom("messages as message")
    .where("message.channel_account_id", "=", channelAccountId)
    .where("message.conversation_id", "=", conversation.id)
    .where("message.direction", "=", "outbound");
  const sent = scoped
    .where("message.external_identity_scope", "=", MESSENGER_MESSAGE_SCOPE)
    .where("message.external_message_id", "is not", null);
  const previousStatuses =
    receipt.status === "read"
      ? (["pending", "sent", "delivered"] as const)
      : (["pending", "sent"] as const);
  const candidates = await sent
    .select("message.id")
    .leftJoin("outbound_message_intents as intent", (join) =>
      join
        .onRef("intent.message_id", "=", "message.id")
        .on("intent.operation", "=", "send"),
    )
    .where("message.status", "in", previousStatuses)
    .where((eb) =>
      eb.or([
        ...(watermark
          ? [
              sql<boolean>`COALESCE(message.provider_occurred_at, intent.updated_at, message.timestamp) <= ${watermark}`,
            ]
          : []),
        ...(ids.length ? [eb("message.external_message_id", "in", ids)] : []),
      ]),
    )
    .orderBy("message.timestamp")
    .orderBy("message.id")
    .limit(MAX_RECEIPT_MESSAGES)
    .execute();
  const changed =
    candidates.length === 0
      ? []
      : await trx
          .updateTable("messages")
          .set({ status: receipt.status })
          .where(
            "id",
            "in",
            candidates.map((row) => row.id),
          )
          .where("status", "in", previousStatuses)
          .returning(["id", "external_message_id"])
          .execute();
  if (changed.length) {
    await trx
      .insertInto("message_delivery_events")
      .values(
        changed.map((row) => ({
          channel_account_id: channelAccountId,
          message_id: row.id,
          recipient_endpoint_id: null,
          external_event_scope: RECEIPT_SCOPE,
          external_event_id: `${row.external_message_id}:${receipt.status}`,
          status: receipt.status,
          provider_occurred_at: watermark,
          error_code: null,
          error_detail: null,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  const realtime = changed.map((row) => row.id);
  if (candidates.length === MAX_RECEIPT_MESSAGES)
    return { realtime, more: true };
  if (ids.length > 0) {
    const named = await sent
      .select("message.external_message_id")
      .where("message.external_message_id", "in", ids)
      .execute();
    if (named.length < ids.length) return { realtime, missing: true };
  }
  // A watermark can arrive before the send's response or its echo assigns
  // the provider ID. Revisit while such a send exists, but only for the
  // dependency lifetime. Do not mark a merely queued message read.
  const outstanding =
    watermark &&
    (await scoped
      .select("message.id")
      .innerJoin(
        "outbound_message_intents as intent",
        "intent.message_id",
        "message.id",
      )
      .where("intent.operation", "=", "send")
      .where("intent.status", "in", ["dispatching", "uncertain"])
      .where("message.external_message_id", "is", null)
      .where("message.timestamp", "<=", watermark)
      .limit(1)
      .executeTakeFirst());
  return { realtime, missing: queuedEcho || Boolean(outstanding) };
}

const followUpSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("echo"),
    echo: z.object({
      psid: z.string().refine(isMessengerPsid),
      reference: z.string().regex(UUID),
      messageId: z.string().min(1).max(1024),
      occurredAt: z.iso.datetime().optional(),
    }),
  }),
  z.object({
    kind: z.literal("receipt"),
    receipt: z.object({
      psid: z.string().refine(isMessengerPsid),
      status: z.enum(["read", "delivered"]),
      messageIds: z.array(z.string().min(1).max(1024)).max(200),
      watermark: z.iso.datetime().optional(),
    }),
  }),
]);

async function applyNextFollowUp(
  companyId: string,
  now: Date,
): Promise<boolean> {
  const tenant = getTenantConnection(companyId);
  let claimed:
    | {
        channel_account_id: string;
        external_event_id: string;
        attempts: number;
      }
    | undefined;
  const applied = await tenant
    .transaction()
    .execute(async (trx) => {
      const row = await trx
        .selectFrom("channel_event_inbox as inbox")
        .innerJoin(
          "channel_accounts as account",
          "account.id",
          "inbox.channel_account_id",
        )
        .select([
          "inbox.channel_account_id",
          "inbox.external_event_id",
          "inbox.normalized_event",
          "inbox.received_at",
          "inbox.attempts",
          "account.archived_at",
          "account.channel",
          "account.provider",
        ])
        .where("inbox.external_event_scope", "=", FOLLOW_UP_SCOPE)
        .where("inbox.status", "=", "pending")
        .where("inbox.next_attempt_at", "<=", now)
        .orderBy("inbox.next_attempt_at")
        .orderBy("inbox.external_event_id")
        .limit(1)
        .forUpdate("inbox")
        .skipLocked()
        .executeTakeFirst();
      if (!row) return null;
      claimed = row;
      const update = trx
        .updateTable("channel_event_inbox")
        .where("channel_account_id", "=", row.channel_account_id)
        .where("external_event_scope", "=", FOLLOW_UP_SCOPE)
        .where("external_event_id", "=", row.external_event_id);
      const job = followUpSchema.safeParse(row.normalized_event);
      if (
        !job.success ||
        row.archived_at ||
        row.channel !== "messenger" ||
        row.provider !== "meta_cloud"
      ) {
        await update
          .set({
            status: "quarantined",
            last_error_code: "messenger_invalid_follow_up",
          })
          .execute();
        return { realtime: [] };
      }
      const result =
        job.data.kind === "receipt"
          ? await applyReceipt(trx, row.channel_account_id, job.data.receipt)
          : {
              realtime: [
                await settleFromEcho(
                  trx,
                  row.channel_account_id,
                  job.data.echo,
                ),
              ].flatMap((id) => id ?? []),
              more: false,
              missing: false,
            };
      if (result.realtime.length > 0) {
        const schema = tenantTable(getTenantSchemaName(companyId), "messages");
        await sql`INSERT INTO public.channel_message_delivery_outbox
        (company_id, channel_account_id, conversation_id, message_id, kind, case_event)
        SELECT ${companyId}::uuid, channel_account_id, conversation_id, id, 'realtime', NULL
        FROM ${schema} WHERE id = ANY(${result.realtime}::uuid[])
        ON CONFLICT DO NOTHING`.execute(trx);
      }
      if (
        result.more ||
        (result.missing &&
          now.getTime() - row.received_at.getTime() < DEPENDENCY_TTL_MS)
      ) {
        await update
          .set({
            next_attempt_at: new Date(
              now.getTime() + (result.more ? 0 : DEPENDENCY_RETRY_MS),
            ),
            attempts: sql`attempts + 1`,
            last_error_code: result.missing
              ? "message_dependency_missing"
              : null,
          })
          .execute();
      } else {
        await update
          .set({
            status: result.missing ? "quarantined" : "applied",
            applied_at: result.missing ? null : now,
            last_error_code: result.missing
              ? "message_dependency_missing"
              : null,
          })
          .execute();
      }
      return result;
    })
    .catch(async (error: unknown) => {
      if (claimed) {
        // The effects rolled back. Back off this job so it cannot block newer
        // rows, including on mismatched database constraints. The attempt
        // fence leaves a job that another replica already handled alone.
        const code = (error as { code?: unknown } | null)?.code;
        const invalid =
          typeof code === "string" && /^(22|23)[0-9A-Z]{3}$/.test(code);
        await tenant
          .updateTable("channel_event_inbox")
          .set({
            status: invalid ? "quarantined" : "pending",
            attempts: sql`LEAST(attempts + 1, 30)`,
            last_error_code: invalid
              ? "messenger_invalid_follow_up"
              : "messenger_follow_up_failed",
            next_attempt_at: new Date(
              now.getTime() +
                Math.min(
                  15 * 60_000,
                  5_000 * 2 ** Math.min(claimed.attempts, 8),
                ),
            ),
          })
          .where("channel_account_id", "=", claimed.channel_account_id)
          .where("external_event_scope", "=", FOLLOW_UP_SCOPE)
          .where("external_event_id", "=", claimed.external_event_id)
          .where("status", "=", "pending")
          .where("attempts", "=", claimed.attempts)
          .execute();
      }
      throw error;
    });
  if (applied?.realtime.length) wakeChannelMessageDelivery("realtime");
  return Boolean(applied);
}

const MAX_WORKSPACES_PER_PASS = 16;
let lastFollowUpWorkspace = "";

/** One due row per workspace per pass, rotating so busy Pages cannot starve others. */
export async function dispatchMessengerFollowUp(): Promise<TickResult> {
  const now = new Date();
  const { due, nextDueInMs } = await dueChannelPollingCompanies(
    (company) => company.authority.enabledProviders.includes("meta_cloud"),
    (schema) => sql`SELECT min(next_attempt_at)
      FROM ${tenantTable(schema, "channel_event_inbox")}
      WHERE status = 'pending' AND external_event_scope = ${FOLLOW_UP_SCOPE}`,
    now,
  );
  let worked = false;
  const start = due.findIndex((company) => company.id > lastFollowUpWorkspace);
  const offset = start < 0 ? 0 : start;
  for (const company of [...due.slice(offset), ...due.slice(0, offset)].slice(
    0,
    MAX_WORKSPACES_PER_PASS,
  )) {
    lastFollowUpWorkspace = company.id;
    try {
      const authority = await getChannelSpineWorkspaceAuthority(company.id);
      if (
        authority.writeAuthority === "neutral" &&
        authority.enabledProviders.includes("meta_cloud")
      ) {
        worked = (await applyNextFollowUp(company.id, now)) || worked;
      }
    } catch (error) {
      logger.warn(
        { err: formatError(error), companyId: company.id },
        "Messenger inbox follow-up failed",
      );
    }
  }
  return {
    worked,
    nextDueMs: due.length > MAX_WORKSPACES_PER_PASS ? 100 : nextDueInMs,
  };
}

const followUpPoller = new DispatchPoller(dispatchMessengerFollowUp, (error) =>
  logger.warn(
    { err: formatError(error) },
    "Messenger inbox follow-up polling failed",
  ),
);

export function initializeMessengerFollowUp(): void {
  followUpPoller.start();
}

export function shutdownMessengerFollowUp(): Promise<void> {
  return followUpPoller.stop();
}

/**
 * Store a person's name where the inbox reads it.
 *
 * A Messenger webhook names nobody, only an ID. The name is written to the
 * endpoint and, while the customer record still has none, to that record:
 * a name a teammate typed is never replaced.
 */
async function applyProfileName(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  psid: string,
  profile: MessengerUserProfile | null,
): Promise<void> {
  const name = profile?.name?.trim();
  if (!name) return;
  await applyKnownName(tenantDb, channelAccountId, psid, name);
}

async function applyKnownName(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  psid: string,
  name: string,
): Promise<void> {
  const endpoint = await tenantDb
    .updateTable("contact_endpoints")
    .set({ display_name: name, updated_at: new Date() })
    .where("channel", "=", "messenger")
    .where("provider", "=", "meta_cloud")
    .where("channel_account_id", "=", channelAccountId)
    .where("identity_scope", "=", MESSENGER_USER_SCOPE)
    .where("external_id", "=", psid)
    .returning("contact_id")
    .executeTakeFirst();
  if (endpoint?.contact_id) {
    await tenantDb
      .updateTable("contacts")
      .set({ push_name: name, display_name: name, updated_at: new Date() })
      .where("id", "=", endpoint.contact_id)
      .where("push_name", "is", null)
      .execute();
  }
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", channelAccountId)
    .where("client_thread_key", "=", messengerThreadKey(psid))
    .executeTakeFirst();
  if (!conversation) return;
  // Messages are stored as they arrive, before anyone has been looked up.
  await tenantDb
    .updateTable("messages")
    .set({ sender_name: name })
    .where("conversation_id", "=", conversation.id)
    .where("direction", "=", "inbound")
    .where("sender_name", "is", null)
    .execute();
}

/** Messenger on the shared Meta foundation: a Facebook Page's inbox. */
export function createMessengerMetaModule(
  app: MetaAppConfig,
  graph: MetaGraphClient,
): MetaChannelModule {
  const adapter = new MessengerAdapter({
    appId: app.appId,
    resolveAppSecret: () => app.appSecret,
    resolveExternalAccountId: async ({ companyId, channelAccountId }) =>
      (
        await getTenantConnection(companyId)
          .selectFrom("channel_accounts")
          .select("external_account_id")
          .where("id", "=", channelAccountId)
          .where("archived_at", "is", null)
          .executeTakeFirst()
      )?.external_account_id,
    resolveConversationWindow: async ({
      companyId,
      channelAccountId,
      conversationId,
    }) => {
      const [last, account] = await Promise.all([
        lastInboundAt(companyId, conversationId),
        getTenantConnection(companyId)
          .selectFrom("channel_accounts")
          .select("provider_metadata")
          .where("id", "=", channelAccountId)
          .executeTakeFirst(),
      ]);
      return {
        lastInboundAt: last,
        humanAgent: humanAgentEnabled(account?.provider_metadata),
      };
    },
    outboundTransport: new MessengerTransport(graph, ports),
  });

  return {
    channel: "messenger",
    webhookObject: "page",
    adapter,
    capabilitiesRevision: "messenger:v1",
    connectSchema,
    reserveDeliveryFollowUp: (tenantDb, delivery, context) =>
      reserveFollowUp(tenantDb, delivery, context, app.appId),

    async resolveIdentity(input) {
      const { pageId, accessToken, humanAgent } = connectSchema.parse(input);
      if (!isMetaObjectId(pageId) || !isUsableMetaAccessToken(accessToken)) {
        throw new MetaConnectError(
          400,
          "The Page ID or the access token is not in the expected format.",
          "META_INPUT_INVALID",
        );
      }
      const token = await assertTokenBelongsToApp(graph, app, accessToken);
      // Page access tokens must report both permissions before we bind.
      const missing = MESSENGER_REQUIRED_PERMISSIONS.filter(
        (permission) => !token.scopes.includes(permission),
      );
      if (missing.length > 0) {
        throw new MetaConnectError(
          400,
          `This access token is missing the ${missing.join(" and ")} permission${missing.length > 1 ? "s" : ""}. Generate a new Page access token with the permissions listed in the setup guide.`,
          "MESSENGER_PERMISSION_MISSING",
        );
      }
      if (
        token.expiresAt &&
        token.expiresAt - Date.now() / 1000 < MIN_META_TOKEN_LIFETIME_SECONDS
      ) {
        throw new MetaConnectError(
          400,
          "This access token expires within a day. Generate a long-lived Page access token as the setup guide describes.",
          "MESSENGER_TOKEN_SHORT_LIVED",
        );
      }
      const page = await getMessengerTokenPage(graph, accessToken);
      if (!page || page.id !== pageId) {
        // A user or system-user token answers `me` with a person. Only the
        // Page's own token can send as the Page.
        throw new MetaConnectError(
          400,
          "This is not the Page access token of that Page. Copy the token generated for this Page, not a user token, and check the Page ID.",
          "MESSENGER_TOKEN_NOT_FOR_PAGE",
        );
      }
      return {
        externalAccountId: page.id,
        displayName: page.name,
        accessToken,
        providerMetadata: {
          pageName: page.name,
          ...(page.username ? { username: page.username } : {}),
          humanAgent,
          ...(token.expiresAt
            ? {
                tokenExpiresAt: new Date(token.expiresAt * 1000).toISOString(),
              }
            : {}),
        },
      };
    },

    async subscribe(account, accessToken) {
      await subscribeMessengerPage(
        graph,
        accessToken,
        account.externalAccountId,
      );
    },

    async unsubscribe(account, accessToken) {
      await unsubscribeMessengerPage(
        graph,
        accessToken,
        account.externalAccountId,
      );
    },

    async downloadAttachment(request) {
      // The normalizer stored the CDN URL the webhook carried. It is
      // fetched without the token, and only from Meta's own hosts.
      const downloaded = await downloadMessengerAttachment(
        request.providerAttachmentId,
        request.maxBytes,
      );
      return {
        ...downloaded,
        fileName: fileNameFromUrl(request.providerAttachmentId),
      };
    },

    async fetchAvatar(request) {
      if (!isMessengerPsid(request.externalId)) return null;
      let profile: MessengerUserProfile | null;
      try {
        profile = await getMessengerUserProfile(
          graph,
          request.accessToken,
          request.externalId,
        );
      } catch (error) {
        if (error instanceof MetaGraphError && error.tokenInvalid) {
          await markMessengerTokenInvalid(request, request.accessToken);
          return null;
        }
        throw error;
      }
      // The existing bounded avatar poller also obtains the name, even
      // when the person does not share a picture.
      await applyProfileName(
        getTenantConnection(request.companyId),
        request.channelAccountId,
        request.externalId,
        profile,
      );
      return downloadMessengerProfilePicture(profile, request.maxBytes);
    },

    // No `lookupContact`: a Page cannot write to someone who has not
    // written to it first.
  };
}
