/**
 * Message Send Routes
 *
 * Routes for sending, forwarding, and retrying messages.
 */

import { channelSendRefusal } from "../../services/channel-send-policy.service.js";
import {
  wakeChannelMessageDelivery,
  wakeChannelOutbound,
} from "../../services/channel-poller.js";
import type { TenantDatabase } from "@wateaminbox/database";
import { toDbDate } from "@wateaminbox/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { type Kysely, sql } from "kysely";
import type { z } from "zod";
import {
  shadowLinkedDeviceLegacyMutation,
  shadowLinkedDeviceWorkflow,
} from "../../channel-spine/providers/whatsapp-linked-device/shadow.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { buildOutboundMediaColumns } from "../../lib/message-formatters.js";
import { isConfirmedQuote } from "../../lib/message-quote.js";
import {
  buildCommandSubject,
  buildSendMessageCommand,
  MEDIA_MESSAGE_TYPES,
} from "../../lib/nats/index.js";
import { rateLimitConfig, rateLimitStore } from "../../lib/rate-limit-store.js";
import {
  forwardMessageSchema,
  sendMessageSchema,
} from "../../lib/schemas/index.js";
import {
  getAuthorizedMediaUrlOrNull,
  getPrivateMediaReference,
  resolveMediaKeyForCompany,
} from "../../lib/storage.js";
import { zValidator } from "../../lib/validator.js";
import { getRouteContext } from "../../middleware/context.js";
import { requireMessageSendPermission } from "../../middleware/message-send-policy.js";
import { createConditionalRateLimiter } from "../../middleware/rate-limit.js";
import { requireMessageVisibility } from "../../middleware/resource-visibility.js";
import { broadcastAutoAssignment } from "../../services/assignment-broadcast.service.js";
import { toAuthUserResponse } from "../../services/auth.service.js";
import {
  hasLeftConversation,
  isAwaitingAcceptance,
} from "../../services/conversation-acceptance.service.js";
import { enqueueOutboundRealtimeFanout } from "../../services/channel-message-fanout.service.js";
import { insertNeutralOutboundSend } from "../../services/channel-outbound.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "../../services/channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "../../services/channel-spine-readiness.service.js";
import {
  conversationIdForContact,
  resolveWorkflowContactId,
} from "../../services/channel-workflow.service.js";
import { enqueueCommand } from "../../services/command-outbox.service.js";
import { validateGroupMentionJids } from "../../services/group-mention.service.js";
import { reserveMediaReferences } from "../../services/media-reference-lock.js";
import { broadcastNewMessageToViewers } from "../../services/message-broadcast.service.js";
import {
  requireConversationSendAccess,
  requireSendAccess,
} from "../../services/send-access.service.js";
import { getActiveSessionId } from "../../services/whatsapp/session.js";
import {
  IncompleteForwardAlbumError,
  planForwardBatch,
} from "./forward-batch.js";

// Message send rate limiter: 60 requests per minute per user
const messageSendRateLimiter = createConditionalRateLimiter(
  {
    store: rateLimitStore,
    tier: rateLimitConfig.tiers.messaging.send,
    keyStrategy: "user",
    keyPrefix: "messaging-send",
  },
  rateLimitConfig.enabled,
);

type SendMessageBody = z.infer<typeof sendMessageSchema>;

/**
 * The conversation for a contact, building the bridge first when the contact
 * does not have one yet.
 *
 * The bridge is otherwise only ever written as a shadow of a legacy message,
 * so a contact that has never exchanged a message has no conversation row -
 * which is exactly the state the outbound "new chat" flow leaves behind, since
 * it inserts nothing but the `contacts` row. Under neutral write authority the
 * send needs that conversation, and refusing it here made the first outgoing
 * message to a new contact impossible while every later one succeeded.
 *
 * Unlike `shadowLinkedDeviceLegacyMutation`, this is not best-effort: the send
 * depends on the conversation, so a bridge that cannot be resolved fails the
 * request instead of being journalled. Every identity in the bridge is
 * deterministic and every write upserts, so two first sends racing each other
 * converge on the same conversation.
 */
