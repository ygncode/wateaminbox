import { createHash } from "node:crypto";
import type { TenantDatabase } from "@wateaminbox/database";
import {
  assertNormalizedChannelEvent,
  type ExternalConversationReference,
  type ExternalEndpointReference,
  isDurableChannelEvent,
  type MessageUpsertEventPayload,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import type { Kysely, Transaction } from "kysely";
import { sql } from "kysely";
import {
  wakeChannelAttachmentFetch,
  wakeChannelEventRetry,
  wakeChannelMessageDelivery,
} from "../../services/channel-poller.js";
import { openOrReopenCaseForInboundConversation } from "../../services/conversation-case.service.js";
import {
  isSuppressionEnforced,
  recordSuppressedInbound,
  resolveInboundPolicy,
} from "./contact-policy.js";

export interface AppliedChannelEvent {
  outcome: "applied" | "duplicate" | "transient";
  conversationId?: string;
  messageId?: string;
  /**
   * The event was accepted but deliberately not stored: its sender is a
   * blocked customer. The inbox row is marked applied, so a provider retry or
   * replay stays a no-op.
   */
  suppressed?: true;
}

export class ChannelEventIdentityCollisionError extends Error {}
export class ChannelEventAccountMismatchError extends Error {}

/** The code stored for an event whose message this workspace does not hold. */
export const MESSAGE_DEPENDENCY_MISSING = "message_dependency_missing";
/** The code of such an event once it has stopped being retried. */
export const MESSAGE_DEPENDENCY_EXPIRED = "message_dependency_expired";
/**
 * How long an event may wait for the message it is about, from when it was
 * first received.
 *
 * A status or a reaction can overtake its message by seconds, which is what
 * the retry is for. One that names a message this workspace will never hold
 * (sent by another tool on the same number, or before the account was
 * connected) would otherwise be retried every fifteen minutes for ever, and
 * such events arrive in volume. After this long the event is quarantined.
 *
 * Age alone decides, never the number of attempts: a provider that delivers
 * the same event again while it waits (a gateway resends within seconds)
 * adds attempts, and must not shorten the wait.
 */
export const MESSAGE_DEPENDENCY_MAX_AGE_MINUTES = 60;

/** An event about a message that is not stored (yet, or ever). */
export class ChannelEventDependencyMissingError extends Error {
  constructor() {
    super(MESSAGE_DEPENDENCY_MISSING);
    this.name = "ChannelEventDependencyMissingError";
  }
}

/** PostgreSQL's SQLSTATE of a failed statement, when the error carries one. */
function sqlState(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

/**
 * Whether storing an event failed for a reason that is the same on every
 * attempt: the data itself is unacceptable (SQLSTATE class 22, a data
 * exception such as an invalid text or JSON value; class 23, an integrity
 * violation; class 54, a program limit such as an identifier too long to
 * index), or the event contradicts what is stored.
 *
 * A caller that could not even reserve such an event must not ask the
 * provider to send it again: the redelivery fails the same way, for ever.
 * Everything else (a lost connection, a timeout, a full pool) is a fault
 * that passes.
 */
export function isDeterministicChannelEventFailure(error: unknown): boolean {
  if (
    error instanceof ChannelEventIdentityCollisionError ||
    error instanceof ChannelEventAccountMismatchError
  ) {
    return true;
  }
  const state = sqlState(error);
  return (
    state !== null &&
    (state.startsWith("22") || state.startsWith("23") || state.startsWith("54"))
  );
}

/**
 * Record events as received without applying them.
 *
 * One statement for the whole batch, so a provider that delivers hundreds of
 * updates at once can be answered as soon as they are durable; each event is
 * then applied by {@link applyNormalizedChannelEvent} (which finds the
 * reservation) or, failing that, by the retry poller. Rows are stamped in
 * the order given, so the poller applies leftovers in delivery order.
 *
 * Returns the IDs of the events that were new. An event already known is
 * left exactly as it is - its stored form is the one that gets applied -
 * so a provider that sends a delivery twice can never turn a waiting event
 * into an identity collision.
 */
export async function reserveNormalizedChannelEvents(
  tenantDb: Kysely<TenantDatabase>,
  events: readonly NormalizedChannelEvent[],
  /**
   * When the retry poller may first take these events. A caller that is
   * about to apply them itself passes a moment ahead, so the two do not
   * work on the same rows at once.
   */
  notBefore?: Date,
): Promise<Set<string>> {
  const durable = events.filter((event) => {
    assertNormalizedChannelEvent(event);
    return isDurableChannelEvent(event);
  });
  const reserved = new Set<string>();
  const base = Date.now();
  for (let offset = 0; offset < durable.length; offset += RESERVE_BATCH_SIZE) {
    const batch = durable.slice(offset, offset + RESERVE_BATCH_SIZE);
    const inserted = await tenantDb
      .insertInto("channel_event_inbox")
      .values(
        batch.map((event, index) => ({
          channel_account_id: event.channelAccountId,
          external_event_scope: event.provider,
          external_event_id: event.eventId,
          kind: event.kind,
          payload_digest: channelEventPayloadDigest(event),
          normalized_event: event as unknown as Record<string, unknown>,
          last_error_code: null,
          applied_at: null,
          received_at: new Date(base + offset + index),
          ...(notBefore ? { next_attempt_at: notBefore } : {}),
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .returning("external_event_id")
      .execute();
    for (const row of inserted) reserved.add(row.external_event_id);
  }
  return reserved;
}
const RESERVE_BATCH_SIZE = 500;

/**
 * Durable, idempotent application of one minimized normalized event. Reserving
 * the inbox identity is intentionally a separate commit: a crash leaves due
 * work behind instead of losing the event with the domain transaction.
 */
export async function applyNormalizedChannelEvent(
  tenantDb: Kysely<TenantDatabase>,
  event: NormalizedChannelEvent,
  /**
   * `reserved`: the caller has just recorded this event with
   * {@link reserveNormalizedChannelEvents}, so it is not reserved again.
   */
  options: { reserved?: boolean } = {},
): Promise<AppliedChannelEvent> {
  const wakes = new Set<QueuedWake>();
  let result: AppliedChannelEvent;
  try {
    result = await applyChannelEventOnce(
      tenantDb,
      event,
      wakes,
      options.reserved === true,
    );
  } catch (error) {
    // A recorded failure is already rescheduled at least 5 s ahead (or
    // quarantined), so the retry poller finds it on its normal cadence;
    // waking it would only spend a burst of empty probes. Only an event whose
    // failure could not be recorded may still be due now.
    if (wakes.has("eventRetry")) wakeChannelEventRetry();
    throw error;
  }
  // Committed: wake only the queues that actually received a row, so they
  // pick it up now rather than on their next idle tick. Wakes are only an
  // optimisation; the pollers find these rows without them.
  if (result.outcome === "applied") fireQueuedWakes(wakes);
  return result;
}

/** A queue that received a row while an event was applied. */
type QueuedWake =
  | "deliveryRealtime"
  | "deliveryPush"
  | "attachmentFetch"
  | "eventRetry";

/**
 * Wakes collected by the transaction that queued the rows, fired only after
 * it commits. Keyed by the transaction object every helper receives.
 */
const queuedWakes = new WeakMap<object, Set<QueuedWake>>();

function queueWake(trx: Transaction<TenantDatabase>, wake: QueuedWake): void {
  queuedWakes.get(trx)?.add(wake);
}

/** Exported for tests: fire the wakes collected for one applied event. */
export function fireQueuedWakes(wakes: ReadonlySet<QueuedWake>): void {
  const realtime = wakes.has("deliveryRealtime");
  const push = wakes.has("deliveryPush");
  if (realtime && push) wakeChannelMessageDelivery();
  else if (realtime) wakeChannelMessageDelivery("realtime");
  else if (push) wakeChannelMessageDelivery("push");
  if (wakes.has("attachmentFetch")) wakeChannelAttachmentFetch();
}

async function applyChannelEventOnce(
  tenantDb: Kysely<TenantDatabase>,
  event: NormalizedChannelEvent,
  wakes: Set<QueuedWake>,
  alreadyReserved = false,
): Promise<AppliedChannelEvent> {
  assertNormalizedChannelEvent(event);
  if (!isDurableChannelEvent(event)) return { outcome: "transient" };

  const digest = channelEventPayloadDigest(event);
  // A reserved event's row is read, locked and compared with this digest
  // inside the transaction below, which is all the reservation would check.
  if (!alreadyReserved) {
    const reserved = await reserveInboxEvent(tenantDb, event, digest);
    if (reserved === "duplicate") return { outcome: "duplicate" };
  }

  try {
    return await tenantDb.transaction().execute(async (trx) => {
      // Collect into a per-attempt set: a rolled-back attempt queued nothing.
      const attempt = new Set<QueuedWake>();
      queuedWakes.set(trx, attempt);
      const inbox = await trx
        .selectFrom("channel_event_inbox")
        .select(["status", "payload_digest"])
        .where("channel_account_id", "=", event.channelAccountId)
        .where("external_event_scope", "=", event.provider)
        .where("external_event_id", "=", event.eventId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (inbox.payload_digest !== digest) {
        throw new ChannelEventIdentityCollisionError(
          "event identity was reused with another payload",
        );
      }
      if (inbox.status === "applied") return { outcome: "duplicate" };
      if (inbox.status === "quarantined") {
        throw new ChannelEventIdentityCollisionError("event is quarantined");
      }

      await requireMatchingAccount(trx, event);
      const applied = await applyDurableEvent(trx, event);
      await trx
        .updateTable("channel_event_inbox")
        .set({
          status: "applied",
          applied_at: new Date(),
          last_error_code: null,
          attempts: sql`attempts + 1`,
        })
        .where("channel_account_id", "=", event.channelAccountId)
        .where("external_event_scope", "=", event.provider)
        .where("external_event_id", "=", event.eventId)
        .execute();
      for (const wake of attempt) wakes.add(wake);
      return { outcome: "applied", ...applied };
    });
  } catch (error) {
    try {
      await recordApplicationFailure(tenantDb, event, error);
    } catch (recordError) {
      // The inbox row keeps its reservation time and may be due now.
      wakes.add("eventRetry");
      throw recordError;
    }
    throw error;
  }
}

async function reserveInboxEvent(
  db: Kysely<TenantDatabase>,
  event: NormalizedChannelEvent,
  digest: string,
): Promise<"reserved" | "duplicate"> {
  const inserted = await db
    .insertInto("channel_event_inbox")
    .values({
      channel_account_id: event.channelAccountId,
      external_event_scope: event.provider,
      external_event_id: event.eventId,
      kind: event.kind,
      payload_digest: digest,
      normalized_event: event as unknown as Record<string, unknown>,
      last_error_code: null,
      applied_at: null,
    })
    .onConflict((oc) => oc.doNothing())
    .returning("external_event_id")
    .executeTakeFirst();
  if (inserted) return "reserved";

  const existing = await db
    .selectFrom("channel_event_inbox")
    .select(["status", "payload_digest"])
    .where("channel_account_id", "=", event.channelAccountId)
    .where("external_event_scope", "=", event.provider)
    .where("external_event_id", "=", event.eventId)
    .executeTakeFirstOrThrow();
  if (existing.payload_digest !== digest) {
    await db
      .updateTable("channel_event_inbox")
      .set({
        status: "quarantined",
        last_error_code: "event_identity_collision",
      })
      .where("channel_account_id", "=", event.channelAccountId)
      .where("external_event_scope", "=", event.provider)
      .where("external_event_id", "=", event.eventId)
      .execute();
    throw new ChannelEventIdentityCollisionError(
      "event identity was reused with another payload",
    );
  }
  return existing.status === "applied" ? "duplicate" : "reserved";
}

async function requireMatchingAccount(
  trx: Transaction<TenantDatabase>,
  event: NormalizedChannelEvent,
): Promise<void> {
  const account = await trx
    .selectFrom("channel_accounts")
    .select(["channel", "provider", "archived_at"])
    .where("id", "=", event.channelAccountId)
    .executeTakeFirst();
  if (
    !account ||
    account.archived_at ||
    account.channel !== event.channel ||
    account.provider !== event.provider
  ) {
    throw new ChannelEventAccountMismatchError(
      "event does not match an active channel account",
    );
  }
}

async function applyDurableEvent(
  trx: Transaction<TenantDatabase>,
  event: NormalizedChannelEvent,
): Promise<{
  conversationId?: string;
  messageId?: string;
  suppressed?: true;
}> {
  switch (event.kind) {
    case "account.status":
      await trx
        .updateTable("channel_accounts")
        .set({
          status: event.payload.status,
          provider_status: event.payload.providerStatus ?? null,
          last_sync_at: new Date(),
          updated_at: new Date(),
        })
        .where("id", "=", event.channelAccountId)
        .execute();
      return {};
    case "endpoint.upsert":
      await ensureEndpoint(
        trx,
        event,
        event.payload.endpoint,
        event.payload.providerMetadata,
      );
      return {};
    case "conversation.upsert": {
      const conversationId = await ensureConversation(
        trx,
        event,
        event.payload.conversation,
        event.payload.providerStatus,
        event.payload.providerMetadata,
      );
      return { conversationId };
    }
    case "participant.upsert":
    case "participant.remove":
      return applyParticipantMutation(trx, event);
    case "message.upsert":
      return applyMessageUpsert(trx, event);
    case "message.edit":
    case "message.delete":
      return applyMessageMutation(trx, event);
    case "reaction.upsert":
    case "reaction.delete":
      return applyReactionMutation(trx, event);
    case "delivery.update":
      return applyDeliveryUpdate(trx, event);
    case "attachment.available":
    case "attachment.failed":
      return applyAttachmentEvent(trx, event);
    case "sync.checkpoint":
      return applySyncCheckpoint(trx, event);
    case "endpoint.state":
      await applyEndpointState(trx, event);
      return {};
    default:
      throw new Error(`unsupported_durable_event:${event.kind}`);
  }
}

async function applyParticipantMutation(
  trx: Transaction<TenantDatabase>,
  event: Extract<
    NormalizedChannelEvent,
    { kind: "participant.upsert" | "participant.remove" }
  >,
): Promise<{ conversationId?: string }> {
  if (event.kind === "participant.remove" && event.payload.isSelf === true) {
    return applyAccountLeft(trx, event);
  }
  const conversationId = await ensureConversation(
    trx,
    event,
    event.payload.conversation,
  );
  const endpointId = event.payload.endpoint
    ? await ensureEndpoint(trx, event, event.payload.endpoint)
    : null;
  if (!endpointId && !event.payload.workspaceUserId) {
    throw new Error("participant_identity_missing");
  }
  if (event.kind === "participant.remove") {
    await trx
      .updateTable("conversation_participants")
      .set({
        left_at: new Date(
          event.payload.leftAt ?? event.providerOccurredAt ?? event.receivedAt,
        ),
        updated_at: new Date(),
      })
      .where("conversation_id", "=", conversationId)
      .$if(Boolean(endpointId), (qb) =>
        qb.where("contact_endpoint_id", "=", endpointId!),
      )
      .$if(Boolean(event.payload.workspaceUserId), (qb) =>
        qb.where("workspace_user_id", "=", event.payload.workspaceUserId!),
      )
      .execute();
    return { conversationId };
  }
  const existing = await trx
    .selectFrom("conversation_participants")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .$if(Boolean(endpointId), (qb) =>
      qb.where("contact_endpoint_id", "=", endpointId!),
    )
    .$if(Boolean(event.payload.workspaceUserId), (qb) =>
      qb.where("workspace_user_id", "=", event.payload.workspaceUserId!),
    )
    .where("participant_kind", "=", event.payload.participantKind)
    .executeTakeFirst();
  if (existing) {
    await trx
      .updateTable("conversation_participants")
      .set({
        role: event.payload.role,
        is_self: event.payload.isSelf,
        left_at: null,
        provider_metadata: event.payload.providerMetadata ?? {},
        updated_at: new Date(),
      })
      .where("id", "=", existing.id)
      .execute();
  } else {
    await trx
      .insertInto("conversation_participants")
      .values({
        conversation_id: conversationId,
        contact_endpoint_id: endpointId,
        workspace_user_id: event.payload.workspaceUserId ?? null,
        participant_kind: event.payload.participantKind,
        role: event.payload.role,
        is_self: event.payload.isSelf,
        joined_at: event.payload.joinedAt
          ? new Date(event.payload.joinedAt)
          : null,
        left_at: null,
        provider_metadata: event.payload.providerMetadata ?? {},
      })
      .execute();
  }
  if (event.payload.isSelf && event.payload.participantKind === "account") {
    // The account is in the conversation: one it had left is back.
    await trx
      .updateTable("conversations")
      .set({ archived_at: null, updated_at: new Date() })
      .where("id", "=", conversationId)
      .where("archived_at", "is not", null)
      .execute();
  }
  return { conversationId };
}

/**
 * The account itself left a conversation. Recorded on the account's own
 * participant row, which is created here if the channel never reported one,
 * and the conversation is archived.
 *
 * A conversation the inbox does not hold is left alone: leaving a group
 * nobody ever saw here is not a reason to start showing it.
 */
async function applyAccountLeft(
  trx: Transaction<TenantDatabase>,
  event: Extract<NormalizedChannelEvent, { kind: "participant.remove" }>,
): Promise<{ conversationId?: string }> {
  if (!event.payload.endpoint) throw new Error("participant_identity_missing");
  const conversation = await trx
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", event.channelAccountId)
    .where("client_thread_key", "=", event.payload.conversation.clientThreadKey)
    .executeTakeFirst();
  if (!conversation) return {};
  const endpointId = await ensureEndpoint(trx, event, event.payload.endpoint);
  const leftAt = new Date(
    event.payload.leftAt ?? event.providerOccurredAt ?? event.receivedAt,
  );
  const updated = await trx
    .updateTable("conversation_participants")
    .set({ left_at: leftAt, is_self: true, updated_at: new Date() })
    .where("conversation_id", "=", conversation.id)
    .where("contact_endpoint_id", "=", endpointId)
    .executeTakeFirst();
  if (Number(updated.numUpdatedRows ?? 0) === 0) {
    await trx
      .insertInto("conversation_participants")
      .values({
        conversation_id: conversation.id,
        contact_endpoint_id: endpointId,
        workspace_user_id: null,
        participant_kind: "account",
        role: "member",
        is_self: true,
        joined_at: null,
        left_at: leftAt,
        provider_metadata: {},
      })
      .execute();
  }
  // Nobody can answer there any more, so it leaves the inbox. Its messages
  // are kept, and it comes back if the account does.
  await trx
    .updateTable("conversations")
    .set({ archived_at: leftAt, updated_at: new Date() })
    .where("id", "=", conversation.id)
    .where("archived_at", "is", null)
    .execute();
  return { conversationId: conversation.id };
}

async function applyMessageUpsert(
  trx: Transaction<TenantDatabase>,
  event: Extract<NormalizedChannelEvent, { kind: "message.upsert" }>,
): Promise<
  | { conversationId: string; messageId: string }
  | { conversationId: string; suppressed: true }
> {
  const payload = event.payload;
  const conversationId = await ensureConversation(
    trx,
    event,
    payload.conversation,
  );
  const senderEndpointId = payload.sender
    ? await ensureEndpoint(trx, event, payload.sender)
    : null;
  // Only an inbound sender is a customer candidate. An outbound message's
  // sender is the workspace, and adopting it would make the business its own
  // customer; those conversations resolve from their participants instead,
  // on this message or on the first reply.
  const contactId = await attachWorkflowContact(
    trx,
    conversationId,
    payload.direction === "inbound" ? senderEndpointId : null,
  );
  // Someone who writes has, on any network, accepted being written to. So a
  // message from a person still marked as pending ends the wait, whether or
  // not the channel ever reports the acceptance on its own.
  if (payload.direction === "inbound" && senderEndpointId) {
    await trx
      .updateTable("endpoint_account_states")
      .set({ provider_status: "reachable", updated_at: new Date() })
      .where("channel_account_id", "=", event.channelAccountId)
      .where("contact_endpoint_id", "=", senderEndpointId)
      .where("provider_status", "=", "pending")
      .execute();
  }
  const occurredAt = new Date(event.providerOccurredAt ?? event.receivedAt);
  const existing = await trx
    .selectFrom("messages")
    .select(["id", "provider_occurred_at", "conversation_id"])
    .where("channel_account_id", "=", event.channelAccountId)
    .where("external_identity_scope", "=", payload.externalIdentityScope)
    .where("external_message_id", "=", payload.externalMessageId)
    .executeTakeFirst();

  // The channel says where a message is. When it reports a stored message
  // in another thread, the message follows: a channel that starts dividing
  // one group into several threads would otherwise leave everything said
  // before in the thread it began in. Both threads' summaries follow too.
  if (existing && existing.conversation_id !== conversationId) {
    await moveMessage(trx, existing, conversationId, contactId);
  }

  if (
    existing?.provider_occurred_at &&
    occurredAt.getTime() < existing.provider_occurred_at.getTime()
  ) {
    return { conversationId, messageId: existing.id };
  }

  // Customer suppression gate (contact blocking, phase 2). Only a new inbound
  // message is gated: one already stored predates the block and keeps
  // receiving its own edits. Everything above is identity bookkeeping (the
  // conversation, endpoint and customer link) and is kept, so the block stays
  // attached to the right person; nothing that would surface the message is.
  let silenced = false;
  if (
    !existing &&
    payload.direction === "inbound" &&
    (await isSuppressionEnforced(trx))
  ) {
    const conversationKind = (
      await trx
        .selectFrom("conversations")
        .select("kind")
        .where("id", "=", conversationId)
        .executeTakeFirstOrThrow()
    ).kind;
    const policy = await resolveInboundPolicy(trx, {
      channelAccountId: event.channelAccountId,
      senderEndpointId,
      conversationKind,
      now: occurredAt,
    });
    if (policy.action === "drop") {
      if (policy.contactId) {
        await recordSuppressedInbound(trx, {
          contactId: policy.contactId,
          channel: event.channel,
        });
      }
      return { conversationId, suppressed: true };
    }
    silenced = policy.action === "silence";
  }

  const values = {
    whatsapp_connection_id: null,
    contact_id: contactId,
    message_id: payload.externalMessageId,
    from_me: payload.direction === "outbound",
    sender_jid: payload.sender?.externalId ?? null,
    sender_name: payload.sender?.displayName ?? null,
    sender_avatar_url: null,
    message_type: legacyMessageType(payload.normalizedType),
    content: payload.textContent ?? payload.sanitizedHtmlContent ?? "",
    media_url: payload.attachments?.[0]?.storageUri ?? null,
    media_mime_type: payload.attachments?.[0]?.contentType ?? null,
    media_size: payload.attachments?.[0]?.byteSize ?? null,
    media_direct_path: null,
    media_key: null,
    media_file_sha256: null,
    media_file_enc_sha256: null,
    media_download_status: null,
    media_download_error: null,
    media_downloaded_at: null,
    quoted_message_id: payload.replyToExternalMessageId ?? null,
    sent_by_user_id: payload.sentByUserId ?? null,
    status:
      payload.direction === "outbound"
        ? ("sent" as const)
        : ("delivered" as const),
    // Kept on the row so that everything announcing this message later (the
    // realtime fanout runs after this transaction) can tell it is history.
    metadata: {
      ...(payload.historySync === true ? { historySync: true } : {}),
      ...presentationMetadata(payload.providerMetadata),
    },
    timestamp: occurredAt,
    case_id: null,
    channel_account_id: event.channelAccountId,
    conversation_id: conversationId,
    external_message_id: payload.externalMessageId,
    external_identity_scope: payload.externalIdentityScope,
    client_idempotency_key: null,
    direction: payload.direction,
    sender_participant_id: null,
    reply_to_message_id: null,
    provider_occurred_at: occurredAt,
    normalized_type: payload.normalizedType,
    subject: payload.subject ?? null,
    text_content: payload.textContent ?? null,
    sanitized_html_content: payload.sanitizedHtmlContent ?? null,
    provider_metadata: payload.providerMetadata ?? {},
  };
  const messageId = existing
    ? existing.id
    : (
        await trx
          .insertInto("messages")
          .values(values)
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
  if (existing) {
    await trx
      .updateTable("messages")
      .set({
        conversation_id: conversationId,
        sender_jid: payload.sender?.externalId ?? null,
        sender_name: payload.sender?.displayName ?? null,
        message_type: legacyMessageType(payload.normalizedType),
        content: payload.textContent ?? payload.sanitizedHtmlContent ?? "",
        quoted_message_id: payload.replyToExternalMessageId ?? null,
        // Who in the workspace sent a message is known only to the
        // application. A provider reporting the same message again (an echo,
        // a history import) names no one, and must not erase it: the reply
        // would turn into one "sent from the phone".
        ...(payload.sentByUserId
          ? { sent_by_user_id: payload.sentByUserId }
          : {}),
        timestamp: occurredAt,
        direction: payload.direction,
        provider_occurred_at: occurredAt,
        normalized_type: payload.normalizedType,
        subject: payload.subject ?? null,
        text_content: payload.textContent ?? null,
        sanitized_html_content: payload.sanitizedHtmlContent ?? null,
        provider_metadata: payload.providerMetadata ?? {},
      })
      .where("id", "=", messageId)
      .execute();
  }

  if (senderEndpointId && payload.sender) {
    const participantId = await ensureParticipant(
      trx,
      conversationId,
      senderEndpointId,
      payload.sender,
    );
    await trx
      .updateTable("messages")
      .set({ sender_participant_id: participantId })
      .where("id", "=", messageId)
      .execute();
    await trx
      .insertInto("message_participants")
      .values({
        message_id: messageId,
        ordinal: 0,
        role: "from",
        contact_endpoint_id: senderEndpointId,
        address_snapshot:
          payload.sender.addressDisplay ?? payload.sender.externalId,
        display_name_snapshot: payload.sender.displayName ?? null,
      })
      .onConflict((oc) =>
        oc.columns(["message_id", "role", "ordinal"]).doNothing(),
      )
      .execute();
  }
  // Imported history is not news: it is what the account already held before
  // it was connected. It is stored and shown in its conversation, but it
  // raises no unread count, opens no case and wakes nobody. Without this,
  // connecting an account with a year of messages would page the team about
  // all of it at once.
  const historySync = payload.historySync === true;
  if (!existing && historySync) {
    // The conversation row still says what was last said. Left blank, the
    // inbox list looks broken rather than caught up.
    await touchConversationPreview(
      trx,
      conversationId,
      contactId,
      occurredAt,
      messagePreview(payload.textContent, payload.normalizedType),
    );
  }
  if (
    !existing &&
    payload.direction === "inbound" &&
    !silenced &&
    !historySync
  ) {
    const conversation = await trx
      .selectFrom("conversations")
      .select("kind")
      .where("id", "=", conversationId)
      .executeTakeFirstOrThrow();
    await openOrReopenCaseForInboundConversation(
      trx,
      event.companyId,
      conversationId,
      {
        contactId,
        isGroup: conversation.kind !== "direct",
        message: { id: messageId, timestamp: occurredAt },
      },
    );
    const preview = messagePreview(payload.textContent, payload.normalizedType);
    const unreadUpdate = await trx
      .updateTable("conversation_states")
      .set((eb) => ({
        unread_count: eb("unread_count", "+", 1),
        last_message_at: occurredAt,
        last_message_preview: preview,
        updated_at: new Date(),
      }))
      .where("conversation_id", "=", conversationId)
      .executeTakeFirst();
    if (Number(unreadUpdate.numUpdatedRows ?? 0) === 0) {
      await trx
        .insertInto("conversation_states")
        .values({
          contact_id: contactId,
          conversation_id: conversationId,
          unread_count: 1,
          last_message_at: occurredAt,
          last_message_preview: preview,
          status: "open",
        })
        .execute();
    }
  }
  await replaceAttachments(trx, messageId, payload);
  await trx
    .updateTable("conversations")
    .set({
      first_message_at: sql`LEAST(COALESCE(first_message_at, ${occurredAt}), ${occurredAt})`,
      last_message_at: sql`GREATEST(COALESCE(last_message_at, ${occurredAt}), ${occurredAt})`,
      updated_at: new Date(),
    })
    .where("id", "=", conversationId)
    .execute();
  await enqueueFanout(
    trx,
    event.companyId,
    event.channelAccountId,
    conversationId,
    messageId,
    // A muted person's message still refreshes open screens, but raises no
    // push notification.
    silenced || historySync ? ["realtime"] : ["realtime", "push"],
  );
  return { conversationId, messageId };
}

async function applyMessageMutation(
  trx: Transaction<TenantDatabase>,
  event: Extract<
    NormalizedChannelEvent,
    { kind: "message.edit" | "message.delete" }
  >,
): Promise<{ messageId: string }> {
  const message = await findMessage(
    trx,
    event.channelAccountId,
    event.payload.externalIdentityScope,
    event.payload.externalMessageId,
  );
  if (!message) throw new ChannelEventDependencyMissingError();
  const occurredAt = new Date(event.providerOccurredAt ?? event.receivedAt);
  if (
    message.provider_occurred_at &&
    occurredAt.getTime() < message.provider_occurred_at.getTime()
  ) {
    return { messageId: message.id };
  }
  await trx
    .updateTable("messages")
    .set(
      event.kind === "message.delete"
        ? {
            deleted_by_sender: true,
            deleted_at: occurredAt,
            provider_occurred_at: occurredAt,
          }
        : {
            content:
              event.payload.textContent ??
              event.payload.sanitizedHtmlContent ??
              "",
            text_content: event.payload.textContent ?? null,
            sanitized_html_content: event.payload.sanitizedHtmlContent ?? null,
            provider_metadata: event.payload.providerMetadata ?? {},
            provider_occurred_at: occurredAt,
          },
    )
    .where("id", "=", message.id)
    .execute();
  return { messageId: message.id };
}

async function applyReactionMutation(
  trx: Transaction<TenantDatabase>,
  event: Extract<
    NormalizedChannelEvent,
    { kind: "reaction.upsert" | "reaction.delete" }
  >,
): Promise<{ messageId: string }> {
  const payload = event.payload;
  const message = await findMessage(
    trx,
    event.channelAccountId,
    payload.messageIdentityScope,
    payload.messageExternalId,
  );
  if (!message) throw new ChannelEventDependencyMissingError();
  const reactorEndpointId = await ensureEndpoint(trx, event, payload.reactor);
  const eventScope = payload.externalEventScope ?? event.provider;
  const reactionId = payload.externalReactionId ?? event.eventId;
  if (event.kind === "reaction.delete") {
    await trx
      .deleteFrom("message_reactions")
      .where("message_id", "=", message.id)
      .where("channel_account_id", "=", event.channelAccountId)
      .where("external_event_scope", "=", eventScope)
      .where("external_reaction_id", "=", reactionId)
      .execute();
    await announceMessageChange(trx, event, message.id);
    return { messageId: message.id };
  }
  const existing = await trx
    .selectFrom("message_reactions")
    .select("id")
    .where("channel_account_id", "=", event.channelAccountId)
    .where("external_event_scope", "=", eventScope)
    .where("external_reaction_id", "=", reactionId)
    .executeTakeFirst();
  if (existing) {
    await trx
      .updateTable("message_reactions")
      .set({
        emoji: payload.emoji,
        provider_occurred_at: event.providerOccurredAt
          ? new Date(event.providerOccurredAt)
          : null,
      })
      .where("id", "=", existing.id)
      .execute();
  } else {
    await trx
      .insertInto("message_reactions")
      .values({
        message_id: message.id,
        reactor_jid: payload.reactor.externalId,
        emoji: payload.emoji,
        reactor_endpoint_id: reactorEndpointId,
        channel_account_id: event.channelAccountId,
        external_reaction_id: reactionId,
        external_event_scope: eventScope,
        provider_occurred_at: event.providerOccurredAt
          ? new Date(event.providerOccurredAt)
          : null,
        provider_metadata: {},
      })
      .execute();
  }
  await announceMessageChange(trx, event, message.id);
  return { messageId: message.id };
}

/**
 * Tell open screens that a stored message changed (a reaction arrived or was
 * taken back). Without it the change only appeared on the next reload.
 */
async function announceMessageChange(
  trx: Transaction<TenantDatabase>,
  event: NormalizedChannelEvent,
  messageId: string,
): Promise<void> {
  const row = await trx
    .selectFrom("messages")
    .select(["conversation_id"])
    .where("id", "=", messageId)
    .executeTakeFirst();
  if (!row?.conversation_id) return;
  await enqueueFanout(
    trx,
    event.companyId,
    event.channelAccountId,
    row.conversation_id,
    messageId,
    ["realtime"],
  );
}

async function applyAttachmentEvent(
  trx: Transaction<TenantDatabase>,
  event: Extract<
    NormalizedChannelEvent,
    { kind: "attachment.available" | "attachment.failed" }
  >,
): Promise<{ messageId: string }> {
  const message = await findMessage(
    trx,
    event.channelAccountId,
    event.payload.messageIdentityScope,
    event.payload.messageExternalId,
  );
  if (!message) throw new ChannelEventDependencyMissingError();
  const attachment = event.payload.attachment;
  await trx
    .insertInto("message_attachments")
    .values({
      message_id: message.id,
      ordinal: attachment.ordinal,
      kind: attachment.kind,
      provider_attachment_id: attachment.providerAttachmentId ?? null,
      file_name: attachment.fileName ?? null,
      content_type: attachment.contentType ?? null,
      byte_size: attachment.byteSize?.toString() ?? null,
      storage_uri: attachment.storageUri ?? null,
      provider_locator: null,
      content_id: null,
      content_disposition: null,
      status: event.kind === "attachment.failed" ? "failed" : "available",
      error_code: attachment.errorCode ?? null,
      provider_metadata: attachment.providerMetadata ?? {},
    })
    .onConflict((oc) =>
      oc.columns(["message_id", "ordinal"]).doUpdateSet({
        storage_uri: attachment.storageUri
          ? attachment.storageUri
          : sql`message_attachments.storage_uri`,
        status: event.kind === "attachment.failed" ? "failed" : "available",
        error_code: attachment.errorCode ?? null,
        updated_at: new Date(),
      }),
    )
    .execute();
  return { messageId: message.id };
}

async function applyDeliveryUpdate(
  trx: Transaction<TenantDatabase>,
  event: Extract<NormalizedChannelEvent, { kind: "delivery.update" }>,
): Promise<{ messageId: string }> {
  const payload = event.payload;
  const message = await findMessage(
    trx,
    event.channelAccountId,
    payload.messageIdentityScope,
    payload.messageExternalId,
  );
  if (!message) throw new ChannelEventDependencyMissingError();
  const recipientEndpointId = payload.recipient
    ? await ensureEndpoint(trx, event, payload.recipient)
    : null;
  await trx
    .insertInto("message_delivery_events")
    .values({
      channel_account_id: event.channelAccountId,
      message_id: message.id,
      recipient_endpoint_id: recipientEndpointId,
      external_event_scope: payload.externalEventScope ?? event.provider,
      external_event_id: payload.externalEventId ?? event.eventId,
      status: payload.status,
      provider_occurred_at: event.providerOccurredAt
        ? new Date(event.providerOccurredAt)
        : null,
      error_code: payload.errorCode ?? null,
      error_detail: payload.errorDetail ?? null,
      provider_metadata: payload.providerMetadata ?? {},
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
  if (
    ["pending", "sent", "delivered", "read", "failed"].includes(payload.status)
  ) {
    await trx
      .updateTable("messages")
      .set({
        status: sql`CASE
          WHEN ${payload.status} = 'read' THEN 'read'
          WHEN ${payload.status} = 'delivered' AND status IN ('pending', 'sent') THEN 'delivered'
          WHEN ${payload.status} = 'sent' AND status = 'pending' THEN 'sent'
          WHEN ${payload.status} = 'failed' AND status IN ('pending', 'sent') THEN 'failed'
          ELSE status
        END`,
        // A provider that accepts a message and then cannot deliver it says
        // so here (WhatsApp does, with a code). The reason is kept with the
        // message so the sender sees why, not only that. Both expressions
        // read the row as it was, so they agree on whether it failed now.
        ...(payload.status === "failed"
          ? {
              metadata: sql<Record<string, unknown>>`CASE
                WHEN status IN ('pending', 'sent') THEN
                  COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({
                    error: payload.errorCode ?? "delivery_failed",
                    ...(payload.errorDetail
                      ? { error_message: payload.errorDetail.slice(0, 500) }
                      : {}),
                  })}::jsonb
                ELSE metadata
              END`,
            }
          : {}),
      })
      .where("id", "=", message.id)
      .execute();
    // Tell open screens. Without this a tick only changed on the next
    // reload, so a reply that had been read still looked merely sent.
    const row = await trx
      .selectFrom("messages")
      .select(["conversation_id"])
      .where("id", "=", message.id)
      .executeTakeFirst();
    if (row?.conversation_id) {
      await enqueueFanout(
        trx,
        event.companyId,
        event.channelAccountId,
        row.conversation_id,
        message.id,
        ["realtime"],
      );
    }
  }
  return { messageId: message.id };
}

async function applySyncCheckpoint(
  trx: Transaction<TenantDatabase>,
  event: Extract<NormalizedChannelEvent, { kind: "sync.checkpoint" }>,
): Promise<{ conversationId?: string }> {
  if (!event.payload.conversation) return {};
  const conversationId = await ensureConversation(
    trx,
    event,
    event.payload.conversation,
  );
  await trx
    .insertInto("conversation_sync_states")
    .values({
      conversation_id: conversationId,
      provider: event.provider,
      status: event.payload.status,
      cursor_or_anchor: event.payload.cursorOrAnchor ?? null,
      request_generation: String(event.payload.requestGeneration ?? 0),
      last_requested_at: null,
      last_completed_at: new Date(event.providerOccurredAt ?? event.receivedAt),
      error_code: event.payload.errorCode ?? null,
    })
    .onConflict((oc) =>
      oc.columns(["conversation_id", "provider"]).doUpdateSet({
        status: event.payload.status,
        cursor_or_anchor: event.payload.cursorOrAnchor ?? null,
        request_generation: String(event.payload.requestGeneration ?? 0),
        last_completed_at: new Date(
          event.providerOccurredAt ?? event.receivedAt,
        ),
        error_code: event.payload.errorCode ?? null,
        updated_at: new Date(),
      }),
    )
    .execute();
  return { conversationId };
}

/**
 * Endpoint kinds that identify a person a workspace can hold a customer
 * record for. The same allowlist the merge service applies, for the same
 * reason: a bot, a shared mailbox, or an organization is not a customer, and
 * inventing one for it would put a whole audience behind a single identity.
 */
const CUSTOMER_ENDPOINT_KINDS = new Set(["person", "user", "phone", "email"]);

/**
 * The customer a conversation belongs to, creating one if this is the first
 * time the workspace has seen them.
 *
 * Until this existed, a neutral provider produced conversations and endpoints
 * that belonged to nobody: `legacy_contact_id` and `contact_endpoints.contact_id`
 * both stayed null, and only the WhatsApp mirror ever wrote a contact. That
 * left every non-WhatsApp person unmergeable - a merge moves endpoints between
 * customers, and an endpoint owned by no one has no customer to move from - and
 * invisible to every contact-scoped surface.
 *
 * Deliberately narrow:
 *
 * - Only direct conversations. A group is a thread, not a person; the RFC
 *   refuses to fold one into a customer identity.
 * - Only person-like endpoints, and only one. A direct thread with several
 *   external parties is not a customer conversation, and guessing which party
 *   is "the customer" is exactly the wrong kind of identity decision to make
 *   automatically.
 * - An endpoint that already belongs to a customer adopts that customer rather
 *   than creating a second one, so a merged customer stays merged when their
 *   next message arrives.
 *
 * The endpoint row is the idempotency key and is locked for the decision: it
 * is what a second concurrent event would race to claim, and `contacts` has no
 * unique constraint to fall back on when `whatsapp_connection_id` is null.
 */
async function attachWorkflowContact(
  trx: Transaction<TenantDatabase>,
  conversationId: string,
  candidateEndpointId: string | null = null,
): Promise<string | null> {
  const conversation = await trx
    .selectFrom("conversations")
    .select(["legacy_contact_id", "kind"])
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (conversation.legacy_contact_id) return conversation.legacy_contact_id;
  if (conversation.kind !== "direct") return null;

  const endpointColumns = [
    "endpoint.id as endpoint_id",
    "endpoint.contact_id as contact_id",
    "endpoint.endpoint_kind as endpoint_kind",
    "endpoint.channel as channel",
    "endpoint.display_name as display_name",
    "endpoint.address_display as address_display",
    "endpoint.normalized_address as normalized_address",
  ] as const;
  // The named sender when this message brought one, so the very first inbound
  // message resolves without waiting for a participant row to exist. Otherwise
  // the conversation's own external participants, which is the only evidence an
  // event without a sender carries.
  const candidates = candidateEndpointId
    ? await trx
        .selectFrom("contact_endpoints as endpoint")
        .select(endpointColumns)
        .where("endpoint.id", "=", candidateEndpointId)
        .forUpdate()
        .execute()
    : await trx
        .selectFrom("conversation_participants as participant")
        .innerJoin(
          "contact_endpoints as endpoint",
          "endpoint.id",
          "participant.contact_endpoint_id",
        )
        .select(endpointColumns)
        .where("participant.conversation_id", "=", conversationId)
        .where("participant.participant_kind", "=", "external")
        .where("participant.is_self", "=", false)
        .where("participant.left_at", "is", null)
        .forUpdate()
        .execute();
  const customers = candidates.filter((candidate) =>
    CUSTOMER_ENDPOINT_KINDS.has(candidate.endpoint_kind),
  );
  if (customers.length !== 1) return null;
  const endpoint = customers[0]!;

  const contactId =
    endpoint.contact_id ??
    (
      await trx
        .insertInto("contacts")
        .values({
          // Not a WhatsApp linked device, so no connection and no JID. The
          // provider address lives on the endpoint, which is the channel-neutral
          // home for it.
          whatsapp_connection_id: null,
          jid: null,
          phone_number: null,
          // `push_name` and `username` are what the contact list renders and
          // searches; `display_name` alone would leave the customer nameless
          // and unsearchable on that endpoint.
          push_name: endpoint.display_name ?? endpoint.address_display ?? null,
          username: endpoint.normalized_address ?? null,
          display_name: endpoint.display_name ?? null,
          is_group: false,
          record_kind: "customer",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

  if (!endpoint.contact_id) {
    await trx
      .updateTable("contact_endpoints")
      .set({ contact_id: contactId, updated_at: new Date() })
      .where("id", "=", endpoint.endpoint_id)
      .execute();
  }
  // `conversations.legacy_contact_id` is unique, so it can name this customer
  // for one thread only. A customer reachable on several threads - the whole
  // point of a merge, and what a reconnected account produces - keeps the link
  // on whichever thread claimed it first; the rest are tied to the customer
  // through their endpoint, which is what every merged read follows anyway.
  const alreadyLinked = await trx
    .selectFrom("conversations")
    .select("id")
    .where("legacy_contact_id", "=", contactId)
    .executeTakeFirst();
  if (!alreadyLinked) {
    await trx
      .updateTable("conversations")
      .set({ legacy_contact_id: contactId, updated_at: new Date() })
      .where("id", "=", conversationId)
      .where("legacy_contact_id", "is", null)
      .execute();
  }

  // Workflow rows written before the thread had a customer are keyed only by
  // conversation. Routes that resolve a workflow identity prefer the contact
  // key as soon as the conversation names one, so leaving these null makes
  // such a route match nothing and then insert a second row - which the
  // unique index on conversation_id rejects. Marking a thread read failed
  // exactly that way.
  for (const table of [
    "conversation_states",
    "contact_assignments",
    "conversation_cases",
  ] as const) {
    await trx
      .updateTable(table)
      .set({ contact_id: contactId })
      .where("conversation_id", "=", conversationId)
      .where("contact_id", "is", null)
      .execute();
  }
  return contactId;
}

async function ensureConversation(
  trx: Transaction<TenantDatabase>,
  event: NormalizedChannelEvent,
  reference: ExternalConversationReference,
  providerStatus?: string,
  providerMetadata?: Record<string, unknown>,
): Promise<string> {
  const existing = await trx
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", event.channelAccountId)
    .where("client_thread_key", "=", reference.clientThreadKey)
    .executeTakeFirst();
  if (existing) {
    await trx
      .updateTable("conversations")
      .set({
        external_thread_id: reference.externalThreadId ?? null,
        kind: reference.kind,
        // A provider does not always know a thread's name when it reports
        // on it (a message can arrive without the group's details). Saying
        // nothing must not erase the name already known: the group would
        // fall back to being called after one of its members.
        ...(reference.subject?.trim() ? { subject: reference.subject } : {}),
        provider_status: providerStatus ?? null,
        provider_metadata: providerMetadata ?? {},
        updated_at: new Date(),
      })
      .where("id", "=", existing.id)
      .execute();
    return existing.id;
  }
  const inserted = await trx
    .insertInto("conversations")
    .values({
      channel_account_id: event.channelAccountId,
      external_thread_id: reference.externalThreadId ?? null,
      client_thread_key: reference.clientThreadKey,
      kind: reference.kind,
      subject: reference.subject ?? null,
      provider_status: providerStatus ?? null,
      provider_metadata: providerMetadata ?? {},
      legacy_contact_id: null,
      first_message_at: null,
      last_message_at: null,
      archived_at: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return inserted.id;
}

/**
 * Record what the provider says about one endpoint on this account.
 *
 * Deliberately limited to `endpoint_account_states`: a provider block or an
 * unsubscribe is a provider fact, and turning it into a customer suppression
 * would let one channel silently decide do-not-contact for every channel.
 * Fields the event leaves out keep their stored value.
 */
async function applyEndpointState(
  trx: Transaction<TenantDatabase>,
  event: Extract<NormalizedChannelEvent, { kind: "endpoint.state" }>,
): Promise<void> {
  const { providerBlockState, reachability } = event.payload;
  if (!providerBlockState && !reachability) return;
  const endpointId = await ensureEndpoint(trx, event, event.payload.endpoint);
  const now = new Date();
  await trx
    .insertInto("endpoint_account_states")
    .values({
      channel_account_id: event.channelAccountId,
      contact_endpoint_id: endpointId,
      provider_block_state: providerBlockState ?? "unknown",
      provider_status: reachability ?? null,
      updated_at: now,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["channel_account_id", "contact_endpoint_id"])
        .doUpdateSet({
          ...(providerBlockState
            ? { provider_block_state: providerBlockState }
            : {}),
          ...(reachability ? { provider_status: reachability } : {}),
          updated_at: now,
        }),
    )
    .execute();
}

async function ensureEndpoint(
  trx: Transaction<TenantDatabase>,
  event: NormalizedChannelEvent,
  endpoint: ExternalEndpointReference,
  /**
   * Provider facts about the endpoint, from an `endpoint.upsert`. Merged
   * over what is stored: a sighting that carries fewer facts does not erase
   * the ones already known. Other events pass none and change nothing.
   */
  providerMetadata?: Record<string, unknown>,
): Promise<string> {
  const metadata =
    providerMetadata && Object.keys(providerMetadata).length > 0
      ? providerMetadata
      : null;
  const existing = await trx
    .selectFrom("contact_endpoints")
    .select("id")
    .where("channel", "=", event.channel)
    .where("provider", "=", event.provider)
    .where("channel_account_id", "=", event.channelAccountId)
    .where("identity_scope", "=", endpoint.identityScope)
    .where("external_id", "=", endpoint.externalId)
    .executeTakeFirst();
  if (existing) {
    await trx
      .updateTable("contact_endpoints")
      .set({
        endpoint_kind: endpoint.endpointKind,
        normalized_address: endpoint.normalizedAddress ?? null,
        address_display: endpoint.addressDisplay ?? null,
        // As with a thread's name: a sighting that carries no name does not
        // mean the person has none.
        ...(endpoint.displayName?.trim()
          ? { display_name: endpoint.displayName }
          : {}),
        ...(metadata
          ? {
              provider_metadata: sql<
                Record<string, unknown>
              >`provider_metadata || ${JSON.stringify(metadata)}::jsonb`,
            }
          : {}),
        last_seen_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", existing.id)
      .execute();
    return existing.id;
  }
  return (
    await trx
      .insertInto("contact_endpoints")
      .values({
        contact_id: null,
        channel: event.channel,
        provider: event.provider,
        channel_account_id: event.channelAccountId,
        endpoint_kind: endpoint.endpointKind,
        external_id: endpoint.externalId,
        identity_scope: endpoint.identityScope,
        normalized_address: endpoint.normalizedAddress ?? null,
        address_display: endpoint.addressDisplay ?? null,
        display_name: endpoint.displayName ?? null,
        verification_state: "provider_verified",
        ...(metadata ? { provider_metadata: metadata } : {}),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

async function ensureParticipant(
  trx: Transaction<TenantDatabase>,
  conversationId: string,
  endpointId: string,
  endpoint: ExternalEndpointReference,
): Promise<string> {
  const existing = await trx
    .selectFrom("conversation_participants")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .where("contact_endpoint_id", "=", endpointId)
    .where("left_at", "is", null)
    .executeTakeFirst();
  if (existing) return existing.id;
  return (
    await trx
      .insertInto("conversation_participants")
      .values({
        conversation_id: conversationId,
        contact_endpoint_id: endpointId,
        workspace_user_id: null,
        participant_kind: "external",
        role: endpoint.endpointKind,
        is_self: false,
        joined_at: null,
        left_at: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

async function replaceAttachments(
  trx: Transaction<TenantDatabase>,
  messageId: string,
  payload: MessageUpsertEventPayload,
): Promise<void> {
  for (const attachment of payload.attachments ?? []) {
    const incomingProviderId = attachment.providerAttachmentId ?? null;
    const incomingByteSize = attachment.byteSize?.toString() ?? null;
    // An attachment without a provider id (WhatsApp linked device) is never
    // fetched by the queue; its file arrives through an on-demand download.
    // Once that stored the object, a re-upsert that is not itself `available`
    // (history replay, a deferred reference recorded as failed) must not hide
    // it again - the same preserve-available rule as the legacy shadow mirror.
    // A row with a provider id (Telegram/LINE fetch queue) keeps exactly the
    // previous expressions below.
    const keepAvailable = sql<boolean>`(
      message_attachments.provider_attachment_id IS NULL
      AND ${incomingProviderId}::text IS NULL
      AND message_attachments.status = 'available'
      AND ${attachment.status}::text <> 'available'
    )`;
    // The same no-provider-id row becoming `available` (an on-demand download
    // or a re-delivery with the stored object) drops the error a failed or
    // never-fetched state left behind, as the shadow mirror does. Provider-id
    // rows keep the previous COALESCE below.
    const clearsError = sql<boolean>`(
      message_attachments.provider_attachment_id IS NULL
      AND ${incomingProviderId}::text IS NULL
      AND ${attachment.status}::text = 'available'
    )`;
    const stored = await trx
      .insertInto("message_attachments")
      .values({
        message_id: messageId,
        ordinal: attachment.ordinal,
        kind: attachment.kind,
        provider_attachment_id: attachment.providerAttachmentId ?? null,
        file_name: attachment.fileName ?? null,
        content_type: attachment.contentType ?? null,
        byte_size: attachment.byteSize?.toString() ?? null,
        storage_uri: attachment.storageUri ?? null,
        provider_locator: null,
        content_id: null,
        content_disposition: null,
        status: attachment.status,
        error_code: attachment.errorCode ?? null,
        provider_metadata: attachment.providerMetadata ?? {},
      })
      .onConflict((oc) =>
        oc.columns(["message_id", "ordinal"]).doUpdateSet({
          kind: attachment.kind,
          provider_attachment_id: attachment.providerAttachmentId ?? null,
          file_name: sql<string | null>`CASE
            WHEN ${keepAvailable}
              THEN COALESCE(${attachment.fileName || null}::text, message_attachments.file_name)
            ELSE ${attachment.fileName ?? null}::text
          END`,
          content_type: sql<string | null>`CASE
            WHEN ${keepAvailable}
              THEN COALESCE(${attachment.contentType || null}::text, message_attachments.content_type)
            ELSE ${attachment.contentType ?? null}::text
          END`,
          byte_size: sql<string | null>`CASE
            WHEN ${keepAvailable}
              THEN COALESCE(${incomingByteSize}::bigint, message_attachments.byte_size)
            ELSE ${incomingByteSize}::bigint
          END`,
          storage_uri: sql<string | null>`CASE
            WHEN ${keepAvailable}
              THEN message_attachments.storage_uri
            ELSE COALESCE(${attachment.storageUri || null}::text, message_attachments.storage_uri)
          END`,
          status: sql<"pending" | "available" | "failed" | "deleted">`CASE
            WHEN ${keepAvailable}
              THEN message_attachments.status
            WHEN message_attachments.status = 'available' AND ${attachment.status}::text = 'pending'
              THEN message_attachments.status
            ELSE ${attachment.status}::text
          END`,
          error_code: sql<string | null>`CASE
            WHEN ${keepAvailable}
              THEN message_attachments.error_code
            WHEN ${clearsError}
              THEN ${attachment.errorCode || null}::text
            ELSE COALESCE(${attachment.errorCode || null}::text, message_attachments.error_code)
          END`,
          provider_metadata: attachment.providerMetadata ?? {},
          updated_at: new Date(),
        }),
      )
      .returning(["status", "provider_attachment_id"])
      .executeTakeFirst();
    // Only a pending attachment with a provider id is ever fetched.
    if (stored?.status === "pending" && stored.provider_attachment_id)
      queueWake(trx, "attachmentFetch");
  }
}

async function findMessage(
  trx: Transaction<TenantDatabase>,
  channelAccountId: string,
  scope: string,
  externalId: string,
): Promise<{ id: string; provider_occurred_at: Date | null } | undefined> {
  return trx
    .selectFrom("messages")
    .select(["id", "provider_occurred_at"])
    .where("channel_account_id", "=", channelAccountId)
    .where("external_identity_scope", "=", scope)
    .where("external_message_id", "=", externalId)
    .executeTakeFirst();
}

async function enqueueFanout(
  trx: Transaction<TenantDatabase>,
  companyId: string,
  channelAccountId: string,
  conversationId: string,
  messageId: string,
  kinds: ReadonlyArray<"realtime" | "push"> = ["realtime", "push"],
): Promise<void> {
  for (const kind of kinds) {
    const inserted =
      await sql`INSERT INTO public.channel_message_delivery_outbox
        (company_id, channel_account_id, conversation_id, message_id, kind, case_event)
      VALUES
        (${companyId}::uuid, ${channelAccountId}::uuid, ${conversationId}::uuid, ${messageId}::uuid, ${kind}, NULL)
      ON CONFLICT DO NOTHING`.execute(trx);
    // Woken after commit, and only for a row this event actually queued.
    if ((inserted.numAffectedRows ?? 0n) > 0n)
      queueWake(trx, kind === "realtime" ? "deliveryRealtime" : "deliveryPush");
  }
}

async function recordApplicationFailure(
  db: Kysely<TenantDatabase>,
  event: NormalizedChannelEvent,
  error: unknown,
): Promise<void> {
  const code =
    error instanceof Error ? error.message.slice(0, 200) : "unknown_error";
  const state = sqlState(error);
  const quarantined =
    error instanceof ChannelEventIdentityCollisionError ||
    error instanceof ChannelEventAccountMismatchError ||
    // A data exception (an invalid text or JSON value) is the same on every
    // attempt. Integrity violations (class 23) are left to retry: a race
    // between two events can raise one that the next attempt does not.
    (state?.startsWith("22") ?? false);
  // A missing message gets a bounded wait, measured from when the row was
  // first received.
  const expired =
    error instanceof ChannelEventDependencyMissingError
      ? sql<boolean>`received_at < statement_timestamp() - make_interval(mins => ${MESSAGE_DEPENDENCY_MAX_AGE_MINUTES})`
      : sql<boolean>`false`;
  await db
    .updateTable("channel_event_inbox")
    .set({
      status: quarantined
        ? "quarantined"
        : sql<
            "pending" | "quarantined"
          >`CASE WHEN ${expired} THEN 'quarantined' ELSE 'pending' END`,
      attempts: sql`LEAST(attempts + 1, 30)`,
      next_attempt_at: sql`statement_timestamp() + LEAST(INTERVAL '15 minutes', INTERVAL '5 seconds' * power(2, LEAST(attempts, 8)))`,
      last_error_code: sql<string>`CASE WHEN ${expired} THEN ${MESSAGE_DEPENDENCY_EXPIRED} ELSE ${code} END`,
    })
    .where("channel_account_id", "=", event.channelAccountId)
    .where("external_event_scope", "=", event.provider)
    .where("external_event_id", "=", event.eventId)
    // A row that was given up on keeps the reason it was given up for: a
    // provider delivering the event yet again changes nothing about it.
    .where("status", "=", "pending")
    .execute();
}

/**
 * The few provider facts a message needs to be drawn: where a shared
 * location is, and who a shared contact card names.
 *
 * `messages.metadata` is what the inbox renders from, and a normalized event
 * carries these only in its provider metadata. Copied by name and by shape,
 * never wholesale: provider metadata is otherwise opaque to the inbox, and
 * the values here end up on screen.
 */
function presentationMetadata(
  providerMetadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!providerMetadata) return {};
  const metadata: Record<string, unknown> = {};
  const { latitude, longitude, contactCards } = providerMetadata;
  if (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
  ) {
    metadata.latitude = latitude;
    metadata.longitude = longitude;
  }
  if (Array.isArray(contactCards)) {
    const cards = contactCards.slice(0, 20).flatMap((card) => {
      if (!card || typeof card !== "object") return [];
      const { displayName, phoneNumbers } = card as Record<string, unknown>;
      if (typeof displayName !== "string" || !displayName.trim()) return [];
      return [
        {
          displayName: displayName.slice(0, 200),
          phoneNumbers: Array.isArray(phoneNumbers)
            ? phoneNumbers.slice(0, 10).flatMap((phone) => {
                const value =
                  phone && typeof phone === "object"
                    ? (phone as Record<string, unknown>).value
                    : undefined;
                return typeof value === "string" && value
                  ? [{ value: value.slice(0, 40) }]
                  : [];
              })
            : [],
        },
      ];
    });
    if (cards.length > 0) metadata.contactCards = cards;
  }
  return metadata;
}

type LegacyMessageType =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "document"
  | "sticker"
  | "location"
  | "contact"
  | "reaction"
  | "template";

/**
 * The first hundred characters of a message, for the inbox list.
 *
 * Cut by code point, not by UTF-16 unit. A cut that lands inside an emoji
 * leaves half a surrogate pair, which is not valid UTF-8, and PostgreSQL
 * rejects the whole message with "invalid byte sequence".
 */
function messagePreview(
  text: string | undefined,
  normalizedType?: string,
): string | null {
  if (text) return Array.from(text).slice(0, 100).join("") || null;
  // A photo or a sticker has no text, and a row with no preview reads as
  // "No messages yet" on a conversation that has plenty.
  return (normalizedType && MEDIA_PREVIEW[normalizedType]) ?? null;
}

const MEDIA_PREVIEW: Readonly<Record<string, string>> = {
  image: "Photo",
  video: "Video",
  audio: "Audio",
  voice: "Voice message",
  document: "File",
  sticker: "Sticker",
  location: "Location",
  contact: "Contact",
};

/**
 * Record what was last said in a conversation, without counting it.
 *
 * Used for imported history. An import does not arrive newest-last across
 * conversations, and a live message can land while it runs, so the preview
 * only ever moves forward in time.
 */
/**
 * Moves a stored message to another conversation, and leaves both
 * conversations saying what was last said in them.
 */
async function moveMessage(
  trx: Transaction<TenantDatabase>,
  message: { id: string; conversation_id: string | null },
  conversationId: string,
  contactId: string | null,
): Promise<void> {
  await trx
    .updateTable("messages")
    .set({ conversation_id: conversationId })
    .where("id", "=", message.id)
    .execute();
  const latestIn = (id: string) =>
    trx
      .selectFrom("messages")
      .select(["timestamp", "text_content", "normalized_type"])
      .where("conversation_id", "=", id)
      .orderBy("timestamp", "desc")
      .limit(1)
      .executeTakeFirst();
  const arrived = await latestIn(conversationId);
  if (arrived) {
    await touchConversationPreview(
      trx,
      conversationId,
      contactId,
      arrived.timestamp,
      messagePreview(
        arrived.text_content ?? undefined,
        arrived.normalized_type ?? undefined,
      ),
    );
  }
  if (!message.conversation_id) return;
  // The conversation it left may have been showing it as the last message.
  const left = await latestIn(message.conversation_id);
  await trx
    .updateTable("conversation_states")
    .set({
      last_message_at: left?.timestamp ?? null,
      last_message_preview: left
        ? messagePreview(
            left.text_content ?? undefined,
            left.normalized_type ?? undefined,
          )
        : null,
      updated_at: new Date(),
    })
    .where("conversation_id", "=", message.conversation_id)
    .execute();
}

async function touchConversationPreview(
  trx: Transaction<TenantDatabase>,
  conversationId: string,
  contactId: string | null,
  occurredAt: Date,
  preview: string | null,
): Promise<void> {
  const state = await trx
    .selectFrom("conversation_states")
    .select("last_message_at")
    .where("conversation_id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!state) {
    await trx
      .insertInto("conversation_states")
      .values({
        contact_id: contactId,
        conversation_id: conversationId,
        unread_count: 0,
        last_message_at: occurredAt,
        last_message_preview: preview,
        status: "open",
      })
      .execute();
    return;
  }
  if (state.last_message_at && state.last_message_at >= occurredAt) return;
  await trx
    .updateTable("conversation_states")
    .set({
      last_message_at: occurredAt,
      last_message_preview: preview,
      updated_at: new Date(),
    })
    .where("conversation_id", "=", conversationId)
    .execute();
}

function legacyMessageType(value: string): LegacyMessageType {
  const supported = new Set([
    "text",
    "image",
    "video",
    "audio",
    "document",
    "sticker",
    "location",
    "contact",
    "reaction",
    "template",
  ]);
  return supported.has(value) ? (value as LegacyMessageType) : "text";
}

export function channelEventPayloadDigest(
  event: NormalizedChannelEvent,
): string {
  // receivedAt is local transport metadata and changes on every provider
  // redelivery. It cannot participate in the provider event identity digest.
  const { receivedAt: _receivedAt, ...providerEvent } = event;
  return createHash("sha256").update(stableJson(providerEvent)).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
