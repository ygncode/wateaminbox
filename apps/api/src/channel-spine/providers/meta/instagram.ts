import {
  downloadInstagramAttachment,
  downloadInstagramProfilePicture,
  getInstagramAccountOfPage,
  getInstagramTokenPage,
  getInstagramUserProfile,
  INSTAGRAM_MESSAGE_SCOPE,
  INSTAGRAM_REQUIRED_PERMISSIONS,
  INSTAGRAM_USER_SCOPE,
  InstagramAdapter,
  type InstagramEcho,
  type InstagramMessageReference,
  type InstagramNormalization,
  type InstagramOutboundContext,
  type InstagramOutboundMedia,
  type InstagramOutboundTarget,
  InstagramTransport,
  type InstagramTransportPorts,
  type InstagramUserProfile,
  inspectMetaAccessToken,
  instagramFileNameFromUrl,
  instagramReferenceEvents,
  instagramThreadKey,
  isInstagramScopedId,
  isMetaObjectId,
  isUsableMetaAccessToken,
  type MetaGraphClient,
  MetaLocalFailureError,
  type MetaNormalizationContext,
  splitInstagramText,
  subscribeInstagramPage,
  unsubscribeInstagramPage,
} from "@wateaminbox/adapter-meta";
import { db, type TenantDatabase } from "@wateaminbox/database";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
import { type Kysely, sql } from "kysely";
import { z } from "zod";
import { createLogger, formatError } from "../../../lib/logger.js";
import {
  getMediaObjectReference,
  getPresignedUrl,
} from "../../../lib/storage.js";
import { readChannelCredential } from "../../../services/channel-credential.service.js";
import {
  enqueueOutboundRealtimeFanout,
  recordOutboundConversationActivity,
} from "../../../services/channel-message-fanout.service.js";
import { broadcastToConversationViewers } from "../../../services/message-broadcast.service.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import { META_ACCESS_TOKEN_CREDENTIAL, type MetaAppConfig } from "./config.js";
import { type MetaChannelModule, MetaConnectError } from "./module.js";
import {
  assertTokenBelongsToApp,
  lastInboundAt,
  readMetaAccessTokenForSend,
} from "./shared.js";

const logger = createLogger("InstagramChannel");

/** A form sends the opt-in as text; an API client may send a boolean. */
const optIn = z
  .union([z.boolean(), z.enum(["true", "false", ""])])
  .optional()
  .transform((value) => value === true || value === "true");

const connectSchema = z.object({
  /** The Facebook Page the Instagram professional account is linked to. */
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

/** A token that dies within a day is not one to build an inbox on. */
const MIN_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
/** How long Instagram has to fetch an outbound file. */
const ATTACHMENT_URL_TTL_SECONDS = 10 * 60;
/** How many stored messages one read receipt may move at a time. */
const MAX_READ_MESSAGES = 200;
/** People looked up by name per delivery; the rest wait for the avatar pass. */
const MAX_PROFILE_LOOKUPS = 10;
/**
 * How far back a send whose answer was lost can still be claimed by its
 * echo. Instagram echoes within seconds; anything older is another message.
 */
const ECHO_SETTLE_WINDOW_MS = 15 * 60 * 1000;

/** `messages.metadata` keys this channel keeps. */
const ECHO_METADATA_KEY = "instagramEchoMessageId";
const PARTS_METADATA_KEY = "instagramPartMessageIds";
/** `contact_endpoints.provider_metadata` key of a person's handle. */
const USERNAME_METADATA_KEY = "username";

function humanAgentEnabled(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as Record<string, unknown>).humanAgent === true
  );
}

/** The linked Page of an account, which is where its messages are posted. */
function pageIdOf(metadata: unknown): string | null {
  const pageId =
    typeof metadata === "object" && metadata !== null
      ? (metadata as Record<string, unknown>).pageId
      : undefined;
  return isMetaObjectId(pageId) ? pageId : null;
}