async function ensureChannelConversationId(
  tenantDb: Kysely<TenantDatabase>,
  companyId: string,
  contactId: string,
): Promise<string | null> {
  const existing = await conversationIdForContact(tenantDb, contactId);
  if (existing) return existing;
  return tenantDb.transaction().execute(async (trx) => {
    const bridged = await shadowLinkedDeviceWorkflow(trx, companyId, contactId);
    return bridged.status === "ready" ? bridged.bridge.conversationId : null;
  });
}

async function sendChannelContactMessage(
  c: Context,
  contact: { id: string },
  body: SendMessageBody,
  mentionedJids?: string[],
) {
  const { tenantDb, user, companyId } = getRouteContext(c);
  const conversationId = await ensureChannelConversationId(
    tenantDb,
    companyId,
    contact.id,
  );
  if (!conversationId) return notFound(c, "Contact or JID");
  const conversation = await tenantDb
    .selectFrom("conversations as conversation")
    .innerJoin(
      "channel_accounts as account",
      "account.id",
      "conversation.channel_account_id",
    )
    .select([
      "conversation.channel_account_id",
      "account.channel",
      "account.provider",
    ])
    .where("conversation.id", "=", conversationId)
    .where("conversation.archived_at", "is", null)
    .executeTakeFirst();
  if (!conversation) return notFound(c, "Conversation");
  // This older route reaches channel accounts too. It applies the same
  // messaging-window and file-type rules as the conversation route, so a
  // message the adapter would refuse is not answered with "pending".
  const refusal = await channelSendRefusal(companyId, {
    conversationId,
    channelAccountId: conversation.channel_account_id,
    channel: conversation.channel,
    provider: conversation.provider,
    messageType: body.messageType,
    mediaUrl: body.mediaUrl,
  });
  if (refusal) return c.json(refusal.body, refusal.status);
  const storedMediaReference = body.mediaUrl
    ? getPrivateMediaReference(
        resolveMediaKeyForCompany(body.mediaUrl, companyId),
      )
    : null;
  let autoAssigned = false;
  let messageId = "";
  await tenantDb.transaction().execute(async (trx) => {
    await reserveMediaReferences(trx, companyId, [storedMediaReference]);
    const access = await requireConversationSendAccess(
      trx,
      conversationId,
      user.id,
    );
    autoAssigned = access.autoAssigned;
    let replyToExternalMessageId: string | null = null;
    if (body.replyToMessageId) {
      const quoted = await trx
        .selectFrom("messages")
        .select("external_message_id")
        .where("id", "=", body.replyToMessageId)
        .where("conversation_id", "=", conversationId)
        .executeTakeFirst();
      if (!quoted) throw new Error("quoted_missing");
      replyToExternalMessageId = quoted.external_message_id;
    }
    const inserted = await insertNeutralOutboundSend(trx, {
      companyId,
      actorUserId: user.id,
      contactId: contact.id,
      conversationId,
      channelAccountId: conversation.channel_account_id,
      content: body.content ?? "",
      messageType: body.messageType,
      mediaUrl: storedMediaReference,
      caseId: access.caseId,
      replyToMessageId: body.replyToMessageId,
      replyToExternalMessageId,
      mediaAlbum: body.mediaAlbum ?? null,
      mentionedJids: mentionedJids ?? null,
      idempotencyKey: crypto.randomUUID(),
    });
    messageId = inserted.messageId;
  });
  // Committed: dispatch now instead of on the pollers' next idle tick.
  wakeChannelOutbound();
  wakeChannelMessageDelivery("realtime");
  if (autoAssigned) {
    await broadcastAutoAssignment(tenantDb, companyId, contact.id, user.id);
  }
  const senderProfile = await toAuthUserResponse(user);
  const createdAt = toDbDate();
  return c.json({
    success: true,
    message: {
      id: messageId,
      conversationId: contact.id,
      contactId: contact.id,
      senderId: user.id,
      senderType: "user",
      sentByUserId: user.id,
      sentByUserName: user.name || user.email.split("@")[0],
      sentByUserAvatarUrl: senderProfile.avatarUrl,
      sentByUserGravatarUrl: senderProfile.gravatarUrl,
      messageType: body.messageType,
      content: body.content || "",
      status: "pending",
      createdAt,
      updatedAt: createdAt,
    },
    autoAssigned,
  });
}

