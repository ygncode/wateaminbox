import {
  attachmentRefusal,
  messagingWindowRefusal,
} from "../../services/channel-send-policy.service.js";
import {
  wakeChannelMessageDelivery,
  wakeChannelOutbound,
} from "../../services/channel-poller.js";
import { createHash } from "node:crypto";
import {
  isChannel,
  isChannelProvider,
  REMOTE_HISTORY_RESPONSE_TIMEOUT_MS,
  toDbDate,
  toISOString,
} from "@wateaminbox/shared";
import { Hono } from "hono";
import type { Kysely } from "kysely";
import { resolveAdapterCapabilities } from "../../channel-spine/application/adapter-registry.js";
import { channelAdapterRegistry } from "../../channel-spine/registry.js";
import { loadAlbumQuoteRows, pickAlbumQuote } from "../../lib/album-quotes.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { hydrateGroupSenderAvatars } from "../../lib/group-sender-avatars.js";
import {
  authorizeMessageMedia,
  buildOutboundMediaColumns,
  buildQuotedMessageData,
  formatMessagesForConversation,
  type MessageDbRow,
} from "../../lib/message-formatters.js";
import { isConfirmedQuote } from "../../lib/message-quote.js";
import { loadMessageReactions } from "../../lib/message-reactions.js";
import {
  buildCommandSubject,
  buildSendMessageCommand,
  MEDIA_MESSAGE_TYPES,
} from "../../lib/nats/index.js";
import {
  buildSnapshotQuote,
  loadSnapshotSenders,
} from "../../lib/quoted-snapshots.js";
import { successData, successWithMessage } from "../../lib/response.js";
import {
  listConversationMessagesQuerySchema,
  sendConversationMessageSchema,
} from "../../lib/schemas/index.js";
import {
  getPrivateMediaReference,
  resolveMediaKeyForCompany,
} from "../../lib/storage.js";
import { zValidator } from "../../lib/validator.js";
import { getRouteContext } from "../../middleware/context.js";
import {
  markDeprecatedMessageSend,
  requireMessageSendPermission,
} from "../../middleware/message-send-policy.js";
import { broadcastAutoAssignment } from "../../services/assignment-broadcast.service.js";
import { toAuthUserResponse } from "../../services/auth.service.js";
import {
  enqueueOutboundRealtimeFanout,
  recordOutboundConversationActivity,
} from "../../services/channel-message-fanout.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "../../services/channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "../../services/channel-spine-readiness.service.js";
import { resolveWorkflowContactId } from "../../services/channel-workflow.service.js";
import {
  enqueueCommand,
  enqueueSessionCommand,
} from "../../services/command-outbox.service.js";
import {
  ensureActiveCaseWithin,
  hasCaseHistory,
  reopenAsNewCaseForConversation,
} from "../../services/conversation-case.service.js";
import {
  ChannelGatewayError,
  requestGatewayHistory,
} from "../../services/channel-gateway.service.js";
import {
  hasLeftConversation,
  isAwaitingAcceptance,
} from "../../services/conversation-acceptance.service.js";
import { validateGroupMentionJids } from "../../services/group-mention.service.js";
import { reserveMediaReferences } from "../../services/media-reference-lock.js";
import { resolveThreadProvenance } from "../../services/message-provenance.service.js";
import {
  ChannelTemplateError,
  prepareTemplateSend,
} from "../../services/whatsapp-template.service.js";
import {
  requireConversationSendAccess,
  requireSendAccess,
} from "../../services/send-access.service.js";
import type { TenantDatabase } from "../../services/tenant.service.js";
import {
  getUserAvatarSources,
  getUserNames,
} from "../../services/user.service.js";
import { getActiveSessionId } from "../../services/whatsapp/session.js";

export const messageRoutes = new Hono();

/**
 * Fails a remote-history request that has gone unanswered for longer than
 * `REMOTE_HISTORY_RESPONSE_TIMEOUT_MS`, but only while the row still looks
 * stale.
 *
 * The caller reads the status with a plain SELECT that takes no lock, so a
 * retry POST (see `POST /conversations/:id/history`, which holds `forUpdate`)
 * can commit a fresh `requesting` between that read and this write. An
 * unguarded UPDATE would then overwrite the fresh state with `failed`, and
 * because the POST treats only a *fresh* `requesting` as already-pending, the
 * user gets a false "try again" button whose next click enqueues a second
 * `request_history` for a page that is already in flight. Re-checking the
 * freshness here keeps the loser of the race from writing at all: PostgreSQL
 * re-evaluates the predicate against the committed row once the lock is free.
 *
 * @returns `true` when this call performed the flip, so the caller can report
 * the state that actually survived rather than the one it read.
 */