async function resolveOutboundContext(
  target: InstagramOutboundTarget,
): Promise<InstagramOutboundContext> {
  const tenantDb = getTenantConnection(target.companyId);
  const [accessToken, conversation, last] = await Promise.all([
    readMetaAccessTokenForSend(
      target.companyId,
      target.channelAccountId,
      "instagram",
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
        "account.provider_metadata",
      ])
      .where("conversation.id", "=", target.conversationId)
      .where("conversation.channel_account_id", "=", target.channelAccountId)
      .where("conversation.archived_at", "is", null)
      .where("account.archived_at", "is", null)
      .executeTakeFirst(),
    lastInboundAt(target.companyId, target.conversationId),
  ]);
  const pageId = pageIdOf(conversation?.provider_metadata);
  if (
    !conversation?.external_thread_id ||
    !pageId ||
    conversation.account_status !== "connected"
  ) {
    throw new MetaLocalFailureError("instagram_conversation_unavailable");
  }
  if (
    conversation.kind !== "direct" ||
    !isInstagramScopedId(conversation.external_thread_id)
  ) {
    throw new MetaLocalFailureError("instagram_conversation_invalid");
  }
  return {
    accessToken,
    sendNodeId: pageId,
    recipient: conversation.external_thread_id,
    lastInboundAt: last ? last.toISOString() : null,
    humanAgent: humanAgentEnabled(conversation.provider_metadata),
  };
}

async function resolveAttachment(
  companyId: string,
  attachment: Record<string, unknown> | undefined,
): Promise<InstagramOutboundMedia> {
  const storageUri =
    attachment && typeof attachment.storageUri === "string"
      ? attachment.storageUri
      : undefined;
  if (!storageUri) {
    throw new MetaLocalFailureError("instagram_attachment_missing");
  }
  let reference: Awaited<ReturnType<typeof getMediaObjectReference>>;
  try {
    // Resolves the key and refuses an object of another workspace.
    reference = await getMediaObjectReference(storageUri, companyId);
  } catch {
    throw new MetaLocalFailureError("instagram_attachment_missing");
  }
  try {
    return {
      // Instagram takes media by link only. A short-lived signed link to the
      // one object; the name and type travel as the object's own headers.
      url: await getPresignedUrl(reference.key, ATTACHMENT_URL_TTL_SECONDS),
      contentType: reference.mimeType,
      byteSize: reference.size,
    };
  } catch {
    // Object storage is this deployment's own; it will be back.
    throw new MetaLocalFailureError("instagram_attachment_unavailable", true);
  }
}

/** Add one Instagram message ID to the parts a stored message is made of. */
function appendPartId(messageId: string) {
  return sql<Record<string, unknown>>`jsonb_set(
    COALESCE(metadata, '{}'::jsonb),
    ${`{${PARTS_METADATA_KEY}}`}::text[],
    (
      SELECT COALESCE(jsonb_agg(DISTINCT part), '[]'::jsonb)
      FROM jsonb_array_elements_text(
        COALESCE(metadata -> ${PARTS_METADATA_KEY}, '[]'::jsonb)
          || jsonb_build_array(${messageId}::text)
      ) AS part
    )
  )`;
}

const ports: InstagramTransportPorts = {
  resolveOutboundContext,
  resolveAttachment,

  async recordPartMessageId(intent, messageId) {
    if (!intent.messageId) return;
    await getTenantConnection(intent.companyId)
      .updateTable("messages")
      .set({ metadata: appendPartId(messageId) })
      .where("id", "=", intent.messageId)
      .where("channel_account_id", "=", intent.channelAccountId)
      .execute();
  },

  async findEchoedMessageId(intent) {
    if (!intent.messageId) return null;
    const row = await getTenantConnection(intent.companyId)
      .selectFrom("messages")
      .select(sql<string | null>`metadata ->> ${ECHO_METADATA_KEY}`.as("mid"))
      .where("id", "=", intent.messageId)
      .where("channel_account_id", "=", intent.channelAccountId)
      .executeTakeFirst();
    return row?.mid || null;
  },
};