export const sendRoutes = new Hono();

/**
 * POST / - Send a new message
 * Requires can_send_messages permission
 */
sendRoutes.post(
  "/",
  requireMessageSendPermission,
  messageSendRateLimiter,
  zValidator("json", sendMessageSchema),
  async (c) => {
    const { tenantDb, user, companyId } = getRouteContext(c);
    const body = c.req.valid("json");

    if (!body.content && body.messageType === "text") {
      return badRequest(c, "content is required for text messages");
    }

    // Media types require a media object; text must not carry one. The
    // explicit allow-list (not `!== "text"`) keeps the non-media
    // location/contact/reaction types from being misclassified as media
    // — the send schema uses the full messageType enum.
    if (MEDIA_MESSAGE_TYPES.includes(body.messageType) && !body.mediaUrl) {
      return badRequest(c, "mediaUrl is required for media messages");
    }
    if (body.messageType === "text" && body.mediaUrl) {
      return badRequest(c, "mediaUrl is not allowed for text messages");
    }

    const contactId =
      (await resolveWorkflowContactId(tenantDb, body.contactId)) ??
      body.contactId;
    // Get contact JID and connection ID
    const contact = await tenantDb
      .selectFrom("contacts")
      .select(["id", "jid", "is_group", "whatsapp_connection_id"])
      .where("id", "=", contactId)
      .executeTakeFirst();

    if (!contact) {
      return notFound(c, "Contact");
    }
    if (!contact.jid || !contact.whatsapp_connection_id) {
      return sendChannelContactMessage(c, contact, body);
    }

    // Send through the connection that owns this contact. Picking an arbitrary
    // connected account routes multi-account chats through the wrong worker.
    const connection = contact.whatsapp_connection_id
      ? await tenantDb
          .selectFrom("whatsapp_connections")
          .select(["id", "jid"])
          .where("id", "=", contact.whatsapp_connection_id)
          .where("status", "=", "connected")
          .executeTakeFirst()
      : null;

    if (!connection) {
      return badRequest(c, "The contact's WhatsApp connection is not active");
    }

    if (body.mentionedJids?.length && body.messageType !== "text") {
      return badRequest(c, "Mentions are currently supported in text messages");
    }
    if (
      body.mediaAlbum &&
      body.messageType !== "image" &&
      body.messageType !== "video"
    ) {
      return badRequest(c, "Albums support only image and video messages");
    }
    if (body.mediaAlbum && !body.mediaUrl) {
      return badRequest(c, "Album items require mediaUrl");
    }
    if (
      body.mediaAlbum &&
      ((body.messageType === "image" && body.mediaAlbum.imageCount === 0) ||
        (body.messageType === "video" && body.mediaAlbum.videoCount === 0))
    ) {
      return badRequest(c, "Album media type does not match its item counts");
    }
    const mentionValidation = await validateGroupMentionJids(
      tenantDb,
      { id: contact.id, jid: contact.jid, isGroup: contact.is_group },
      body.content ?? "",
      body.mentionedJids,
    );
    if (mentionValidation.error) {
      return badRequest(c, mentionValidation.error);
    }

    // Look up the WhatsApp message ID and sender for reply-to if provided
    let quotedWaMessageId: string | undefined;
    let quotedSenderJid: string | undefined;
    if (body.replyToMessageId) {
      const quotedMessage = await tenantDb
        .selectFrom("messages")
        .select(["message_id", "sender_jid", "from_me", "status"])
        .where("id", "=", body.replyToMessageId)
        .where("contact_id", "=", contact.id)
        .where("whatsapp_connection_id", "=", connection.id)
        .executeTakeFirst();
      if (!quotedMessage) return notFound(c, "Quoted message");
      if (!isConfirmedQuote(quotedMessage)) {
        return badRequest(
          c,
          "Wait for the quoted message to be confirmed before replying",
        );
      }
      quotedWaMessageId = quotedMessage?.message_id || undefined;

      if (quotedMessage?.from_me) {
        quotedSenderJid = connection.jid || undefined;
      } else {
        quotedSenderJid = quotedMessage?.sender_jid || contact.jid;
      }
    }

    // Every check above still runs: the connection is live, mentions name
    // real participants, the album is coherent, the quote is confirmed. Only
    // the write differs, so enabling the provider cannot change what this
    // route accepts - just which path records and dispatches it.
    const spineAuthorityForSend =
      await getChannelSpineWorkspaceAuthority(companyId);
    if (
      spineAuthorityForSend.writeAuthority === "neutral" &&
      isChannelProviderEnabled(
        spineAuthorityForSend,
        "whatsapp_linked_device",
      ) &&
      (await isChannelSpineTenantReady(tenantDb, companyId))
    ) {
      return sendChannelContactMessage(
        c,
        contact,
        body,
        mentionValidation.mentionedJids,
      );
    }

    // Create a pending message in database
    const messageId = crypto.randomUUID();
    const waMessageId = `pending_${messageId}`;
    const createdAt = toDbDate();
    const sessionId = await getActiveSessionId(tenantDb, connection.id);

    const sendCommand = await buildSendMessageCommand(
      companyId,
      sessionId,
      contact.jid,
      body.content || "",
      body.messageType,
      user.id,
      waMessageId,
      body.mediaUrl,
      quotedWaMessageId,
      quotedSenderJid,
      mentionValidation.mentionedJids,
      body.mediaAlbum,
    );

    const storedMediaReference = body.mediaUrl
      ? getPrivateMediaReference(
          resolveMediaKeyForCompany(body.mediaUrl, companyId),
        )
      : null;
    const spineAuthority = await getChannelSpineWorkspaceAuthority(companyId);
    let autoAssigned = false;
    await tenantDb.transaction().execute(async (trx) => {
      await reserveMediaReferences(trx, companyId, [storedMediaReference]);
      const result = await requireSendAccess(trx, contact.id, user.id);
      autoAssigned = result.autoAssigned;
      await trx
        .insertInto("messages")
        .values({
          id: messageId,
          whatsapp_connection_id: connection.id,
          contact_id: contact.id,
          message_id: waMessageId,
          from_me: true,
          sender_jid: connection.jid,
          message_type: body.messageType,
          content: body.content,
          media_url: storedMediaReference,
          ...buildOutboundMediaColumns(sendCommand),
          quoted_message_id: quotedWaMessageId || null,
          sent_by_user_id: user.id,
          status: "pending",
          timestamp: createdAt,
          created_at: createdAt,
          case_id: result.caseId,
        })
        .execute();
      await enqueueCommand(
        trx,
        buildCommandSubject(companyId, sessionId),
        sendCommand,
      );
      if (spineAuthority.dualWriteEnabled) {
        await shadowLinkedDeviceLegacyMutation(
          trx,
          companyId,
          contact.id,
          messageId,
        );
      }
    });
    if (autoAssigned) {
      await broadcastAutoAssignment(tenantDb, companyId, contact.id, user.id);
    }

    const senderProfile = await toAuthUserResponse(user);
    const formattedMessage = {
      id: messageId,
      messageId: waMessageId,
      whatsappMessageId: waMessageId,
      conversationId: contact.id,
      contactId: contact.id,
      senderId: user.id,
      senderType: "user" as const,
      sentByUserId: user.id,
      sentByUserName: user.name || user.email.split("@")[0],
      sentByUserAvatarUrl: senderProfile.avatarUrl,
      sentByUserGravatarUrl: senderProfile.gravatarUrl,
      messageType: body.messageType,
      content: body.content || "",
      metadata: body.mediaUrl
        ? {
            mediaUrl: body.mediaUrl,
            mediaAlbumId: body.mediaAlbum?.id,
            mediaAlbumIndex: body.mediaAlbum?.index,
            mediaAlbumCount: body.mediaAlbum?.count,
          }
        : undefined,
      replyToMessageId: body.replyToMessageId || undefined,
      status: "pending" as const,
      createdAt,
      updatedAt: createdAt,
    };

    await broadcastNewMessageToViewers(
      companyId,
      contact.id,
      {
        message: {
          ...formattedMessage,
          metadata: body.mediaUrl
            ? {
                mediaAvailable: true,
                mediaAlbumId: body.mediaAlbum?.id,
                mediaAlbumIndex: body.mediaAlbum?.index,
                mediaAlbumCount: body.mediaAlbum?.count,
              }
            : undefined,
        },
        conversationId: contact.id,
      },
      connection.id,
    );

    return c.json({
      success: true,
      message: formattedMessage,
      autoAssigned,
    });
  },
);

