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
  instagramReferenceEvents,
  instagramThreadKey,
  isInstagramScopedId,
  isMetaObjectId,
  isUsableMetaAccessToken,
  fileNameFromUrl,
  type MetaGraphClient,
  MetaLocalFailureError,
  type MetaNormalizationContext,
  normalizeInstagramDelivery,
  splitInstagramText,
  subscribeInstagramPage,
  unsubscribeInstagramPage,
} from "@wateaminbox/adapter-meta";
import { db, type TenantDatabase } from "@wateaminbox/database";
import {
  assertNormalizedChannelEvent,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import { createHash } from "node:crypto";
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
import { applyNormalizedChannelEvent } from "../../application/event-processor.js";
import { META_ACCESS_TOKEN_CREDENTIAL, type MetaAppConfig } from "./config.js";
import {
  createMetaFollowUpLane,
  type MetaFollowUpJob,
  type MetaFollowUpOutcome,
  type MetaFollowUpRun,
  pendingFollowUps,
} from "./follow-up-lane.js";
import { type MetaChannelModule, MetaConnectError } from "./module.js";
import {
  assertTokenBelongsToApp,
  lastInboundAt,
  META_TOKEN_INVALID_STATUS,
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
/** People named per delivery. */
const MAX_PROFILE_SENDERS = 50;
/**
 * How far back a send whose answer was lost can still be claimed by its
 * echo. Instagram echoes within seconds; anything older is another message.
 */
const ECHO_SETTLE_WINDOW_MS = 15 * 60 * 1000;
/** The durable inbox scope of this channel's follow-up work. */
const FOLLOW_UP_SCOPE = "instagram:follow-up:v1";

/** `messages.metadata` key: the Instagram IDs one stored message is made of. */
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

  onTokenInvalid: markInstagramTokenInvalid,
};

/**
 * Meta said the token is dead: show the account as needing a new one.
 *
 * Only while it is still the account's current token. A send that was
 * already on its way with the old token must not switch off an account
 * whose token was replaced in the meantime.
 */
async function markInstagramTokenInvalid(
  target: { companyId: string; channelAccountId: string },
  accessToken: string,
): Promise<void> {
  try {
    const tenantDb = getTenantConnection(target.companyId);
    await tenantDb.transaction().execute(async (trx) => {
      const connected = await trx
        .selectFrom("channel_accounts")
        .select("id")
        .where("id", "=", target.channelAccountId)
        .where("channel", "=", "instagram")
        .where("provider", "=", "meta_cloud")
        .where("status", "=", "connected")
        .where("archived_at", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (!connected) return;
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
          // The shared status: the webhook keeps accepting messages for
          // such an account, and the connections page offers a new token.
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
      "Could not record Instagram credential failure",
    );
  }
}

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
  echo: Pick<InstagramEcho, "text" | "hasAttachments">,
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

type EchoDecision =
  /** One of our own sends; nothing to store. */
  | "ours"
  /** Sent from the Instagram app or another tool; store it. */
  | "foreign"
  /** A send of ours is still in flight; its answer will settle the question. */
  | "undecided";

/**
 * Whether an echo is the account's own send coming back.
 *
 * Instagram reports every message of the account - those this application
 * sent and those a person typed in the Instagram app - the same way, and
 * (unlike Messenger, whose sends carry a reference) gives nothing to mark
 * our own with. The decision is therefore made against what is stored, in
 * this order:
 *
 * 1. The ID is one a send of ours already has, or recorded as one of its
 *    parts: ours. A send that has its ID is never matched any other way, so
 *    a message typed in the app is never mistaken for it.
 * 2. A send of ours to this person is still with the dispatcher: undecided.
 *    Its answer arrives within seconds and brings the ID, which makes this
 *    case 1 or case 4. Nothing is guessed from the text meanwhile.
 * 3. A send to this person was given up on as "outcome unknown" and its
 *    content matches: ours, and the echo - the only proof that it went out -
 *    settles it.
 * 4. Otherwise: somebody else sent it.
 */
async function decideEcho(
  tenantDb: Kysely<TenantDatabase>,
  run: { companyId: string; channelAccountId: string; final: boolean },
  echo: Pick<InstagramEcho, "igsid" | "messageId" | "text" | "hasAttachments">,
): Promise<EchoDecision> {
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", run.channelAccountId)
    .where("client_thread_key", "=", instagramThreadKey(echo.igsid))
    .executeTakeFirst();
  const stored = await findStoredMessage(
    tenantDb,
    run.channelAccountId,
    conversation?.id ?? null,
    echo.messageId,
  );
  // Our own, or already stored as an app-sent message by an earlier run.
  if (stored) return "ours";
  if (!conversation) return "foreign";

  return tenantDb.transaction().execute(async (trx) => {
    const unanswered = await trx
      .selectFrom("outbound_message_intents as intent")
      .innerJoin("messages as message", "message.id", "intent.message_id")
      .select([
        "intent.id as intent_id",
        "intent.status as intent_status",
        "message.id as message_id",
        "message.normalized_type",
        "message.text_content",
      ])
      .where("intent.channel_account_id", "=", run.channelAccountId)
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
    // `final`: the echo has waited as long as it may; a send still shown as
    // in flight by then is treated like one that was given up on.
    if (
      !run.final &&
      unanswered.some((intent) => intent.intent_status === "dispatching")
    ) {
      return "undecided";
    }
    for (const candidate of unanswered) {
      const role = echoRole(echo, candidate);
      if (!role) continue;
      // A send still with the dispatcher keeps its outcome: the echo is
      // only noted as belonging to it, so it is not stored a second time.
      if (role === "part" || candidate.intent_status === "dispatching") {
        await trx
          .updateTable("messages")
          .set({ metadata: appendPartId(echo.messageId) })
          .where("id", "=", candidate.message_id)
          .execute();
        return "ours";
      }
      const settled = await trx
        .updateTable("messages")
        .set({
          metadata: sql`COALESCE(metadata, '{}'::jsonb) - 'error' - 'error_message'`,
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
        run.companyId,
        run.channelAccountId,
        conversation.id,
        candidate.message_id,
      );
      return "ours";
    }
    return "foreign";
  });
}

/** Whether something not stored yet could still bring a message in. */
async function messageMayStillArrive(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  conversationId: string | null,
): Promise<boolean> {
  // An echo waiting on a send, or not applied yet.
  const echo = await pendingFollowUps(
    tenantDb,
    FOLLOW_UP_SCOPE,
    channelAccountId,
  )
    .select("external_event_id")
    .where("kind", "=", "instagram.echo")
    .limit(1)
    .executeTakeFirst();
  if (echo) return true;
  if (!conversationId) return false;
  // A send whose answer, and so whose ID, is still outstanding.
  const send = await tenantDb
    .selectFrom("outbound_message_intents as intent")
    .innerJoin("messages as message", "message.id", "intent.message_id")
    .select("intent.id")
    .where("intent.channel_account_id", "=", channelAccountId)
    .where("intent.conversation_id", "=", conversationId)
    .where("intent.operation", "=", "send")
    .where("intent.status", "in", ["dispatching", "uncertain"])
    .where(
      "intent.updated_at",
      ">",
      new Date(Date.now() - ECHO_SETTLE_WINDOW_MS),
    )
    .where("message.external_message_id", "is", null)
    .limit(1)
    .executeTakeFirst();
  return Boolean(send);
}

/**
 * The events for something that happened to a message Instagram named, or
 * null when the message is not stored here.
 */
async function referenceEvents(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  reference: InstagramMessageReference,
  conversationId: string | null,
): Promise<NormalizedChannelEvent[] | null> {
  if (!conversationId) return null;
  const stored = await findStoredMessage(
    tenantDb,
    context.channelAccountId,
    conversationId,
    reference.messageId,
  );
  if (!stored?.externalMessageId) return null;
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
      .where("conversation_id", "=", conversationId)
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
      .where("conversation_id", "=", conversationId)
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

type MessageChangeEvent = Extract<
  NormalizedChannelEvent,
  { kind: "message.delete" | "message.edit" }
>;

/**
 * Tell open screens that a stored message was unsent or edited.
 *
 * The processor records both, but announces neither, so without this the
 * change only appeared on the next reload.
 */
async function announceChange(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  event: MessageChangeEvent,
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
  context: Pick<MetaNormalizationContext, "channelAccountId">,
  echo: Pick<InstagramEcho, "messageId">,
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

/**
 * How long a reaction, receipt, unsend or edit waits for a message that a
 * delivery racing with it may still be storing, when nothing else says the
 * message is on its way.
 */
const REFERENCE_GRACE_MS = 30_000;

/** Names the people of a delivery; set by the module, which has the client. */
let nameSenders:
  | ((
      tenantDb: Kysely<TenantDatabase>,
      context: { companyId: string; channelAccountId: string },
      senders: readonly string[],
    ) => Promise<void>)
  | null = null;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};

/** The stored events of a job, checked again before they are applied. */
function storedEvents(
  value: unknown,
  run: MetaFollowUpRun,
): NormalizedChannelEvent[] {
  const events: NormalizedChannelEvent[] = [];
  for (const candidate of Array.isArray(value) ? value : []) {
    assertNormalizedChannelEvent(candidate);
    if (
      candidate.companyId !== run.companyId ||
      candidate.channelAccountId !== run.channelAccountId ||
      candidate.provider !== "meta_cloud" ||
      candidate.channel !== "instagram"
    ) {
      throw new Error("Instagram follow-up event names another account");
    }
    events.push(candidate);
  }
  return events;
}

async function applyEcho(
  run: MetaFollowUpRun,
  payload: Record<string, unknown>,
): Promise<MetaFollowUpOutcome> {
  const echo = record(payload.echo);
  if (
    !isInstagramScopedId(echo.igsid) ||
    typeof echo.messageId !== "string" ||
    !echo.messageId
  ) {
    return "drop";
  }
  const decision = await decideEcho(run.tenantDb, run, {
    igsid: echo.igsid,
    messageId: echo.messageId,
    text: typeof echo.text === "string" ? echo.text : undefined,
    hasAttachments: echo.hasAttachments === true,
  });
  if (decision === "undecided") return "wait";
  if (decision === "ours") return "done";
  // Somebody answered from the Instagram app, or another tool did.
  for (const event of storedEvents(echo.events, run)) {
    await applyNormalizedChannelEvent(run.tenantDb, event);
  }
  await recordAppSentActivity(run.tenantDb, run, {
    messageId: echo.messageId,
  });
  return "done";
}

async function applyReference(
  run: MetaFollowUpRun,
  payload: Record<string, unknown>,
): Promise<MetaFollowUpOutcome> {
  const reference = record(
    payload.reference,
  ) as Partial<InstagramMessageReference>;
  if (
    !isInstagramScopedId(reference.igsid) ||
    typeof reference.messageId !== "string" ||
    typeof reference.stamp !== "string" ||
    !["read", "delete", "edit", "react", "unreact"].includes(
      String(reference.kind),
    )
  ) {
    return "drop";
  }
  const context: MetaNormalizationContext = {
    companyId: run.companyId,
    channelAccountId: run.channelAccountId,
    receivedAt:
      typeof payload.receivedAt === "string"
        ? payload.receivedAt
        : run.receivedAt.toISOString(),
  };
  const conversation = await run.tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", run.channelAccountId)
    .where("client_thread_key", "=", instagramThreadKey(reference.igsid))
    .executeTakeFirst();
  const events = await referenceEvents(
    run.tenantDb,
    context,
    reference as InstagramMessageReference,
    conversation?.id ?? null,
  );
  if (!events) {
    // Not stored. Worth another look only while something could still
    // bring the message in; otherwise it is a message from before the
    // account was connected, and waiting would never end.
    if (run.final) return "drop";
    if (Date.now() - run.receivedAt.getTime() < REFERENCE_GRACE_MS) {
      return "wait";
    }
    return (await messageMayStillArrive(
      run.tenantDb,
      run.channelAccountId,
      conversation?.id ?? null,
    ))
      ? "wait"
      : "drop";
  }
  for (const event of events) {
    await applyNormalizedChannelEvent(run.tenantDb, event);
    if (event.kind === "message.delete" || event.kind === "message.edit") {
      await announceChange(run.tenantDb, context, event);
    }
  }
  return "done";
}

async function applyFollowUp(
  run: MetaFollowUpRun,
): Promise<MetaFollowUpOutcome> {
  const payload = record(run.payload);
  switch (payload.type) {
    case "echo":
      return applyEcho(run, payload);
    case "reference":
      return applyReference(run, payload);
    case "profile": {
      const senders = (Array.isArray(payload.senders) ? payload.senders : [])
        .filter(isInstagramScopedId)
        .slice(0, MAX_PROFILE_SENDERS);
      try {
        await nameSenders?.(run.tenantDb, run, senders);
      } catch (error) {
        // Optional: the avatar pass names whoever this missed.
        logger.warn(
          {
            err: formatError(error),
            companyId: run.companyId,
            channelAccountId: run.channelAccountId,
          },
          "Instagram profile could not be applied",
        );
      }
      return "done";
    }
    default:
      return "drop";
  }
}

/**
 * Everything a delivery leaves to do beyond storing what people wrote:
 * echoes, reactions, receipts, unsends, edits and naming people.
 *
 * It is written to the tenant's event inbox before the webhook is
 * acknowledged and applied from there, so none of it is lost to a restart
 * and none of it holds up the answer to Meta. Messenger keeps its echo and
 * receipt work the same way, behind the same `reserveDeliveryFollowUp` hook.
 */
const followUpLane = createMetaFollowUpLane({
  scope: FOLLOW_UP_SCOPE,
  channel: "instagram",
  apply: applyFollowUp,
});

/** The follow-up jobs of one delivery. Exported for tests. */
export function instagramFollowUpJobs(
  normalization: InstagramNormalization,
  context: MetaNormalizationContext,
): MetaFollowUpJob[] {
  const jobs: MetaFollowUpJob[] = [];
  for (const echo of normalization.echoes) {
    jobs.push({
      key: `echo:${echo.messageId}`,
      kind: "echo",
      payload: { type: "echo", echo: { ...echo } },
    });
  }
  for (const reference of normalization.references) {
    jobs.push({
      key: `reference:${reference.kind}:${reference.igsid}:${reference.messageId}:${reference.stamp}`,
      kind: reference.kind,
      payload: {
        type: "reference",
        reference: { ...reference },
        receivedAt: context.receivedAt,
      },
    });
  }
  const senders = normalization.senders.slice(0, MAX_PROFILE_SENDERS);
  if (senders.length > 0) {
    jobs.push({
      // One per delivery: each delivery that stores a message of a person
      // rewrites their address from the webhook, which has no handle.
      key: `profile:${createHash("sha256")
        .update(
          JSON.stringify([
            senders,
            normalization.events.map((event) => event.eventId),
          ]),
        )
        .digest("hex")}`,
      kind: "profile",
      payload: { type: "profile", senders },
    });
  }
  return jobs;
}

/** Apply due follow-up work now. For tests and the poller. */
export function dispatchInstagramFollowUp() {
  return followUpLane.dispatch();
}

export function initializeInstagramFollowUp(): void {
  followUpLane.start();
}

export function shutdownInstagramFollowUp(): Promise<void> {
  return followUpLane.stop();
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
  nameSenders = async (tenantDb, context, senders) => {
    if (senders.length === 0) return;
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
  };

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
    hostResolvesFollowUp: true,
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

    async reserveDeliveryFollowUp(tenantDb, delivery, context) {
      await followUpLane.reserve(
        tenantDb,
        context.channelAccountId,
        instagramFollowUpJobs(
          normalizeInstagramDelivery(delivery, context),
          context,
        ),
      );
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
        fileName: fileNameFromUrl(request.providerAttachmentId),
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