/** The stored message an Instagram message ID belongs to, if any. */
async function findStoredMessage(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  conversationId: string | null,
  messageId: string,
): Promise<{
  id: string;
  externalMessageId: string | null;
  own: boolean;
  timestamp: Date;
} | null> {
  const exact = await tenantDb
    .selectFrom("messages")
    .select([
      "id",
      "external_message_id",
      "client_idempotency_key",
      "timestamp",
    ])
    .where("channel_account_id", "=", channelAccountId)
    .where("external_identity_scope", "=", INSTAGRAM_MESSAGE_SCOPE)
    .where("external_message_id", "=", messageId)
    .executeTakeFirst();
  if (exact) {
    return {
      id: exact.id,
      externalMessageId: exact.external_message_id,
      own: exact.client_idempotency_key !== null,
      timestamp: exact.timestamp,
    };
  }
  if (!conversationId) return null;
  // One message of this application can be several of Instagram's: a
  // caption sent ahead of its file, or a long text cut into pieces.
  const part = await tenantDb
    .selectFrom("messages")
    .select(["id", "external_message_id", "timestamp"])
    .where("channel_account_id", "=", channelAccountId)
    .where("conversation_id", "=", conversationId)
    .where("direction", "=", "outbound")
    .where(
      sql<boolean>`metadata @> ${JSON.stringify({ [PARTS_METADATA_KEY]: [messageId] })}::jsonb`,
    )
    .orderBy("timestamp", "desc")
    .executeTakeFirst();
  return part
    ? {
        id: part.id,
        externalMessageId: part.external_message_id,
        own: true,
        timestamp: part.timestamp,
      }
    : null;
}

/** A text as compared between a send and its echo. */
function comparable(value: string): string {
  // Instagram may hand a text back in another Unicode form or with its
  // whitespace tidied; neither makes it a different message.
  return value.normalize("NFC").replace(/\s+/g, " ").trim();
}

/** Which part of a send an echo is: the message itself, or a piece of it. */
function echoRole(
  echo: InstagramEcho,
  message: { normalized_type: string | null; text_content: string | null },
): "message" | "part" | null {
  const media = (message.normalized_type ?? "text") !== "text";
  if (echo.hasAttachments) return media ? "message" : null;
  const text = echo.text ? comparable(echo.text) : "";
  if (!text) return null;
  const pieces = splitInstagramText(message.text_content ?? "").map(comparable);
  const index = pieces.lastIndexOf(text);
  if (index < 0) return null;
  // A file's caption goes out before it; a long text is named after its
  // last piece.
  return !media && index === pieces.length - 1 ? "message" : "part";
}

/**
 * Whether an echo is the account's own send coming back, and if so, make
 * sure the send knows.
 *
 * Instagram reports every message of the account - those this application
 * sent and those a person typed in the Instagram app - the same way, and
 * (unlike Messenger) gives nothing to mark our own with. So an echo is ours
 * when its ID is one a send already recorded, or when it matches a send to
 * the same person whose answer has not arrived yet. For a send whose answer
 * never arrives, the echo is the only proof it went out, and settles it.
 */