/**
 * POST /:id/forward - Forward a message to another contact
 * Requires can_send_messages permission
 */
sendRoutes.post(
  "/:id/forward",
  requireMessageSendPermission,
  requireMessageVisibility(),
  messageSendRateLimiter,
  zValidator("json", forwardMessageSchema),
  async (c) => {
    const { tenantDb, user, companyId } = getRouteContext(c);
    const messageId = c.req.param("id")!;
    const body = c.req.valid("json");

    // Get original message
    const originalMessage = await tenantDb
      .selectFrom("messages")
      .selectAll()
      .where("id", "=", messageId)
      .executeTakeFirst();

    if (!originalMessage) {
      return notFound(c, "Message");
    }

    // Get target contact
    const targetContact = await tenantDb
      .selectFrom("contacts")
      .select(["id", "jid", "whatsapp_connection_id"])
      .where("id", "=", body.targetContactId)
      .executeTakeFirst();

    if (!targetContact || !targetContact.jid) {
      return notFound(c, "Target contact or JID");
    }

    const connection = targetContact.whatsapp_connection_id
      ? await tenantDb
          .selectFrom("whatsapp_connections")
          .select(["id", "jid"])
          .where("id", "=", targetContact.whatsapp_connection_id)
          .where("status", "=", "connected")
          .executeTakeFirst()
      : null;

    if (!connection) {
      return badRequest(c, "The contact's WhatsApp connection is not active");
    }

    const sourceAlbumId =
      originalMessage.message_type === "image" ||
      originalMessage.message_type === "video"
        ? originalMessage.metadata?.mediaAlbumId
        : undefined;
    const albumCandidates =
      typeof sourceAlbumId === "string" && sourceAlbumId.trim().length > 0
        ? await tenantDb
            .selectFrom("messages")
            .selectAll()
            .where("contact_id", "=", originalMessage.contact_id)
            .where(
              sql<boolean>`metadata ->> 'mediaAlbumId' = ${sourceAlbumId.trim()}`,
            )
            .execute()
        : [originalMessage];

    let forwardBatch;
    try {
      forwardBatch = planForwardBatch(originalMessage, albumCandidates);
    } catch (error) {
      if (error instanceof IncompleteForwardAlbumError) {
        return badRequest(c, error.message);
      }
      throw error;
    }

    const sessionId = await getActiveSessionId(tenantDb, connection.id);
    const pendingMessages = await Promise.all(
      forwardBatch.map(async ({ source, mediaAlbum }) => {
        const id = crypto.randomUUID();
        const waMessageId = `pending_${id}`;
        const sendCommand = await buildSendMessageCommand(
          companyId,
          sessionId,
          targetContact.jid!,
          source.content || "",
          source.message_type,
          user.id,
          waMessageId,
          source.media_url || undefined,
          undefined,
          undefined,
          undefined,
          mediaAlbum,
        );
        return { id, waMessageId, source, sendCommand };
      }),
    );

    const spineAuthority = await getChannelSpineWorkspaceAuthority(companyId);
    let autoAssigned = false;
    await tenantDb.transaction().execute(async (trx) => {
      // Forwarded copies reuse the source messages' objects. Reserve the full
      // collection before inserting any row so the batch is all-or-nothing.
      await reserveMediaReferences(
        trx,
        companyId,
        pendingMessages.map(({ source }) => source.media_url),
      );
      const result = await requireSendAccess(
        trx,
        body.targetContactId,
        user.id,
      );
      autoAssigned = result.autoAssigned;
      for (const pending of pendingMessages) {
        await trx
          .insertInto("messages")
          .values({
            id: pending.id,
            whatsapp_connection_id: connection.id,
            contact_id: body.targetContactId,
            message_id: pending.waMessageId,
            from_me: true,
            sender_jid: connection.jid,
            message_type: pending.source.message_type,
            content: pending.source.content,
            media_url: pending.source.media_url,
            ...buildOutboundMediaColumns(pending.sendCommand),
            is_forwarded: true,
            sent_by_user_id: user.id,
            status: "pending",
            timestamp: toDbDate(),
            case_id: result.caseId,
          })
          .execute();
        await enqueueCommand(
          trx,
          buildCommandSubject(companyId, sessionId),
          pending.sendCommand,
        );
        if (spineAuthority.dualWriteEnabled) {
          await shadowLinkedDeviceLegacyMutation(
            trx,
            companyId,
            body.targetContactId,
            pending.id,
          );
        }
      }
    });
    if (autoAssigned) {
      await broadcastAutoAssignment(
        tenantDb,
        companyId,
        body.targetContactId,
        user.id,
      );
    }

    return c.json({
      success: true,
      forwardedMessageId: pendingMessages[0]!.id,
      forwardedMessageIds: pendingMessages.map(({ id }) => id),
      forwardedCount: pendingMessages.length,
      message: {
        id: pendingMessages[0]!.id,
        contactId: body.targetContactId,
        isForwarded: true,
      },
      autoAssigned,
    });
  },
);