export async function failStaleRemoteHistoryRequest(
  tenantDb: Kysely<TenantDatabase>,
  contactId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const staleRequestBefore = new Date(
    now.getTime() - REMOTE_HISTORY_RESPONSE_TIMEOUT_MS,
  );

  const flipped = await tenantDb
    .updateTable("contacts")
    .set({
      remote_history_status: "failed",
      remote_history_updated_at: toDbDate(now),
    })
    .where("id", "=", contactId)
    .where("remote_history_status", "=", "requesting")
    .where((eb) =>
      eb.or([
        eb("remote_history_updated_at", "is", null),
        eb("remote_history_updated_at", "<=", staleRequestBefore),
      ]),
    )
    .returning("id")
    .executeTakeFirst();

  return Boolean(flipped);
}

/**
 * GET /conversations/:id/messages - Get messages for a conversation/contact
 * Query params: limit, cursor (for pagination)
 */
messageRoutes.get(
  "/:id/messages",
  zValidator("query", listConversationMessagesQuerySchema),
  async (c) => {
    const { tenantDb, companyId } = getRouteContext(c);
    let contactId = c.req.param("id")!;
    const { limit, cursor } = c.req.valid("query");
    const authority = await getChannelSpineWorkspaceAuthority(companyId);
    const neutralConversation = authority.neutralReadsEnabled
      ? await tenantDb
          .selectFrom("conversations")
          .select(["id", "provider_status", "legacy_contact_id"])
          .where("id", "=", contactId)
          .where("archived_at", "is", null)
          .executeTakeFirst()
      : undefined;
    const historyConversationId = neutralConversation?.id;
    if (neutralConversation?.legacy_contact_id) {
      contactId = neutralConversation.legacy_contact_id;
    } else if (!historyConversationId) {
      contactId =
        (await resolveWorkflowContactId(tenantDb, contactId)) ?? contactId;
    }
    const contact = await tenantDb
      .selectFrom("contacts")
      .select(["remote_history_status", "remote_history_updated_at"])
      .where("id", "=", contactId)
      .executeTakeFirst();
    if (!contact && !historyConversationId) {
      return notFound(c, "Contact");
    }
    let remoteHistoryStatus = contact?.remote_history_status ?? "unknown";
    if (
      contact &&
      remoteHistoryStatus === "requesting" &&
      (!contact.remote_history_updated_at ||
        contact.remote_history_updated_at.getTime() <=
          Date.now() - REMOTE_HISTORY_RESPONSE_TIMEOUT_MS)
    ) {
      // Only report `failed` if this request actually wrote it: a refused flip
      // means a retry refreshed the row while this read was in flight, and the
      // contact is still waiting on the history it asked for.
      remoteHistoryStatus = (await failStaleRemoteHistoryRequest(
        tenantDb,
        contactId,
      ))
        ? "failed"
        : "requesting";
    }

    let query = tenantDb
      .selectFrom("messages")
      .selectAll()
      .$if(Boolean(historyConversationId), (qb) =>
        qb.where("conversation_id", "=", historyConversationId!),
      )
      .$if(!historyConversationId, (qb) =>
        qb.where("contact_id", "=", contactId),
      )
      .orderBy("timestamp", "desc")
      .orderBy("id", "desc")
      .limit(limit);

    if (cursor) {
      const cursorMessage = await tenantDb
        .selectFrom("messages")
        .select(["timestamp", "id"])
        .where("id", "=", cursor)
        .$if(Boolean(historyConversationId), (qb) =>
          qb.where("conversation_id", "=", historyConversationId!),
        )
        .$if(!historyConversationId, (qb) =>
          qb.where("contact_id", "=", contactId),
        )
        .executeTakeFirst();

      if (!cursorMessage) {
        return badRequest(c, "Invalid cursor");
      }

      query = query.where((eb) =>
        eb.or([
          eb("timestamp", "<", cursorMessage.timestamp),
          eb.and([
            eb("timestamp", "=", cursorMessage.timestamp),
            eb("id", "<", cursorMessage.id),
          ]),
        ]),
      );
    }

    const messages = await query.execute();
    const senderUserIds = messages
      .map((message) => message.sent_by_user_id)
      .filter((id): id is string => Boolean(id));
    const [userNames, userAvatarSources] = await Promise.all([
      getUserNames(senderUserIds),
      getUserAvatarSources(senderUserIds),
    ]);

    // Get quoted messages if any (for reply functionality)
    const quotedIds = messages
      .filter((m) => m.quoted_message_id)
      .map((m) => m.quoted_message_id as string);

    let quotedMessagesMap = new Map<
      string,
      ReturnType<typeof buildQuotedMessageData>
    >();
    if (quotedIds.length > 0) {
      const connectionIds = [
        ...new Set(
          messages
            .map((message) => message.whatsapp_connection_id)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      // A channel message belongs to a channel account, not a WhatsApp
      // connection. Its quote is looked up within that account: provider
      // message ids are only unique there.
      const channelAccountIds = [
        ...new Set(
          messages
            .filter((message) => !message.whatsapp_connection_id)
            .map((message) => message.channel_account_id)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      const quoted = [
        ...(connectionIds.length > 0
          ? await tenantDb
              .selectFrom("messages")
              .selectAll()
              .where("message_id", "in", quotedIds)
              .where("whatsapp_connection_id", "in", connectionIds)
              .execute()
          : []),
        ...(channelAccountIds.length > 0
          ? await tenantDb
              .selectFrom("messages")
              .selectAll()
              .where("message_id", "in", quotedIds)
              .where("whatsapp_connection_id", "is", null)
              .where("channel_account_id", "in", channelAccountIds)
              .execute()
          : []),
      ];

      const quotedUserNames = await getUserNames(
        quoted
          .map((message) => message.sent_by_user_id)
          .filter((id): id is string => Boolean(id)),
      );
      for (const [id, name] of quotedUserNames) userNames.set(id, name);

      quotedMessagesMap = new Map(
        quoted
          .filter((q) => q.message_id !== null)
          .map((q) => [
            q.message_id as string,
            buildQuotedMessageData(q as MessageDbRow, userNames),
          ]),
      );

      // A reply to a photo album quotes the album's parent id, which is never
      // stored as a row; resolve it to the album's first item instead.
      const albumRows = await loadAlbumQuoteRows(
        tenantDb,
        messages as MessageDbRow[],
        new Set(quotedMessagesMap.keys()),
      );
      for (const message of messages as MessageDbRow[]) {
        const key = message.quoted_message_id;
        if (!key || quotedMessagesMap.has(key)) continue;
        const album = pickAlbumQuote(albumRows, message);
        if (album) {
          quotedMessagesMap.set(key, buildQuotedMessageData(album, userNames));
        }
      }

      // Last resort: WhatsApp's own copy of the quote, carried on the reply.
      const snapshotReplies = (messages as MessageDbRow[]).filter(
        (message) =>
          message.quoted_message_id &&
          !quotedMessagesMap.has(message.quoted_message_id),
      );
      const snapshotSenders = await loadSnapshotSenders(
        tenantDb,
        snapshotReplies,
      );
      for (const message of snapshotReplies) {
        const snapshot = buildSnapshotQuote(message, snapshotSenders);
        if (snapshot && message.quoted_message_id) {
          quotedMessagesMap.set(message.quoted_message_id, snapshot);
        }
      }
    }

    // Channel-neutral replies reference the quoted row by its own id, not by
    // a provider message id, and carry no WhatsApp connection to scope by.
    // Resolved separately so a reply renders its quote on every channel.
    const neutralQuotedIds = [
      ...new Set(
        messages
          .map((message) => message.reply_to_message_id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (neutralQuotedIds.length > 0) {
      const neutralQuoted = await tenantDb
        .selectFrom("messages")
        .selectAll()
        .where("id", "in", neutralQuotedIds)
        // Scoped to this thread: a quote must never be resolved from a
        // conversation the reader is not currently authorized to read.
        .$if(Boolean(historyConversationId), (qb) =>
          qb.where("conversation_id", "=", historyConversationId!),
        )
        .execute();
      const neutralUserNames = await getUserNames(
        neutralQuoted
          .map((message) => message.sent_by_user_id)
          .filter((id): id is string => Boolean(id)),
      );
      for (const [id, name] of neutralUserNames) userNames.set(id, name);
      for (const quotedRow of neutralQuoted) {
        quotedMessagesMap.set(
          quotedRow.id,
          buildQuotedMessageData(quotedRow as MessageDbRow, userNames),
        );
      }
    }

    const reactionsMap = await loadMessageReactions(
      tenantDb,
      messages as MessageDbRow[],
    );

    // Map to frontend format using shared formatter
    const authorizedMessages = await authorizeMessageMedia(
      await hydrateGroupSenderAvatars(tenantDb, messages as MessageDbRow[]),
      companyId,
    );
    // Which thread each message arrived on. One query for the page: a merged
    // customer's page spans several threads, and the alternative is a lookup
    // per row on the hottest read in the product.
    const threads = await resolveThreadProvenance(
      tenantDb,
      authorizedMessages
        .map((message) => message.conversation_id)
        .filter((id): id is string => Boolean(id)),
    );
    const formattedMessages = formatMessagesForConversation(
      authorizedMessages,
      quotedMessagesMap,
      reactionsMap,
      userNames,
      userAvatarSources,
      threads,
    );

    return successData(c, {
      messages: formattedMessages,
      hasMore: messages.length === limit,
      nextCursor: messages.length > 0 ? messages[messages.length - 1].id : null,
      remoteHistoryStatus,
    });
  },
);

/**
 * POST /conversations/:id/history - Request the next remote history page from
 * the primary WhatsApp device after local database pages are exhausted.
 */
messageRoutes.post("/:id/history", async (c) => {
  const { tenantDb, companyId, user } = getRouteContext(c);
  const contactId = c.req.param("id");
  // A thread on a channel gateway asks the gateway. Anything else is a
  // WhatsApp contact and asks the primary phone, below.
  try {
    // A workspace still on the legacy path has no channel conversations to
    // look in.
    const queued = (await getChannelSpineWorkspaceAuthority(companyId))
      .neutralReadsEnabled
      ? await requestGatewayHistory(
          { tenantDb, companyId, userId: user.id },
          contactId,
        )
      : null;
    if (queued) {
      return successData(
        c,
        { ...queued, remoteHistoryStatus: "requesting" as const },
        202,
      );
    }
  } catch (error) {
    if (error instanceof ChannelGatewayError) {
      return c.json({ error: error.message }, error.status);
    }
    throw error;
  }
  const now = toDbDate();
  const staleRequestBefore = new Date(
    now.getTime() - REMOTE_HISTORY_RESPONSE_TIMEOUT_MS,
  );

  const result = await tenantDb.transaction().execute(async (trx) => {
    const contact = await trx
      .selectFrom("contacts")
      .select([
        "id",
        "jid",
        "whatsapp_connection_id",
        "remote_history_status",
        "remote_history_updated_at",
      ])
      .where("id", "=", contactId)
      .forUpdate()
      .executeTakeFirst();
    if (!contact?.jid || !contact.whatsapp_connection_id) {
      return { error: "This conversation is not linked to WhatsApp" } as const;
    }

    if (
      contact.remote_history_status === "exhausted" ||
      contact.remote_history_status === "unavailable"
    ) {
      return {
        error:
          contact.remote_history_status === "exhausted"
            ? "WhatsApp reports that no older messages remain"
            : "Older messages are not available from the primary phone",
      } as const;
    }
    if (
      contact.remote_history_status === "requesting" &&
      contact.remote_history_updated_at &&
      contact.remote_history_updated_at > staleRequestBefore
    ) {
      return { queued: true, alreadyPending: true } as const;
    }

    const connection = await trx
      .selectFrom("whatsapp_connections")
      .select("id")
      .where("id", "=", contact.whatsapp_connection_id)
      .where("status", "=", "connected")
      .executeTakeFirst();
    if (!connection) {
      return {
        error: "The contact's WhatsApp connection is not active",
      } as const;
    }

    const oldestMessage = await trx
      .selectFrom("messages")
      .select(["message_id", "from_me", "timestamp"])
      .where("contact_id", "=", contact.id)
      .where("whatsapp_connection_id", "=", connection.id)
      .where("message_id", "is not", null)
      .where("message_id", "not like", "pending_%")
      .orderBy("timestamp", "asc")
      .orderBy("created_at", "asc")
      .executeTakeFirst();
    if (!oldestMessage?.message_id) {
      return {
        error: "An existing WhatsApp message is required to load older history",
      } as const;
    }

    const sessionId = await getActiveSessionId(trx, connection.id);
    await trx
      .updateTable("contacts")
      .set({
        remote_history_status: "requesting",
        remote_history_updated_at: now,
        updated_at: now,
      })
      .where("id", "=", contact.id)
      .execute();
    await enqueueSessionCommand(trx, companyId, sessionId, (publisher) =>
      publisher.requestHistory({
        chatJid: contact.jid!,
        oldestMessageId: oldestMessage.message_id!,
        oldestFromMe: oldestMessage.from_me,
        oldestTimestamp: toISOString(oldestMessage.timestamp),
        count: 50,
      }),
    );
    return { queued: true, alreadyPending: false } as const;
  });

  if ("error" in result) {
    return badRequest(c, result.error);
  }
  return successData(
    c,
    {
      ...result,
      remoteHistoryStatus: "requesting" as const,
    },
    202,
  );
});

/**
 * POST /conversations/:id/messages - Send a new message
 * Requires can_send_messages permission
 */
messageRoutes.post(
  "/:id/messages",
  requireMessageSendPermission,
  markDeprecatedMessageSend,
  zValidator("json", sendConversationMessageSchema),
  async (c) => {
    const { tenantDb, user, companyId } = getRouteContext(c);
    const contactId = c.req.param("id");
    const {
      content: requestedContent,
      messageType,
      mediaUrl,
      replyToMessageId,
      mentionedJids,
      template,
    } = c.req.valid("json");
    // A template's text is the provider's, resolved below; until then the
    // message has no content of its own.
    let content = messageType === "template" ? "" : requestedContent;

    if ((messageType === "template") !== (template !== undefined)) {
      return badRequest(
        c,
        "A template message needs a template, and only a template message may carry one",
      );
    }
    if (messageType === "template" && mediaUrl) {
      return badRequest(c, "mediaUrl is not allowed for template messages");
    }
    if (!content && messageType === "text") {
      return badRequest(c, "content is required for text messages");
    }
    // Media types require a media object; text must not carry one. The
    // explicit allow-list (not `!== "text"`) keeps the non-media
    // location/contact types from being misclassified as media — the
    // conversation schema uses the full messageType enum.
    if (MEDIA_MESSAGE_TYPES.includes(messageType) && !mediaUrl) {
      return badRequest(c, "mediaUrl is required for media messages");
    }
    if (messageType === "text" && mediaUrl) {
      return badRequest(c, "mediaUrl is not allowed for text messages");
    }

    const authority = await getChannelSpineWorkspaceAuthority(companyId);
    const neutralConversation = await tenantDb
      .selectFrom("conversations as conversation")
      .innerJoin(
        "channel_accounts as account",
        "account.id",
        "conversation.channel_account_id",
      )
      // A linked-device account mirrors a WhatsApp connection, and the
      // connection row is the authority for whether that phone is online.
      .leftJoin(
        "whatsapp_connections as connection",
        "connection.id",
        "account.legacy_whatsapp_connection_id",
      )
      .select([
        "conversation.id",
        "conversation.kind",
        "conversation.channel_account_id",
        "conversation.legacy_contact_id",
        "conversation.external_thread_id",
        "account.channel",
        "account.provider",
        "account.status as account_status",
        "account.legacy_whatsapp_connection_id",
        "connection.status as connection_status",
      ])
      .where("conversation.id", "=", contactId)
      .where("conversation.archived_at", "is", null)
      .where("account.archived_at", "is", null)
      .executeTakeFirst();
    if (
      neutralConversation &&
      authority.writeAuthority === "neutral" &&
      isChannelProviderEnabled(authority, neutralConversation.provider)
    ) {
      if (
        !isChannel(neutralConversation.channel) ||
        !isChannelProvider(neutralConversation.provider) ||
        ![
          "telegram_bot",
          "whatsapp_linked_device",
          "external_gateway",
          "meta_cloud",
        ].includes(neutralConversation.provider) ||
        // A gateway account outlives the configuration that served it. With
        // no adapter registered for its channel there is nothing to send
        // through, and saying so now beats an intent that can never leave.
        !channelAdapterRegistry.has(
          neutralConversation.channel,
          neutralConversation.provider,
        )
      ) {
        return c.json(
          { error: "The channel adapter is not available for neutral writes" },
          503,
        );
      }
      if (!(await isChannelSpineTenantReady(tenantDb, companyId))) {
        return c.json({ error: "Channel storage indexes are not ready" }, 503);
      }
      // Refused before anything is stored or queued. On a network that
      // requires acceptance first, a message to someone who has not accepted
      // is not merely undelivered: it can cost the workspace its account.
      if (await isAwaitingAcceptance(tenantDb, neutralConversation.id)) {
        return c.json(
          {
            error:
              "This person has not accepted yet. You can write once they do.",
            code: "RECIPIENT_PENDING",
          },
          409,
        );
      }
      if (await hasLeftConversation(tenantDb, neutralConversation.id)) {
        return c.json(
          {
            error: "This account is no longer in this conversation.",
            code: "CONVERSATION_LEFT",
          },
          409,
        );
      }
      // The legacy path refuses a send to an inactive connection outright. The
      // neutral path would instead accept it and retry the intent every
      // fifteen minutes indefinitely, so the message sat "pending" in the
      // inbox looking sent. Refusing here keeps the two paths honest with the
      // sender about what happened.
      //
      // For a linked-device account the connection row is the authority, not
      // the mirrored account status. The mirror is only refreshed when a
      // message flows through the bridge, so a phone that reconnected quietly
      // left the mirror reading "disconnected" and this guard then blocked
      // every send from a workspace whose WhatsApp was in fact online.
      const sendStatus =
        neutralConversation.legacy_whatsapp_connection_id !== null
          ? neutralConversation.connection_status
          : neutralConversation.account_status;
      if (sendStatus !== "connected") {
        return badRequest(c, "This channel account is not connected");
      }
      const idempotencyKey = c.req.header("idempotency-key")?.trim();
      if (!idempotencyKey || idempotencyKey.length > 200) {
        return badRequest(c, "A valid Idempotency-Key header is required");
      }
      const capabilities = await resolveAdapterCapabilities(
        channelAdapterRegistry,
        neutralConversation.channel,
        neutralConversation.provider,
        {
          companyId,
          channelAccountId: neutralConversation.channel_account_id,
          conversationId: neutralConversation.id,
          now: new Date().toISOString(),
        },
      );
      const descriptor = capabilities.messageTypes.find(
        ({ type }) => type === messageType,
      );
      // The channel's messaging window is closed for this conversation.
      // Refused here, before anything is stored, with a code the composer
      // can act on. The adapter enforces the same rule again at dispatch.
      const windowRefusal = messagingWindowRefusal(capabilities, messageType);
      if (windowRefusal) {
        return c.json(windowRefusal.body, windowRefusal.status);
      }
      if (!descriptor?.enabled) {
        return badRequest(c, "Message type is not supported by this channel");
      }
      // A file the channel documents no way to send is refused now, with
      // the reason, rather than accepted and failed at dispatch.
      const fileRefusal = await attachmentRefusal(
        capabilities,
        messageType,
        mediaUrl,
        companyId,
      );
      if (fileRefusal) return c.json(fileRefusal.body, fileRefusal.status);
      // Group mentions are a capability, not a channel-wide prohibition.
      // Rejecting them outright made the neutral path unusable for WhatsApp
      // groups, which is where mentions are the whole point.
      if (mentionedJids?.length && !capabilities.actions.groupMentions) {
        return badRequest(c, "Mentions are not supported by this channel");
      }
      if (mentionedJids?.length && messageType !== "text") {
        return badRequest(
          c,
          "Mentions are currently supported in text messages",
        );
      }
      // The same participant check the legacy path runs. A JID that is not in
      // the group must not reach the worker just because the request asked
      // for it, and this route is the only place that knows the group.
      if (mentionedJids?.length) {
        const mentionTarget = await tenantDb
          .selectFrom("contacts")
          .select(["id", "jid", "is_group"])
          .where("id", "=", neutralConversation.legacy_contact_id)
          .executeTakeFirst();
        if (!mentionTarget?.jid) {
          return badRequest(c, "This conversation cannot carry mentions");
        }
        const mentionValidation = await validateGroupMentionJids(
          tenantDb,
          {
            id: mentionTarget.id,
            jid: mentionTarget.jid,
            isGroup: mentionTarget.is_group,
          },
          content ?? "",
          mentionedJids,
        );
        if (mentionValidation.error) {
          return badRequest(c, mentionValidation.error);
        }
      }
      // A template is named by the request and resolved against what the
      // provider holds: its text, its buttons and whether it is approved are
      // never taken from the client. What is stored is what will be sent.
      let providerTemplate: Record<string, unknown> | undefined;
      let templateMetadata: Record<string, unknown> = {};
      if (messageType === "template" && template) {
        if (!capabilities.templates) {
          return badRequest(c, "Message type is not supported by this channel");
        }
        try {
          const prepared = await prepareTemplateSend(
            tenantDb,
            companyId,
            neutralConversation.channel_account_id,
            template,
          );
          providerTemplate = prepared.template;
          content = prepared.previewText;
          templateMetadata = {
            templateName: prepared.name,
            templateLanguage: prepared.language,
          };
        } catch (error) {
          if (error instanceof ChannelTemplateError) {
            return c.json(
              { error: error.message, code: error.code },
              error.status,
            );
          }
          throw error;
        }
      }
      const storedMediaReference = mediaUrl
        ? getPrivateMediaReference(
            resolveMediaKeyForCompany(mediaUrl, companyId),
          )
        : null;
      const normalizedPayload = {
        messageType,
        textContent: content ?? "",
        actorUserId: user.id,
        sentByUserId: user.id,
        replyToExternalMessageId: null as string | null,
        template: providerTemplate,
        mentionedJids: mentionedJids?.length ? mentionedJids : undefined,
        attachments: storedMediaReference
          ? [{ ordinal: 0, storageUri: storedMediaReference }]
          : [],
      };
      if (replyToMessageId) {
        const quoted = await tenantDb
          .selectFrom("messages")
          .select("external_message_id")
          .where("id", "=", replyToMessageId)
          .where("conversation_id", "=", neutralConversation.id)
          .executeTakeFirst();
        if (!quoted?.external_message_id) return notFound(c, "Quoted message");
        normalizedPayload.replyToExternalMessageId = quoted.external_message_id;
      }
      const requestFingerprint = createHash("sha256")
        .update(JSON.stringify(normalizedPayload))
        .digest("hex");
      const previous = await tenantDb
        .selectFrom("outbound_message_intents")
        .select(["message_id", "request_fingerprint", "status"])
        .where(
          "channel_account_id",
          "=",
          neutralConversation.channel_account_id,
        )
        .where("operation", "=", "send")
        .where("idempotency_key", "=", idempotencyKey)
        .executeTakeFirst();
      if (previous) {
        if (previous.request_fingerprint !== requestFingerprint) {
          return conflict(c, "Idempotency-Key was reused with another request");
        }
        return successData(
          c,
          { messageId: previous.message_id, intentStatus: previous.status },
          202,
        );
      }
      const messageId = crypto.randomUUID();
      let neutralAutoAssigned = false;
      // A conversation that came in with imported history has no case: the
      // import opens none, because a case for messages from three weeks ago
      // starts an SLA clock that is already breached. The lifecycle has to
      // start somewhere, so the first reply starts it - only when the
      // conversation has never had a case at all. A thread whose last case
      // was resolved still refuses the send: reopening is an explicit,
      // audited action.
      //
      // A group has no customer row, so its cases are keyed by the
      // conversation and opened through the conversation's own path.
      if (
        !neutralConversation.legacy_contact_id &&
        !(await hasCaseHistory(tenantDb, neutralConversation.id))
      ) {
        await reopenAsNewCaseForConversation(
          tenantDb,
          {
            id: neutralConversation.id,
            isGroup: neutralConversation.kind !== "direct",
          },
          { companyId, openedBy: user.id, expectedMode: "open" },
        );
      }
      await tenantDb.transaction().execute(async (trx) => {
        await reserveMediaReferences(trx, companyId, [storedMediaReference]);
        if (
          neutralConversation.legacy_contact_id &&
          !(await hasCaseHistory(trx, neutralConversation.legacy_contact_id))
        ) {
          await ensureActiveCaseWithin(
            trx,
            {
              id: neutralConversation.legacy_contact_id,
              isGroup: neutralConversation.kind !== "direct",
            },
            { companyId, openedBy: user.id, reason: "" },
          );
        }
        const access = await requireConversationSendAccess(
          trx,
          neutralConversation.id,
          user.id,
        );
        neutralAutoAssigned = access.autoAssigned;
        await trx
          .insertInto("messages")
          .values({
            id: messageId,
            whatsapp_connection_id: null,
            contact_id: neutralConversation.legacy_contact_id,
            message_id: null,
            from_me: true,
            sender_jid: null,
            sender_name: user.name,
            sender_avatar_url: null,
            // The legacy enum has no template type; `normalized_type` below
            // carries it, and the formatter reports it from there.
            message_type: messageType === "template" ? "text" : messageType,
            content: content ?? "",
            media_url: storedMediaReference,
            media_mime_type: null,
            media_size: null,
            media_direct_path: null,
            media_key: null,
            media_file_sha256: null,
            media_file_enc_sha256: null,
            media_download_status: null,
            media_download_error: null,
            media_downloaded_at: null,
            quoted_message_id: null,
            sent_by_user_id: user.id,
            status: "pending",
            metadata: templateMetadata,
            timestamp: new Date(),
            case_id: access.caseId,
            channel_account_id: neutralConversation.channel_account_id,
            conversation_id: neutralConversation.id,
            external_message_id: null,
            external_identity_scope: null,
            client_idempotency_key: idempotencyKey,
            direction: "outbound",
            sender_participant_id: null,
            reply_to_message_id: replyToMessageId ?? null,
            provider_occurred_at: null,
            normalized_type: messageType,
            subject: null,
            text_content: content ?? null,
            sanitized_html_content: null,
            provider_metadata: {},
          })
          .execute();
        // Queued with the message, in the same transaction, so the sender's
        // own thread and chat list update without a reload. Without this the
        // message reached the provider and the recipient but no client was
        // ever told it existed.
        await enqueueOutboundRealtimeFanout(
          trx,
          companyId,
          neutralConversation.channel_account_id,
          neutralConversation.id,
          messageId,
        );
        await recordOutboundConversationActivity(trx, {
          conversationId: neutralConversation.id,
          contactId: neutralConversation.legacy_contact_id,
          textContent: content ?? null,
          occurredAt: new Date(),
        });
        await trx
          .insertInto("outbound_message_intents")
          .values({
            channel_account_id: neutralConversation.channel_account_id,
            conversation_id: neutralConversation.id,
            message_id: messageId,
            scheduled_message_id: null,
            operation: "send",
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
            normalized_payload: normalizedPayload,
            lease_token: null,
            lease_expires_at: null,
            provider_request_id: null,
            last_error_code: null,
          })
          .execute();
      });
      // Committed: dispatch now instead of on the pollers' next idle tick.
      wakeChannelOutbound();
      wakeChannelMessageDelivery("realtime");
      // Sending claims an unassigned conversation. Without telling the rest of
      // the team, their chat lists kept showing it unassigned until a reload,
      // which is how two people end up answering the same customer.
      if (neutralAutoAssigned && neutralConversation.legacy_contact_id) {
        await broadcastAutoAssignment(
          tenantDb,
          companyId,
          neutralConversation.legacy_contact_id,
          user.id,
        );
      }
      return successData(c, { messageId, intentStatus: "pending" }, 202);
    }

    // Everything below is the linked-device path, which has no templates.
    if (messageType === "template") {
      return badRequest(c, "Message type is not supported by this channel");
    }

    // Get contact JID and connection ID
    const contact = await tenantDb
      .selectFrom("contacts")
      .select(["id", "jid", "is_group", "whatsapp_connection_id"])
      .where("id", "=", contactId)
      .executeTakeFirst();

    if (!contact || !contact.jid) {
      return notFound(c, "Contact");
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

    if (mentionedJids?.length && messageType !== "text") {
      return badRequest(c, "Mentions are currently supported in text messages");
    }
    const mentionValidation = await validateGroupMentionJids(
      tenantDb,
      { id: contact.id, jid: contact.jid, isGroup: contact.is_group },
      content ?? "",
      mentionedJids,
    );
    if (mentionValidation.error) {
      return badRequest(c, mentionValidation.error);
    }

    // Look up the WhatsApp message ID and sender for reply-to if provided
    let quotedWaMessageId: string | undefined;
    let quotedSenderJid: string | undefined;
    if (replyToMessageId) {
      const quotedMessage = await tenantDb
        .selectFrom("messages")
        .select(["message_id", "sender_jid", "from_me", "status"])
        .where("id", "=", replyToMessageId)
        .where("contact_id", "=", contactId)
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

    // Create a pending message in database
    const messageId = crypto.randomUUID();
    const waMessageId = `pending_${messageId}`;
    const sessionId = await getActiveSessionId(tenantDb, connection.id);

    const sendCommand = await buildSendMessageCommand(
      companyId,
      sessionId,
      contact.jid,
      content ?? "",
      messageType,
      user.id,
      waMessageId,
      mediaUrl,
      quotedWaMessageId,
      quotedSenderJid,
      mentionValidation.mentionedJids,
    );
    const storedMediaReference = mediaUrl
      ? getPrivateMediaReference(resolveMediaKeyForCompany(mediaUrl, companyId))
      : null;
    let autoAssigned = false;
    await tenantDb.transaction().execute(async (trx) => {
      await reserveMediaReferences(trx, companyId, [storedMediaReference]);
      const result = await requireSendAccess(trx, contactId, user.id);
      autoAssigned = result.autoAssigned;
      await trx
        .insertInto("messages")
        .values({
          id: messageId,
          contact_id: contactId,
          whatsapp_connection_id: connection.id,
          message_id: waMessageId,
          from_me: true,
          sender_jid: connection.jid,
          message_type: messageType,
          content,
          media_url: storedMediaReference,
          ...buildOutboundMediaColumns(sendCommand),
          quoted_message_id: quotedWaMessageId || null,
          sent_by_user_id: user.id,
          status: "pending",
          timestamp: new Date(),
          created_at: new Date(),
          case_id: result.caseId,
        })
        .execute();
      await enqueueCommand(
        trx,
        buildCommandSubject(companyId, sessionId),
        sendCommand,
      );
    });
    if (autoAssigned) {
      await broadcastAutoAssignment(tenantDb, companyId, contactId, user.id);
    }

    const senderProfile = await toAuthUserResponse(user);
    return successWithMessage(c, "Message queued", {
      message: {
        id: messageId,
        messageId: waMessageId,
        conversationId: contactId,
        contactId,
        senderId: user.id,
        senderType: "user",
        sentByUserId: user.id,
        sentByUserName: user.name || user.email.split("@")[0],
        sentByUserAvatarUrl: senderProfile.avatarUrl,
        sentByUserGravatarUrl: senderProfile.gravatarUrl,
        messageType,
        content: content ?? "",
        metadata: mediaUrl ? { mediaUrl } : undefined,
        replyToMessageId: replyToMessageId || undefined,
        status: "pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      autoAssigned,
    });
  },
);