async function claimEcho(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  echo: InstagramEcho,
): Promise<boolean> {
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", context.channelAccountId)
    .where("client_thread_key", "=", instagramThreadKey(echo.igsid))
    .executeTakeFirst();
  const stored = await findStoredMessage(
    tenantDb,
    context.channelAccountId,
    conversation?.id ?? null,
    echo.messageId,
  );
  if (stored) return stored.own;
  if (!conversation) return false;

  return tenantDb.transaction().execute(async (trx) => {
    // Sends to this person that are out and unanswered: still with the
    // dispatcher, or given up on as "outcome unknown".
    const candidates = await trx
      .selectFrom("outbound_message_intents as intent")
      .innerJoin("messages as message", "message.id", "intent.message_id")
      .select([
        "intent.id as intent_id",
        "intent.status as intent_status",
        "message.id as message_id",
        "message.normalized_type",
        "message.text_content",
        "message.metadata",
      ])
      .where("intent.channel_account_id", "=", context.channelAccountId)
      .where("intent.conversation_id", "=", conversation.id)
      .where("intent.operation", "=", "send")
      .where("intent.status", "in", ["dispatching", "uncertain"])
      .where(
        "intent.updated_at",
        ">",
        new Date(Date.now() - ECHO_SETTLE_WINDOW_MS),
      )
      .where("message.external_message_id", "is", null)
      .orderBy("intent.created_at")
      .forUpdate("intent")
      .execute();
    for (const candidate of candidates) {
      const role = echoRole(echo, candidate);
      if (!role) continue;
      const metadata = (candidate.metadata ?? {}) as Record<string, unknown>;
      if (role === "part") {
        await trx
          .updateTable("messages")
          .set({ metadata: appendPartId(echo.messageId) })
          .where("id", "=", candidate.message_id)
          .execute();
        return true;
      }
      // Already claimed by an earlier echo: this one is another message.
      if (
        typeof metadata[ECHO_METADATA_KEY] === "string" &&
        metadata[ECHO_METADATA_KEY] !== echo.messageId
      ) {
        continue;
      }
      const note = JSON.stringify({ [ECHO_METADATA_KEY]: echo.messageId });
      if (candidate.intent_status === "dispatching") {
        // The answer may still come; the dispatcher owns the outcome. The
        // ID is kept where the transport looks before it gives up.
        await trx
          .updateTable("messages")
          .set({
            metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${note}::jsonb`,
          })
          .where("id", "=", candidate.message_id)
          .execute();
        return true;
      }
      // Given up on. The echo proves it went out, and names it.
      const settled = await trx
        .updateTable("messages")
        .set({
          metadata: sql`(COALESCE(metadata, '{}'::jsonb) - 'error' - 'error_message') || ${note}::jsonb`,
          message_id: echo.messageId,
          external_message_id: echo.messageId,
          external_identity_scope: INSTAGRAM_MESSAGE_SCOPE,
          status: sql<"sent">`CASE WHEN status = 'pending' THEN 'sent' ELSE status END`,
        })
        .where("id", "=", candidate.message_id)
        .where("external_message_id", "is", null)
        .returning("id")
        .executeTakeFirst();
      if (!settled) continue;
      await trx
        .updateTable("outbound_message_intents")
        .set({
          status: "confirmed",
          last_error_code: null,
          updated_at: new Date(),
        })
        .where("id", "=", candidate.intent_id)
        .execute();
      await enqueueOutboundRealtimeFanout(
        trx,
        context.companyId,
        context.channelAccountId,
        conversation.id,
        candidate.message_id,
      );
      return true;
    }
    return false;
  });
}

/**
 * The events for something that happened to a message Instagram named.
 *
 * Nothing is produced for a message that is not stored here: an event for
 * it would wait in the retry queue for a message that never comes.
 */
async function referenceEvents(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  reference: InstagramMessageReference,
  /** Message IDs this same delivery is about to store. */
  arriving: ReadonlySet<string>,
): Promise<NormalizedChannelEvent[]> {
  if (arriving.has(reference.messageId)) {
    return instagramReferenceEvents(reference, reference.messageId, context);
  }
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", context.channelAccountId)
    .where("client_thread_key", "=", instagramThreadKey(reference.igsid))
    .executeTakeFirst();
  if (!conversation) return [];
  const stored = await findStoredMessage(
    tenantDb,
    context.channelAccountId,
    conversation.id,
    reference.messageId,
  );
  if (!stored?.externalMessageId) return [];
  const events = instagramReferenceEvents(
    reference,
    stored.externalMessageId,
    context,
  );
  if (reference.kind === "delete") {
    // A message with several files is stored as several; all of it goes.
    const parts = await tenantDb
      .selectFrom("messages")
      .select("external_message_id")
      .where("channel_account_id", "=", context.channelAccountId)
      .where("conversation_id", "=", conversation.id)
      .where("external_identity_scope", "=", INSTAGRAM_MESSAGE_SCOPE)
      .where(
        sql<boolean>`provider_metadata ->> 'partOf' = ${reference.messageId}`,
      )
      .limit(50)
      .execute();
    for (const part of parts) {
      if (!part.external_message_id) continue;
      events.push(
        ...instagramReferenceEvents(
          reference,
          part.external_message_id,
          context,
        ),
      );
    }
  }
  if (reference.kind === "read") {
    // Instagram names the last message the person saw. Everything the
    // account sent before it was seen as well.
    const earlier = await tenantDb
      .selectFrom("messages")
      .select("external_message_id")
      .where("channel_account_id", "=", context.channelAccountId)
      .where("conversation_id", "=", conversation.id)
      .where("direction", "=", "outbound")
      .where("external_identity_scope", "=", INSTAGRAM_MESSAGE_SCOPE)
      .where("external_message_id", "is not", null)
      .where("id", "!=", stored.id)
      .where("status", "in", ["pending", "sent", "delivered"])
      .where("timestamp", "<=", stored.timestamp)
      .orderBy("timestamp", "desc")
      .limit(MAX_READ_MESSAGES)
      .execute();
    for (const row of earlier) {
      if (!row.external_message_id) continue;
      events.push(
        ...instagramReferenceEvents(
          reference,
          row.external_message_id,
          context,
        ),
      );
    }
  }
  return events;
}

/** What a delivery leaves to do once its events are stored. */
interface DeliveryFollowUp {
  /** Messages sent from the Instagram app, now shown as outbound. */
  shown: InstagramEcho[];
  /** Unsends and edits of stored messages. */
  changed: Extract<
    NormalizedChannelEvent,
    { kind: "message.delete" | "message.edit" }
  >[];
}

/** Every event of a delivery, decided against what is stored. */
async function resolveDelivery(
  context: MetaNormalizationContext,
  normalization: InstagramNormalization,
): Promise<{ events: NormalizedChannelEvent[] } & DeliveryFollowUp> {
  const tenantDb = getTenantConnection(context.companyId);
  const events = [...normalization.events];
  const shown: InstagramEcho[] = [];
  for (const echo of normalization.echoes) {
    if (await claimEcho(tenantDb, context, echo)) continue;
    // Somebody answered from the Instagram app, or another tool did.
    events.push(...echo.events);
    shown.push(echo);
  }
  const arriving = new Set<string>();
  for (const event of events) {
    if (event.kind === "message.upsert") {
      arriving.add(event.payload.externalMessageId);
    }
  }
  const changed: DeliveryFollowUp["changed"] = [];
  for (const reference of normalization.references) {
    for (const event of await referenceEvents(
      tenantDb,
      context,
      reference,
      arriving,
    )) {
      events.push(event);
      if (event.kind === "message.delete" || event.kind === "message.edit") {
        changed.push(event);
      }
    }
  }
  return { events, shown, changed };
}

/**
 * Tell open screens that a stored message was unsent or edited.
 *
 * The processor records both, but announces neither, so without this the
 * change only appeared on the next reload.
 */
async function announceChange(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  event: DeliveryFollowUp["changed"][number],
): Promise<void> {
  const message = await tenantDb
    .selectFrom("messages as message")
    .innerJoin(
      "conversations as conversation",
      "conversation.id",
      "message.conversation_id",
    )
    .select([
      "message.id",
      "message.deleted_by_sender",
      "conversation.id as conversation_id",
      "conversation.legacy_contact_id",
    ])
    .where("message.channel_account_id", "=", context.channelAccountId)
    .where("message.external_identity_scope", "=", INSTAGRAM_MESSAGE_SCOPE)
    .where("message.external_message_id", "=", event.payload.externalMessageId)
    .executeTakeFirst();
  if (!message) return;
  if (event.kind === "message.delete") {
    await broadcastToConversationViewers(
      context.companyId,
      message.conversation_id,
      "message:deleted",
      {
        messageId: message.id,
        // The inbox row a thread is opened under, as the legacy event has it.
        conversationId: message.legacy_contact_id ?? message.conversation_id,
        threadId: message.conversation_id,
      },
    );
    return;
  }
  await tenantDb
    .transaction()
    .execute((trx) =>
      enqueueOutboundRealtimeFanout(
        trx,
        context.companyId,
        context.channelAccountId,
        message.conversation_id,
        message.id,
      ),
    );
}

/**
 * Move a conversation's place in the inbox list for a message that was sent
 * from the Instagram app. The processor stores such a message, but only an
 * inbound one advances the list.
 */
async function recordAppSentActivity(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  echo: InstagramEcho,
): Promise<void> {
  const message = await tenantDb
    .selectFrom("messages as message")
    .innerJoin(
      "conversations as conversation",
      "conversation.id",
      "message.conversation_id",
    )
    .leftJoin(
      "conversation_states as state",
      "state.conversation_id",
      "conversation.id",
    )
    .select([
      "conversation.id as conversation_id",
      "conversation.legacy_contact_id",
      "message.text_content",
      "message.timestamp",
      "state.last_message_at",
    ])
    .where("message.channel_account_id", "=", context.channelAccountId)
    .where("message.external_identity_scope", "=", INSTAGRAM_MESSAGE_SCOPE)
    .where("message.external_message_id", "=", echo.messageId)
    .executeTakeFirst();
  if (!message) return;
  // An echo delivered late must not put an old message on top.
  if (message.last_message_at && message.last_message_at >= message.timestamp) {
    return;
  }
  await tenantDb.transaction().execute((trx) =>
    recordOutboundConversationActivity(trx, {
      conversationId: message.conversation_id,
      contactId: message.legacy_contact_id,
      textContent: message.text_content,
      occurredAt: message.timestamp,
    }),
  );
}

/**
 * Store what Instagram says about a person where the inbox reads it.
 *
 * A webhook names nobody, only an ID. The name goes to the endpoint and,
 * while the customer record still has none, to that record: a name a
 * teammate typed is never replaced. Returns whether anything was learned.
 */
async function applyProfile(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  igsid: string,
  profile: { name?: string; username?: string } | null,
): Promise<boolean> {
  const username = profile?.username;
  const name = profile?.name?.trim().slice(0, 200) || username;
  if (!name) return false;
  const endpoint = await tenantDb
    .updateTable("contact_endpoints")
    .set({
      display_name: name,
      ...(username
        ? {
            // Kept here as well because every later sighting of the person
            // rewrites the address columns from the webhook, which has none.
            provider_metadata: sql`COALESCE(provider_metadata, '{}'::jsonb) || ${JSON.stringify({ [USERNAME_METADATA_KEY]: username })}::jsonb`,
            address_display: `@${username}`,
            normalized_address: username.toLowerCase(),
          }
        : {}),
      updated_at: new Date(),
    })
    .where("channel", "=", "instagram")
    .where("provider", "=", "meta_cloud")
    .where("channel_account_id", "=", channelAccountId)
    .where("identity_scope", "=", INSTAGRAM_USER_SCOPE)
    .where("external_id", "=", igsid)
    .returning("contact_id")
    .executeTakeFirst();
  if (!endpoint) return false;
  if (endpoint.contact_id) {
    await tenantDb
      .updateTable("contacts")
      .set({
        push_name: name,
        display_name: name,
        ...(username ? { username: username.toLowerCase() } : {}),
        updated_at: new Date(),
      })
      .where("id", "=", endpoint.contact_id)
      .where("push_name", "is", null)
      .execute();
  }
  await nameMessages(tenantDb, channelAccountId, igsid, name);
  return true;
}

/** Messages are stored as they arrive, before anyone has been looked up. */
async function nameMessages(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  igsid: string,
  name: string,
): Promise<void> {
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", channelAccountId)
    .where("client_thread_key", "=", instagramThreadKey(igsid))
    .executeTakeFirst();
  if (!conversation) return;
  await tenantDb
    .updateTable("messages")
    .set({ sender_name: name })
    .where("conversation_id", "=", conversation.id)
    .where("direction", "=", "inbound")
    .where("sender_name", "is", null)
    .execute();
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Follow-up work started by deliveries and still running.
 *
 * It runs after the webhook has been answered, so Meta is never kept
 * waiting on a profile lookup. Bounded: under a flood of deliveries the
 * optional part is skipped, and the avatar pass names people later.
 */
const backgroundWork = new Set<Promise<void>>();
const MAX_BACKGROUND_WORK = 50;

/** Resolves once every follow-up started so far has finished. For tests. */
export async function settleInstagramBackgroundWork(): Promise<void> {
  while (backgroundWork.size > 0) {
    await Promise.allSettled([...backgroundWork]);
  }
}

/**
 * Instagram messaging on the shared Meta foundation.
 *
 * An Instagram professional account is reached through the Facebook Page it
 * is linked to (the Messenger Platform's Instagram support): the Page's
 * access token sends and reads, messages are posted to the Page's node, and
 * webhooks arrive as `object: "instagram"` named by the account's ID.
 */
export function createInstagramMetaModule(
  app: MetaAppConfig,
  graph: MetaGraphClient,
): MetaChannelModule {
  /** Name the people who just wrote, and keep their handles in place. */
  async function nameSenders(
    tenantDb: Kysely<TenantDatabase>,
    context: MetaNormalizationContext,
    senders: readonly string[],
  ): Promise<void> {
    const known = await tenantDb
      .selectFrom("contact_endpoints")
      .select(["external_id", "display_name", "provider_metadata"])
      .where("channel_account_id", "=", context.channelAccountId)
      .where("identity_scope", "=", INSTAGRAM_USER_SCOPE)
      .where("external_id", "in", [...senders])
      .execute();
    const nameless: string[] = [];
    for (const igsid of senders) {
      const row = known.find((candidate) => candidate.external_id === igsid);
      const name = row?.display_name?.trim();
      if (!row) continue;
      if (!name) {
        if (nameless.length < MAX_PROFILE_LOOKUPS) nameless.push(igsid);
        continue;
      }
      const username = (row.provider_metadata ?? {})[USERNAME_METADATA_KEY];
      // The delivery that was just stored blanked the handle again.
      await applyProfile(tenantDb, context.channelAccountId, igsid, {
        name,
        username: typeof username === "string" ? username : undefined,
      });
    }
    if (nameless.length === 0) return;
    const accessToken = await readChannelCredential(
      tenantDb,
      context.companyId,
      context.channelAccountId,
      META_ACCESS_TOKEN_CREDENTIAL,
    );
    if (!accessToken) return;
    for (const igsid of nameless) {
      const profile = await getInstagramUserProfile(
        graph,
        accessToken,
        igsid,
        5_000,
      );
      if (
        !(await applyProfile(
          tenantDb,
          context.channelAccountId,
          igsid,
          profile,
        ))
      ) {
        continue;
      }
      const conversation = await tenantDb
        .selectFrom("conversations")
        .select(["id", "legacy_contact_id"])
        .where("channel_account_id", "=", context.channelAccountId)
        .where("client_thread_key", "=", instagramThreadKey(igsid))
        .executeTakeFirst();
      if (conversation) {
        // Open screens showed a nameless thread a moment ago.
        await broadcastToConversationViewers(
          context.companyId,
          conversation.id,
          "contact:updated",
          { contactId: conversation.legacy_contact_id ?? undefined },
        );
      }
    }
  }

  async function followUp(
    context: MetaNormalizationContext,
    senders: readonly string[],
    { shown, changed }: DeliveryFollowUp,
  ): Promise<void> {
    const tenantDb = getTenantConnection(context.companyId);
    // The events of this delivery are being applied as this runs; give the
    // rows a moment to exist.
    await pause(250);
    const step = async (name: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        // Best effort throughout: the avatar pass names whoever was missed,
        // and the next message moves the conversation in the list.
        logger.warn(
          {
            err: formatError(error),
            companyId: context.companyId,
            channelAccountId: context.channelAccountId,
          },
          `Instagram ${name} could not be applied`,
        );
      }
    };
    for (const echo of shown) {
      await step("app-sent message", () =>
        recordAppSentActivity(tenantDb, context, echo),
      );
    }
    for (const event of changed) {
      await step("message change", () =>
        announceChange(tenantDb, context, event),
      );
    }
    if (senders.length > 0) {
      await step("profile", () => nameSenders(tenantDb, context, senders));
    }
  }

  function startFollowUp(
    context: MetaNormalizationContext,
    senders: readonly string[],
    pending: DeliveryFollowUp,
  ): void {
    if (
      senders.length === 0 &&
      pending.shown.length === 0 &&
      pending.changed.length === 0
    ) {
      return;
    }
    if (backgroundWork.size >= MAX_BACKGROUND_WORK) return;
    const work = followUp(context, senders, pending).finally(() =>
      backgroundWork.delete(work),
    );
    backgroundWork.add(work);
  }

  /**
   * What the delivery being normalized leaves to do, for the follow-up the
   * adapter starts once it has the delivery's events. Keyed by the context
   * object the adapter passes to both hooks.
   */
  const pendingFollowUps = new WeakMap<
    MetaNormalizationContext,
    DeliveryFollowUp
  >();

  const adapter = new InstagramAdapter({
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
    resolveDelivery: async (context, normalization) => {
      const { events, ...pending } = await resolveDelivery(
        context,
        normalization,
      );
      pendingFollowUps.set(context, pending);
      return events;
    },
    observeDelivery: (context, senders) => {
      startFollowUp(
        context,
        senders,
        pendingFollowUps.get(context) ?? { shown: [], changed: [] },
      );
      pendingFollowUps.delete(context);
    },
    outboundTransport: new InstagramTransport(graph, ports),
  });

  return {
    channel: "instagram",
    webhookObject: "instagram",
    adapter,
    capabilitiesRevision: "instagram:v1",
    connectSchema,

    async resolveIdentity(input) {
      const { pageId, accessToken, humanAgent } = connectSchema.parse(input);
      if (!isMetaObjectId(pageId) || !isUsableMetaAccessToken(accessToken)) {
        throw new MetaConnectError(
          400,
          "The Page ID or the access token is not in the expected format.",
          "META_INPUT_INVALID",
        );
      }
      await assertTokenBelongsToApp(graph, app, accessToken);
      const token = await inspectMetaAccessToken(graph, app, accessToken);
      // Meta lists what a token may do. When it does, a missing permission
      // is named here rather than discovered as a silent inbox.
      const missing = INSTAGRAM_REQUIRED_PERMISSIONS.filter(
        (permission) => !token.scopes.includes(permission),
      );
      if (token.scopes.length > 0 && missing.length > 0) {
        throw new MetaConnectError(
          400,
          `This access token is missing the ${missing.join(", ")} permission${missing.length > 1 ? "s" : ""}. Generate a new Page access token with the permissions listed in the setup guide.`,
          "INSTAGRAM_PERMISSION_MISSING",
        );
      }
      if (
        token.expiresAt &&
        token.expiresAt - Date.now() / 1000 < MIN_TOKEN_LIFETIME_SECONDS
      ) {
        throw new MetaConnectError(
          400,
          "This access token expires within a day. Generate a long-lived Page access token as the setup guide describes.",
          "INSTAGRAM_TOKEN_SHORT_LIVED",
        );
      }
      const page = await getInstagramTokenPage(graph, accessToken);
      if (!page || page.id !== pageId) {
        // A user or system-user token answers `me` with a person. Instagram
        // messages are sent with the linked Page's own token.
        throw new MetaConnectError(
          400,
          "This is not the Page access token of that Page. Copy the token generated for the Facebook Page your Instagram account is linked to, not a user token, and check the Page ID.",
          "INSTAGRAM_TOKEN_NOT_FOR_PAGE",
        );
      }
      const account = await getInstagramAccountOfPage(
        graph,
        accessToken,
        page.id,
      );
      if (!account) {
        throw new MetaConnectError(
          400,
          "No Instagram professional account is linked to this Facebook Page, or the token may not see it. Link the account to the Page in Instagram or Meta Business Suite, then generate a new token.",
          "INSTAGRAM_ACCOUNT_NOT_LINKED",
        );
      }
      return {
        // What webhooks name the account by.
        externalAccountId: account.id,
        // The app is installed per Page. Recorded so anything else that
        // manages the same Page's subscription can see this account needs it.
        subscriptionKey: page.id,
        displayName: account.name ?? account.username ?? page.name,
        accessToken,
        providerMetadata: {
          connection: "facebook_page",
          pageId: page.id,
          pageName: page.name,
          ...(account.username ? { username: account.username } : {}),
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
      const pageId = pageIdOf(account.providerMetadata);
      if (!pageId) throw new Error("Instagram account has no linked Page");
      await subscribeInstagramPage(graph, accessToken, pageId, app.appId);
    },

    async unsubscribe(account, accessToken) {
      const pageId = pageIdOf(account.providerMetadata);
      if (!pageId) return;
      // The same Page can be connected as a Messenger account, here or in
      // another workspace, and that account lives on the same installation.
      const messenger = await db
        .selectFrom("channel_external_bindings")
        .select("id")
        .where("provider", "=", "meta_cloud")
        .where("channel", "=", "messenger")
        .where("external_account_id", "=", pageId)
        .where("state", "in", ["pending", "active"])
        .executeTakeFirst();
      if (messenger) return;
      await unsubscribeInstagramPage(graph, accessToken, pageId);
    },

    async downloadAttachment(request) {
      // The normalizer stored the CDN URL the webhook carried. It expires,
      // so the attachment queue fetches it as soon as the message is in;
      // without the token, and only from Meta's own hosts.
      const downloaded = await downloadInstagramAttachment(
        request.providerAttachmentId,
        request.maxBytes,
      );
      return {
        ...downloaded,
        fileName: instagramFileNameFromUrl(request.providerAttachmentId),
      };
    },

    async fetchAvatar(request) {
      if (!isInstagramScopedId(request.externalId)) return null;
      const profile: InstagramUserProfile | null =
        await getInstagramUserProfile(
          graph,
          request.accessToken,
          request.externalId,
        );
      // The same answer carries the name; this pass is what names anyone
      // the lookup at delivery time missed.
      await applyProfile(
        getTenantConnection(request.companyId),
        request.channelAccountId,
        request.externalId,
        profile,
      );
      return downloadInstagramProfilePicture(profile, request.maxBytes);
    },

    // No `lookupContact`: an Instagram account cannot write to someone who
    // has not written to it first.
  };
}