/**
 * POST /:id/retry - Retry a failed message
 * Requires can_send_messages permission
 */
sendRoutes.post(
  "/:id/retry",
  requireMessageSendPermission,
  requireMessageVisibility(),
  messageSendRateLimiter,
  async (c) => {
    const { tenantDb, user, companyId } = getRouteContext(c);
    const messageId = c.req.param("id")!;

    // Get the original failed message
    const originalMessage = await tenantDb
      .selectFrom("messages")
      .selectAll()
      .where("id", "=", messageId)
      .executeTakeFirst();

    if (!originalMessage) {
      return notFound(c, "Message");
    }

    // Verify this is a user's failed message
    if (!originalMessage.from_me) {
      return badRequest(c, "Can only retry sent messages");
    }

    if (originalMessage.status !== "failed") {
      return badRequest(c, "Can only retry failed messages");
    }

    // A message sent through a channel account other than a linked WhatsApp
    // phone has no WhatsApp contact to resend to. Its send was queued as an
    // intent, and retrying puts that same intent back in the queue: the
    // message keeps its place in the thread and is not written a second time.
    const failedIntent = await tenantDb
      .selectFrom("outbound_message_intents as intent")
      .innerJoin(
        "channel_accounts as account",
        "account.id",
        "intent.channel_account_id",
      )
      .select([
        "intent.id",
        "intent.status",
        "intent.channel_account_id",
        "intent.conversation_id",
        "intent.normalized_payload",
        "account.channel",
        "account.provider",
      ])
      .where("intent.message_id", "=", messageId)
      .where("intent.operation", "=", "send")
      // `failed`: the send itself was refused. `confirmed` or `handed_off`:
      // the provider took the message and reported later that it could not
      // deliver it (WhatsApp does, with a `failed` status) - the message is
      // failed while its intent still says it was sent.
      .where("intent.status", "in", ["failed", "confirmed", "handed_off"])
      .where("account.legacy_whatsapp_connection_id", "is", null)
      .executeTakeFirst();
    if (failedIntent) {
      const previousStatus = failedIntent.status;
      const payloadType = failedIntent.normalized_payload?.messageType;
      // The rules a new send must pass apply to sending it again: the
      // messaging window may have closed since.
      const refusal = await channelSendRefusal(companyId, {
        conversationId: failedIntent.conversation_id,
        channelAccountId: failedIntent.channel_account_id,
        channel: failedIntent.channel,
        provider: failedIntent.provider,
        messageType: typeof payloadType === "string" ? payloadType : "text",
      });
      if (refusal) return c.json(refusal.body, refusal.status);
      if (await isAwaitingAcceptance(tenantDb, failedIntent.conversation_id)) {
        return c.json(
          {
            error:
              "This person has not accepted yet. You can write once they do.",
            code: "RECIPIENT_PENDING",
          },
          409,
        );
      }
      if (await hasLeftConversation(tenantDb, failedIntent.conversation_id)) {
        return c.json(
          {
            error: "This account is no longer in this conversation.",
            code: "CONVERSATION_LEFT",
          },
          409,
        );
      }
      await tenantDb.transaction().execute(async (trx) => {
        const requeued = await trx
          .updateTable("outbound_message_intents")
          .set({
            status: "pending",
            next_attempt_at: new Date(),
            last_error_code: null,
            lease_token: null,
            lease_expires_at: null,
            provider_request_id: null,
            // A send that failed part-way keeps the record of the parts the
            // customer already has, so they are not sent again. One the
            // provider accepted whole and failed later starts from nothing.
            ...(previousStatus === "failed"
              ? {}
              : {
                  normalized_payload: sql`normalized_payload - 'deliveredPartMessageIds'`,
                }),
            // A retry by a person starts the intent's retry window afresh.
            created_at: new Date(),
            updated_at: new Date(),
          })
          .where("id", "=", failedIntent.id)
          // Two people pressing Retry at once queue it once.
          .where("status", "=", previousStatus)
          .executeTakeFirst();
        if (Number(requeued.numUpdatedRows ?? 0) === 0) return;
        await trx
          .updateTable("messages")
          .set({
            status: "pending",
            // The reason belongs to the attempt that failed, not to this one.
            metadata: sql`COALESCE(metadata, '{}'::jsonb) - 'error' - 'error_message'`,
            // The provider's ID named the attempt it gave up on. The new
            // attempt gets a new one, and a late status for the old ID must
            // not be read as news about this one.
            ...(previousStatus === "failed"
              ? {}
              : { message_id: null, external_message_id: null }),
          })
          .where("id", "=", messageId)
          .execute();
        await enqueueOutboundRealtimeFanout(
          trx,
          companyId,
          failedIntent.channel_account_id,
          failedIntent.conversation_id,
          messageId,
        );
      });
      // Committed: dispatch now instead of on the pollers' next idle tick.
      wakeChannelOutbound();
      wakeChannelMessageDelivery("realtime");
      return c.json({
        success: true,
        message: {
          id: messageId,
          conversationId: failedIntent.conversation_id,
        },
        originalMessageId: messageId,
      });
    }

    // Get contact JID
    const contact = await tenantDb
      .selectFrom("contacts")
      .select(["id", "jid", "whatsapp_connection_id"])
      .where("id", "=", originalMessage.contact_id)
      .executeTakeFirst();

    if (!contact || !contact.jid) {
      return notFound(c, "Contact or JID");
    }

    const connection = contact.whatsapp_connection_id
      ? await tenantDb
          .selectFrom("whatsapp_connections")
          .select(["id", "jid"])
          .where("id", "=", contact.whatsapp_connection_id)
          .where("status", "=", "connected")
          .executeTakeFirst()
      : null;

    if (!connection) {
      return badRequest(c, "The contact's WhatsApp connection is not active");
    }

    // Create a new message entry for the retry
    const newMessageId = crypto.randomUUID();
    const waMessageId = `pending_${newMessageId}`;
    const sessionId = await getActiveSessionId(tenantDb, connection.id);

    // Look up the sender JID for reply context
    let quotedSenderJid: string | undefined;
    if (originalMessage.quoted_message_id) {
      const quotedMessage = await tenantDb
        .selectFrom("messages")
        .select(["from_me", "sender_jid"])
        .where("message_id", "=", originalMessage.quoted_message_id)
        .where("whatsapp_connection_id", "=", connection.id)
        .executeTakeFirst();
      if (quotedMessage?.from_me) {
        quotedSenderJid = connection.jid || undefined;
      } else {
        quotedSenderJid = quotedMessage?.sender_jid || contact.jid;
      }
    }

    const sendCommand = await buildSendMessageCommand(
      companyId,
      sessionId,
      contact.jid,
      originalMessage.content || "",
      originalMessage.message_type,
      user.id,
      waMessageId,
      originalMessage.media_url || undefined,
      originalMessage.quoted_message_id || undefined,
      quotedSenderJid,
    );

    const spineAuthority = await getChannelSpineWorkspaceAuthority(companyId);
    let autoAssigned = false;
    await tenantDb.transaction().execute(async (trx) => {
      // The retry copy reuses the failed message's object.
      await reserveMediaReferences(trx, companyId, [originalMessage.media_url]);
      const result = await requireSendAccess(trx, contact.id, user.id);
      autoAssigned = result.autoAssigned;
      await trx
        .insertInto("messages")
        .values({
          id: newMessageId,
          whatsapp_connection_id: connection.id,
          contact_id: originalMessage.contact_id,
          message_id: waMessageId,
          from_me: true,
          sender_jid: null,
          message_type: originalMessage.message_type,
          content: originalMessage.content,
          media_url: originalMessage.media_url,
          ...buildOutboundMediaColumns(sendCommand),
          quoted_message_id: originalMessage.quoted_message_id,
          sent_by_user_id: user.id,
          status: "pending",
          timestamp: toDbDate(),
          case_id: result.caseId,
        })
        .execute();
      await enqueueCommand(
        trx,
        buildCommandSubject(companyId, sessionId),
        sendCommand,
      );
      if (spineAuthority.dualWriteEnabled) {
        await shadowLinkedDeviceLegacyMutation(
          trx,
          companyId,
          contact.id,
          newMessageId,
        );
      }
    });
    if (autoAssigned) {
      await broadcastAutoAssignment(tenantDb, companyId, contact.id, user.id);
    }

    const [senderProfile, authorizedMediaUrl] = await Promise.all([
      toAuthUserResponse(user),
      getAuthorizedMediaUrlOrNull(originalMessage.media_url, companyId),
    ]);
    return c.json({
      success: true,
      message: {
        id: newMessageId,
        messageId: waMessageId,
        conversationId: originalMessage.contact_id,
        contactId: originalMessage.contact_id,
        senderId: user.id,
        senderType: "user",
        sentByUserId: user.id,
        sentByUserName: user.name || user.email.split("@")[0],
        sentByUserAvatarUrl: senderProfile.avatarUrl,
        sentByUserGravatarUrl: senderProfile.gravatarUrl,
        messageType: originalMessage.message_type,
        content: originalMessage.content || "",
        metadata: authorizedMediaUrl
          ? { mediaUrl: authorizedMediaUrl }
          : undefined,
        status: "pending",
        createdAt: toDbDate(),
        updatedAt: toDbDate(),
      },
      originalMessageId: messageId,
      autoAssigned,
    });
  },
);
