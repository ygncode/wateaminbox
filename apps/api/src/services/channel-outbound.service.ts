import {
  hasLeftConversation,
  isAwaitingAcceptance,
} from "./conversation-acceptance.service.js";
import { createHash } from "node:crypto";
import { db } from "@wateaminbox/database";
import type {
  Channel,
  ChannelProvider,
  MessageType,
  OutboundMessageIntent,
  ProviderActionResult,
  ProviderSendResult,
} from "@wateaminbox/shared";
import { isChannel, isChannelProvider } from "@wateaminbox/shared";
import type { Transaction } from "kysely";
import { sql } from "kysely";
import { resolveAdapterCapabilities } from "../channel-spine/application/adapter-registry.js";
import {
  isSuppressionEnforced,
  resolveContactOutboundPolicy,
} from "../channel-spine/application/contact-policy.js";
import { channelAdapterRegistry } from "../channel-spine/registry.js";
import { createLogger, formatError } from "../lib/logger.js";
import {
  enqueueOutboundRealtimeFanout,
  recordOutboundConversationActivity,
} from "./channel-message-fanout.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import {
  CHANNEL_POLLERS,
  registerChannelPoller,
  wakeChannelMessageDelivery,
  wakeChannelOutbound,
} from "./channel-poller.js";
import { DispatchPoller, type TickResult } from "./dispatch-poller.js";
import {
  type ChannelPollingCompany,
  dueChannelPollingCompanies,
  probeTenantQueueDue,
  providerArray,
  tenantTable,
} from "./channel-polling-companies.js";
import { isChannelSpineTenantReady } from "./channel-spine-readiness.service.js";
import { getMemberWithPermissions } from "./permission.service.js";
import { getTenantConnection, type TenantDatabase } from "./tenant.service.js";

const logger = createLogger("ChannelOutbound");
const LEASE_MS = 30_000;
/** How often a send in flight extends its lease. */
const LEASE_RENEW_MS = 10_000;
/**
 * The longest a send is kept alive by renewals. Every adapter bounds its own
 * requests well inside this; the limit only stops a call that never returns
 * from holding its intent for ever.
 */
const LEASE_RENEW_MAX_MS = 5 * 60_000;
/**
 * Sends the poller keeps in flight at once, never two for one account (an
 * account's messages leave in order). One slow provider call - a large
 * upload to a provider having a bad minute - therefore delays only the
 * account it belongs to, not every workspace behind it in the queue.
 */
export const MAX_CONCURRENT_SENDS = 4;
/**
 * When a send that keeps failing for a passing reason (rate limit, provider
 * or storage unavailable) is given up on: once it is older than this *and*
 * has been tried at least {@link TRANSIENT_RETRY_MIN_ATTEMPTS} times.
 *
 * Both, because age alone is not retrying. An intent is not claimed at all
 * while its account is offline, so a message queued for a phone or a
 * gateway that was down for a day is a day old on its first attempt - and
 * the errors that follow a reconnect are exactly the passing kind. Such a
 * message still gets its attempts (about two and a half minutes of them at
 * the usual backoff) before it is failed. A reply delivered a day late is no
 * longer the reply that was written, and a queue that never gives up hides
 * the problem from the sender.
 */
export const TRANSIENT_RETRY_MAX_AGE_MS = 24 * 60 * 60_000;
export const TRANSIENT_RETRY_MIN_ATTEMPTS = 5;
export const TRANSIENT_RETRY_EXPIRED_CODE = "retry_window_expired";
const LEASE_EXPIRED_ERROR_CODE = "dispatch_lease_expired_outcome_unknown";
let lastLeaseRecoveryAt = 0;

interface ClaimedIntent extends OutboundMessageIntent {
  leaseToken: string;
  channel: Channel;
  provider: ChannelProvider;
}

export async function insertNeutralOutboundSend(
  trx: Transaction<TenantDatabase>,
  input: {
    companyId: string;
    actorUserId: string;
    contactId: string | null;
    conversationId: string;
    channelAccountId: string;
    content: string;
    messageType: string;
    mediaUrl?: string | null;
    caseId: string | null;
    replyToMessageId?: string | null;
    replyToExternalMessageId?: string | null;
    /**
     * WhatsApp groups consecutive image/video sends into one album tile. Each
     * child is its own message carrying the shared album identity, so the
     * payload has to travel with the intent - a child that loses it renders as
     * a loose image beside the album it belongs to.
     */
    mediaAlbum?: {
      id: string;
      index: number;
      count: number;
      imageCount: number;
      videoCount: number;
    } | null;
    mentionedJids?: string[] | null;
    idempotencyKey: string;
  },
): Promise<{ messageId: string }> {
  const messageId = crypto.randomUUID();
  const normalizedPayload = {
    messageType: input.messageType,
    textContent: input.content,
    actorUserId: input.actorUserId,
    sentByUserId: input.actorUserId,
    replyToExternalMessageId: input.replyToExternalMessageId ?? null,
    mediaAlbum: input.mediaAlbum ?? undefined,
    mentionedJids: input.mentionedJids?.length
      ? input.mentionedJids
      : undefined,
    attachments: input.mediaUrl
      ? [{ ordinal: 0, storageUri: input.mediaUrl }]
      : [],
  };
  const requestFingerprint = createHash("sha256")
    .update(JSON.stringify(normalizedPayload))
    .digest("hex");
  await trx
    .insertInto("messages")
    .values({
      id: messageId,
      whatsapp_connection_id: null,
      contact_id: input.contactId,
      message_id: null,
      from_me: true,
      message_type: input.messageType as MessageType,
      content: input.content,
      media_url: input.mediaUrl ?? null,
      sent_by_user_id: input.actorUserId,
      status: "pending",
      // The inbox reads album membership from message metadata to lay the
      // tiles out, so it has to be written here as well as sent to the worker.
      metadata: input.mediaAlbum
        ? {
            mediaAlbumId: input.mediaAlbum.id,
            mediaAlbumIndex: input.mediaAlbum.index,
            mediaAlbumCount: input.mediaAlbum.count,
          }
        : {},
      timestamp: new Date(),
      case_id: input.caseId,
      channel_account_id: input.channelAccountId,
      conversation_id: input.conversationId,
      client_idempotency_key: input.idempotencyKey,
      direction: "outbound",
      reply_to_message_id: input.replyToMessageId ?? null,
      normalized_type: input.messageType,
      text_content: input.content,
      provider_metadata: {},
    })
    .execute();
  // Realtime fanout is queued with the message, in the same transaction. The
  // inbound path has always done this; outbound never did, so a message the
  // user had just sent stayed invisible in their own thread and chat list
  // until they reloaded the page.
  await enqueueOutboundRealtimeFanout(
    trx,
    input.companyId,
    input.channelAccountId,
    input.conversationId,
    messageId,
  );
  await recordOutboundConversationActivity(trx, {
    conversationId: input.conversationId,
    contactId: input.contactId,
    textContent: input.content,
    occurredAt: new Date(),
  });
  await trx
    .insertInto("outbound_message_intents")
    .values({
      channel_account_id: input.channelAccountId,
      conversation_id: input.conversationId,
      message_id: messageId,
      scheduled_message_id: null,
      operation: "send",
      idempotency_key: input.idempotencyKey,
      request_fingerprint: requestFingerprint,
      normalized_payload: normalizedPayload,
      lease_token: null,
      lease_expires_at: null,
      provider_request_id: null,
      last_error_code: null,
    })
    .execute();
  // Usually still inside the caller's transaction: the poller keeps polling
  // quickly for a moment so it sees the row once it commits.
  wakeChannelOutbound();
  wakeChannelMessageDelivery("realtime");
  return { messageId };
}

/** Claim and send one intent, waiting for its result. For tests and tools. */
export async function dispatchNextChannelOutbound(): Promise<number> {
  return (await runChannelOutboundPass(false)).worked ? 1 : 0;
}

/** Sends started by the poller and not settled yet, by account. */
const inFlight = new Map<string, Promise<void>>();

/** Resolves once every send the poller started has settled. */
export async function settleChannelOutboundInFlight(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
}

/**
 * One poller pass: start the next due send in the background, up to
 * {@link MAX_CONCURRENT_SENDS} at once.
 */
export async function runChannelOutboundPollerPass(): Promise<TickResult> {
  if (inFlight.size >= MAX_CONCURRENT_SENDS) {
    await Promise.race([...inFlight.values()]);
    return { worked: true };
  }
  return runChannelOutboundPass(true);
}

/**
 * Keep a claimed intent's lease alive while `work` runs.
 *
 * A send can outlast the lease (an upload, a slow provider). Without this,
 * lease recovery - here or on another replica - marks the intent uncertain
 * while the request is still in flight, and the real result, arriving later,
 * is discarded by the lease fence: a delivered message stays "unconfirmed"
 * and its provider ID is lost.
 */
export async function withLeaseRenewal<T>(
  tenantDb: Awaited<ReturnType<typeof getTenantConnection>>,
  claim: Pick<ClaimedIntent, "id" | "leaseToken">,
  work: () => Promise<T>,
  /** Shortened in tests. */
  renewEveryMs: number = LEASE_RENEW_MS,
): Promise<T> {
  const startedAt = Date.now();
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing || Date.now() - startedAt > LEASE_RENEW_MAX_MS) return;
    renewing = true;
    void tenantDb
      .updateTable("outbound_message_intents")
      .set({ lease_expires_at: new Date(Date.now() + LEASE_MS) })
      .where("id", "=", claim.id)
      .where("status", "=", "dispatching")
      .where("lease_token", "=", claim.leaseToken)
      .execute()
      // A missed renewal is not an error: the next one, or the fence, decides.
      .catch(() => undefined)
      .finally(() => {
        renewing = false;
      });
  }, renewEveryMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

/**
 * Earliest pending intent per workspace. Answered from the
 * `(status, next_attempt_at, created_at)` due index; the claim below still
 * decides whether a due intent can be sent.
 */
export const outboundDue = (schema: string, company: ChannelPollingCompany) =>
  sql`SELECT min(next_attempt_at) FROM ${tenantTable(schema, "outbound_message_intents")}
    WHERE status = 'pending' AND EXISTS (
      SELECT 1 FROM ${tenantTable(schema, "channel_accounts")} AS account
      WHERE account.id = channel_account_id
        AND account.provider = ANY(${providerArray(company.authority.enabledProviders)}))`;

async function runChannelOutboundPass(
  background: boolean,
): Promise<TickResult> {
  // Workspaces with nothing pending are skipped after one probe for all of
  // them. A workspace whose probe fails is reported due, so it runs the same
  // path as before and fails - and is logged - in the same place.
  const { due: companies, nextDueInMs } = await dueChannelPollingCompanies(
    () => true,
    outboundDue,
    new Date(),
  );
  for (const company of companies) {
    // Isolated per workspace: the loop walks every eligible company in id
    // order, so one workspace that throws would silently starve every
    // workspace ordered after it - their outbound messages would sit pending
    // for ever with nothing logged against them.
    try {
      // Read fresh: the candidate list is not an authorization gate.
      const authority = await getChannelSpineWorkspaceAuthority(company.id);
      if (authority.writeAuthority !== "neutral") continue;
      const tenantDb = await getTenantConnection(company.id);
      if (!(await isChannelSpineTenantReady(tenantDb, company.id))) continue;
      const claim = await tenantDb.transaction().execute(async (trx) => {
        const row = await trx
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
          .select([
            "intent.id",
            "intent.channel_account_id",
            "intent.conversation_id",
            "intent.message_id",
            "intent.operation",
            "intent.idempotency_key",
            "intent.request_fingerprint",
            "intent.normalized_payload",
            "intent.attempts",
            "account.channel",
            "account.provider",
          ])
          .where("intent.status", "=", "pending")
          .where("intent.next_attempt_at", "<=", new Date())
          // An account with a send in flight waits its turn, so its
          // messages leave in the order they were written.
          .$if(inFlight.size > 0, (qb) =>
            qb.where("intent.channel_account_id", "not in", [
              ...inFlight.keys(),
            ]),
          )
          .where("account.archived_at", "is", null)
          // A linked-device account mirrors a WhatsApp connection, and the
          // connection is the authority for whether that phone is online. The
          // mirror only refreshes when a message flows through the bridge, so a
          // phone that reconnected quietly left it reading "disconnected" - and
          // filtering on it here meant the intent was never claimed at all. It
          // would sit pending for ever while the inbox showed a sent message.
          .where((eb) =>
            eb.or([
              eb.and([
                eb("account.legacy_whatsapp_connection_id", "is", null),
                eb("account.status", "=", "connected"),
              ]),
              eb.and([
                eb("account.legacy_whatsapp_connection_id", "is not", null),
                eb.exists(
                  eb
                    .selectFrom("whatsapp_connections as live")
                    .select("live.id")
                    .whereRef(
                      "live.id",
                      "=",
                      "account.legacy_whatsapp_connection_id",
                    )
                    .where("live.status", "=", "connected"),
                ),
              ]),
            ]),
          )
          .where("conversation.archived_at", "is", null)
          .where("account.provider", "in", authority.enabledProviders)
          .orderBy("intent.next_attempt_at")
          .orderBy("intent.created_at")
          .forUpdate("intent")
          .skipLocked()
          .executeTakeFirst();
        if (!row || !isChannel(row.channel) || !isChannelProvider(row.provider))
          return null;
        if (!isChannelProviderEnabled(authority, row.provider)) return null;
        const leaseToken = crypto.randomUUID();
        const updated = await trx
          .updateTable("outbound_message_intents")
          .set({
            status: "dispatching",
            lease_token: leaseToken,
            lease_expires_at: new Date(Date.now() + LEASE_MS),
            attempts: sql`attempts + 1`,
            updated_at: new Date(),
          })
          .where("id", "=", row.id)
          .where("status", "=", "pending")
          .returning("id")
          .executeTakeFirst();
        if (!updated) return null;
        return {
          id: row.id,
          companyId: company.id,
          channelAccountId: row.channel_account_id,
          conversationId: row.conversation_id,
          messageId: row.message_id ?? undefined,
          operation: row.operation,
          idempotencyKey: row.idempotency_key,
          requestFingerprint: row.request_fingerprint,
          normalizedPayload: row.normalized_payload,
          attemptKey: `${row.id}:${Number(row.attempts) + 1}`,
          leaseToken,
          provider: row.provider,
          channel: row.channel,
        };
      });
      if (!claim) continue;
      if (!background) {
        await dispatchClaim(tenantDb, company.id, claim);
        return { worked: true };
      }
      const accountId = claim.channelAccountId;
      const work = dispatchClaim(tenantDb, company.id, claim)
        .catch((error) =>
          logger.warn(
            { err: formatError(error), companyId: company.id },
            "Outbound dispatch failed after its claim",
          ),
        )
        .finally(() => {
          inFlight.delete(accountId);
          // The account's next message, if any, can go now.
          wakeChannelOutbound();
        });
      inFlight.set(accountId, work);
      return { worked: true };
    } catch (error) {
      logger.warn(
        { err: formatError(error), companyId: company.id },
        "Outbound dispatch skipped a workspace",
      );
    }
  }
  return { worked: false, nextDueMs: nextDueInMs };
}

/** Send one claimed intent and record what came of it. */
async function dispatchClaim(
  tenantDb: Awaited<ReturnType<typeof getTenantConnection>>,
  companyId: string,
  claim: ClaimedIntent,
): Promise<void> {
  let result: ProviderSendResult;
  if (!(await isClaimStillAuthorized(claim))) {
    result = {
      outcome: "permanent_failure",
      errorCode: "authorization_or_resource_state_revoked",
    };
    await completeClaim(companyId, claim, result);
    return;
  }
  result = await withLeaseRenewal(tenantDb, claim, async () => {
    try {
      // Capability resolution is part of the fail-closed dispatch path, not a
      // UI-only hint. Invalid provider capability state cannot send.
      const capabilities = await resolveAdapterCapabilities(
        channelAdapterRegistry,
        claim.channel,
        claim.provider,
        {
          companyId: companyId,
          channelAccountId: claim.channelAccountId,
          conversationId: claim.conversationId,
          messageId: claim.messageId,
          now: new Date().toISOString(),
        },
      );
      if (!capabilities.outboundInitiation && claim.operation === "initiate") {
        result = {
          outcome: "permanent_failure",
          errorCode: "outbound_initiation_unsupported",
        };
      } else if (claim.operation.startsWith("action:")) {
        const action = await channelAdapterRegistry
          .get(claim.channel, claim.provider)
          .perform({
            companyId: claim.companyId,
            channelAccountId: claim.channelAccountId,
            conversationId: claim.conversationId,
            operation: claim.operation.slice("action:".length),
            idempotencyKey: claim.idempotencyKey,
            payload: claim.normalizedPayload,
          });
        if (action.outcome === "accepted" || action.outcome === "confirmed") {
          result = {
            outcome: action.outcome,
            providerRequestId: action.providerRequestId,
          };
        } else {
          const actionFailure = action as Exclude<
            ProviderActionResult,
            { outcome: "accepted" | "confirmed" }
          >;
          result = {
            outcome:
              actionFailure.outcome === "transient_failure"
                ? "transient_failure"
                : actionFailure.outcome === "uncertain"
                  ? "uncertain"
                  : "permanent_failure",
            errorCode: actionFailure.errorCode,
            retryAfterMs: actionFailure.retryAfterMs,
          };
        }
      } else {
        result = await channelAdapterRegistry
          .get(claim.channel, claim.provider)
          .send(claim);
      }
    } catch {
      result = {
        outcome: "uncertain",
        errorCode: "adapter_outcome_unknown",
      };
    }
    return result;
  });
  await completeClaim(companyId, claim, result);
}

/**
 * The user an intent is dispatched on behalf of.
 *
 * Every intent - a send or an action - must name one, because dispatch
 * re-verifies that user's permission, the conversation's state, and the
 * assignment before touching the provider. An intent that omits it is
 * indistinguishable from one whose actor was revoked, and is dropped.
 */
export function intentActorUserId(
  normalizedPayload: Record<string, unknown>,
): string | null {
  const actorUserId = normalizedPayload.actorUserId;
  return typeof actorUserId === "string" && actorUserId ? actorUserId : null;
}

async function isClaimStillAuthorized(claim: ClaimedIntent): Promise<boolean> {
  const actorUserId = intentActorUserId(claim.normalizedPayload);
  if (!actorUserId) return false;
  const member = await getMemberWithPermissions(claim.companyId, actorUserId);
  if (!member?.permissions.can_send_messages) return false;
  const tenantDb = await getTenantConnection(claim.companyId);
  // Checked here as well as where the message was composed: a scheduled
  // message or an automation queues its intent by another road, and none of
  // them may reach someone who has not accepted the account yet.
  if (await isAwaitingAcceptance(tenantDb, claim.conversationId)) return false;
  if (await hasLeftConversation(tenantDb, claim.conversationId)) return false;
  const conversation = await tenantDb
    .selectFrom("conversations as conversation")
    .innerJoin(
      "channel_accounts as account",
      "account.id",
      "conversation.channel_account_id",
    )
    .leftJoin(
      "whatsapp_connections as connection",
      "connection.id",
      "account.legacy_whatsapp_connection_id",
    )
    .select([
      "conversation.legacy_contact_id",
      "conversation.archived_at",
      "account.status as account_status",
      "account.legacy_whatsapp_connection_id",
      "connection.status as connection_status",
      "account.archived_at as account_archived_at",
    ])
    .where("conversation.id", "=", claim.conversationId)
    .where("conversation.channel_account_id", "=", claim.channelAccountId)
    .executeTakeFirst();
  // A linked-device account mirrors a WhatsApp connection, and that
  // connection is the authority for whether the phone is online. The mirror
  // only refreshes when a message flows through the bridge, so a phone that
  // reconnected quietly would otherwise leave every queued send unclaimed.
  const liveStatus =
    conversation?.legacy_whatsapp_connection_id != null
      ? conversation.connection_status
      : conversation?.account_status;
  if (
    !conversation ||
    conversation.archived_at ||
    conversation.account_archived_at ||
    liveStatus !== "connected"
  ) {
    return false;
  }
  if (conversation.legacy_contact_id) {
    const contact = await tenantDb
      .selectFrom("contacts")
      .select("is_blocked")
      .where("id", "=", conversation.legacy_contact_id)
      .executeTakeFirst();
    if (!contact || contact.is_blocked) return false;
    // Re-checked at dispatch: a customer blocked after this send was queued
    // must not receive it.
    if (
      (await isSuppressionEnforced(tenantDb)) &&
      !(
        await resolveContactOutboundPolicy(tenantDb, {
          contactId: conversation.legacy_contact_id,
        })
      ).allowed
    ) {
      return false;
    }
  }
  const assignment = await tenantDb
    .selectFrom("contact_assignments")
    .select("assigned_to")
    .where("unassigned_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("conversation_id", "=", claim.conversationId),
        conversation.legacy_contact_id
          ? eb("contact_id", "=", conversation.legacy_contact_id)
          : eb.val(false),
      ]),
    )
    .executeTakeFirst();
  if (assignment) return assignment.assigned_to === actorUserId;
  return member.permissions.can_view_all_chats;
}

async function completeClaim(
  companyId: string,
  claim: ClaimedIntent,
  result: ProviderSendResult,
): Promise<void> {
  const tenantDb = await getTenantConnection(companyId);
  await completeClaimTransaction(tenantDb, companyId, claim, result);
  // Every settled outcome may have queued realtime fanout.
  wakeChannelMessageDelivery("realtime");
}

async function completeClaimTransaction(
  tenantDb: Awaited<ReturnType<typeof getTenantConnection>>,
  companyId: string,
  claim: ClaimedIntent,
  result: ProviderSendResult,
): Promise<void> {
  await tenantDb.transaction().execute(async (trx) => {
    let expired = false;
    const fenced = await trx
      .selectFrom("outbound_message_intents")
      .select(["id", "attempts", "message_id", "created_at"])
      .where("id", "=", claim.id)
      .where("status", "=", "dispatching")
      .where("lease_token", "=", claim.leaseToken)
      .forUpdate()
      .executeTakeFirst();
    if (!fenced) return;
    const common = {
      lease_token: null,
      lease_expires_at: null,
      provider_request_id: result.providerRequestId ?? null,
      updated_at: new Date(),
    };
    if (result.outcome === "accepted" || result.outcome === "confirmed") {
      await trx
        .updateTable("outbound_message_intents")
        .set({
          ...common,
          status: result.outcome === "confirmed" ? "confirmed" : "handed_off",
          last_error_code: null,
        })
        .where("id", "=", claim.id)
        .execute();
      if (
        fenced.message_id &&
        claim.operation.startsWith("action:") &&
        result.outcome === "confirmed"
      ) {
        if (claim.operation === "action:delete") {
          await trx
            .updateTable("messages")
            .set({ deleted_by_sender: true, deleted_at: new Date() })
            .where("id", "=", fenced.message_id)
            .execute();
        } else if (claim.operation === "action:edit") {
          const textContent = claim.normalizedPayload.textContent;
          if (typeof textContent === "string") {
            await trx
              .updateTable("messages")
              .set({ content: textContent, text_content: textContent })
              .where("id", "=", fenced.message_id)
              .execute();
          }
        }
      }
      if (fenced.message_id && !claim.operation.startsWith("action:")) {
        await trx
          .updateTable("messages")
          .set({
            status: result.outcome === "confirmed" ? "sent" : "pending",
            ...(result.externalMessageId
              ? {
                  message_id: result.externalMessageId,
                  external_message_id: result.externalMessageId,
                }
              : {}),
            ...(result.externalIdentityScope
              ? { external_identity_scope: result.externalIdentityScope }
              : {}),
          })
          .where("id", "=", fenced.message_id)
          .execute();
        // The fanout queued when the message was inserted announced it while
        // it was still pending. The provider result is what turns it into a
        // sent message, and nothing told the browser, so a delivered message
        // kept spinning in the sender's own thread until they reloaded.
        //
        // The outbox is keyed on (company, message, kind) and this insert is
        // ON CONFLICT DO NOTHING, which is safe both ways round because the
        // delivery worker re-reads the message when it runs: if the earlier
        // row is still queued the insert is dropped and that row delivers the
        // status set just above, and if the worker already holds it the
        // insert waits on the key and lands once the delivered row is gone.
        await enqueueOutboundRealtimeFanout(
          trx,
          companyId,
          claim.channelAccountId,
          claim.conversationId,
          fenced.message_id,
        );
      }
      return;
    }
    let failure = result as Exclude<
      ProviderSendResult,
      { outcome: "accepted" | "confirmed" }
    >;
    if (
      failure.outcome === "transient_failure" &&
      Date.now() - new Date(fenced.created_at).getTime() >
        TRANSIENT_RETRY_MAX_AGE_MS &&
      // Counts the attempt that just failed.
      fenced.attempts >= TRANSIENT_RETRY_MIN_ATTEMPTS
    ) {
      logger.warn(
        {
          companyId,
          intentId: claim.id,
          provider: claim.provider,
          errorCode: failure.errorCode,
        },
        "Outbound intent gave up after its retry window",
      );
      // The provider's own reason is what the sender is shown; the intent
      // records that it was the age, not the reason, that ended it.
      failure = { outcome: "permanent_failure", errorCode: failure.errorCode };
      expired = true;
    }
    const transient = failure.outcome === "transient_failure";
    await trx
      .updateTable("outbound_message_intents")
      .set({
        ...common,
        status: transient
          ? "pending"
          : failure.outcome === "uncertain"
            ? "uncertain"
            : "failed",
        next_attempt_at: transient
          ? new Date(
              Date.now() +
                (failure.retryAfterMs ??
                  Math.min(
                    15 * 60_000,
                    5_000 * 2 ** Math.min(fenced.attempts, 8),
                  )),
            )
          : new Date(),
        last_error_code: expired
          ? `${TRANSIENT_RETRY_EXPIRED_CODE}:${failure.errorCode}`.slice(0, 200)
          : failure.errorCode,
      })
      .where("id", "=", claim.id)
      .execute();
    if (
      fenced.message_id &&
      failure.outcome === "uncertain" &&
      !claim.operation.startsWith("action:")
    ) {
      await markSendOutcomeUnknown(trx, companyId, {
        messageId: fenced.message_id,
        channelAccountId: claim.channelAccountId,
        conversationId: claim.conversationId,
        reason: failure.errorCode,
      });
    } else if (
      fenced.message_id &&
      !transient &&
      !claim.operation.startsWith("action:")
    ) {
      await trx
        .updateTable("messages")
        .set({
          status: "failed",
          // The adapter's code, so the sender is told why (a closed
          // messaging window, a rejected file) instead of a bare failure.
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({
            error: failure.errorCode,
          })}::jsonb`,
        })
        .where("id", "=", fenced.message_id)
        .execute();
      // A send that failed must stop looking pending as well, or the sender
      // waits on a message that is never going anywhere.
      await enqueueOutboundRealtimeFanout(
        trx,
        companyId,
        claim.channelAccountId,
        claim.conversationId,
        fenced.message_id,
      );
    }
  });
}

/**
 * Show a send whose outcome is unknown as unconfirmed rather than sending.
 *
 * It cannot be retried: Telegram has no send idempotency key, so a send that
 * may already have been delivered would be delivered twice. It cannot be
 * failed either, for the same reason. What the sender needs is the legacy
 * path's amber "unconfirmed" mark - the message stays pending, with
 * metadata.error = send_outcome_unknown - so they check the conversation
 * before sending again. Without it the message spun as "Sending" for ever,
 * because nothing else ever moves an uncertain intent's message (#381).
 */
async function markSendOutcomeUnknown(
  trx: Transaction<TenantDatabase>,
  companyId: string,
  message: {
    messageId: string;
    channelAccountId: string;
    conversationId: string;
    reason: string;
  },
): Promise<void> {
  const metadata = {
    error: "send_outcome_unknown",
    error_message: message.reason,
  };
  const updated = await trx
    .updateTable("messages")
    .set({
      metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb`,
    })
    .where("id", "=", message.messageId)
    // A receipt that already proved delivery wins over an unknown outcome.
    .where("status", "=", "pending")
    .returning("id")
    .executeTakeFirst();
  if (!updated) return;
  await enqueueOutboundRealtimeFanout(
    trx,
    companyId,
    message.channelAccountId,
    message.conversationId,
    message.messageId,
  );
}

/**
 * Settle intents whose dispatcher lost its lease without recording a result.
 *
 * The provider may or may not have accepted the send, so the intent becomes
 * uncertain and its message is marked unconfirmed, exactly as an uncertain
 * provider result is. Runs at startup and then periodically: a process that
 * stops inside the lease leaves the intent dispatching with a lease that has
 * not expired yet, which a startup-only sweep would never see again.
 */
export async function recoverExpiredLeases(): Promise<void> {
  const active = await db
    .selectFrom("companies")
    .select("id")
    .where("status", "=", "active")
    .orderBy("id")
    .execute();
  // Only workspaces holding a dispatching intent whose lease has run out need
  // the update below; one probe finds them. A workspace whose probe fails is
  // reported due and runs (and logs) the recovery exactly as before.
  const reference = new Date();
  const leases = await probeTenantQueueDue(
    active.map(({ id }) => id),
    leaseDue,
    reference,
  );
  // Strictly before the reference, as the update below compares; a lease
  // expiring later is recovered on a later run, as it always was.
  const companies = active.filter(({ id }) => {
    const inMs = leases.get(id);
    return inMs !== null && (inMs === undefined || inMs < LEASE_PROBE_SLACK_MS);
  });
  let recoveredAny = false;
  for (const company of companies) {
    // One unusable workspace must not stop lease recovery for the rest. This
    // runs once at startup and its rejection previously escaped as an
    // unhandled promise, taking the dispatch loop with it: a workspace whose
    // schema was missing or half-built left every other workspace's outbound
    // messages sitting pending for ever, with nothing logged against them.
    try {
      const tenantDb = await getTenantConnection(company.id);
      await tenantDb.transaction().execute(async (trx) => {
        const recovered = await trx
          .updateTable("outbound_message_intents")
          .set({
            status: "uncertain",
            lease_token: null,
            lease_expires_at: null,
            last_error_code: LEASE_EXPIRED_ERROR_CODE,
            updated_at: new Date(),
          })
          .where("status", "=", "dispatching")
          .where("lease_expires_at", "<", new Date())
          .returning([
            "message_id",
            "operation",
            "channel_account_id",
            "conversation_id",
          ])
          .execute();
        if (recovered.length > 0) recoveredAny = true;
        for (const intent of recovered) {
          if (!intent.message_id || intent.operation.startsWith("action:"))
            continue;
          await markSendOutcomeUnknown(trx, company.id, {
            messageId: intent.message_id,
            channelAccountId: intent.channel_account_id,
            conversationId: intent.conversation_id,
            reason: LEASE_EXPIRED_ERROR_CODE,
          });
        }
      });
    } catch (error) {
      logger.warn(
        { err: formatError(error), companyId: company.id },
        "Outbound lease recovery skipped a workspace",
      );
    }
  }
  if (recoveredAny) wakeChannelMessageDelivery("realtime");
}

/**
 * The update compares with a clock read a moment after the probe, so a lease
 * expiring in that moment would be recovered by it; include it.
 */
const LEASE_PROBE_SLACK_MS = 1_000;

/** Earliest lease expiry among dispatching intents, per workspace. */
export const leaseDue = (schema: string) =>
  sql`SELECT min(lease_expires_at) FROM ${tenantTable(schema, "outbound_message_intents")}
    WHERE status = 'dispatching'`;

const poller = registerChannelPoller(
  CHANNEL_POLLERS.outbound,
  new DispatchPoller(
    async () => {
      if (Date.now() - lastLeaseRecoveryAt >= LEASE_MS) {
        lastLeaseRecoveryAt = Date.now();
        await recoverExpiredLeases();
      }
      const result = await runChannelOutboundPollerPass();
      // Never sleep past the next lease recovery, whatever the idle ceiling:
      // expired leases are recovered every 30 s, as before.
      return {
        ...result,
        nextCheckMs: Math.max(0, lastLeaseRecoveryAt + LEASE_MS - Date.now()),
      };
    },
    (error) =>
      logger.warn(
        { err: formatError(error) },
        "Channel outbound polling failed",
      ),
  ),
);

let startup: Promise<void> | null = null;
let shutdownRequested = false;

export function initializeChannelOutbound(): void {
  shutdownRequested = false;
  if (startup) return;
  lastLeaseRecoveryAt = Date.now();
  startup = recoverExpiredLeases()
    .catch((error) =>
      logger.warn(
        { err: formatError(error) },
        "Channel outbound polling failed",
      ),
    )
    .finally(() => {
      startup = null;
      if (!shutdownRequested) poller.start();
    });
}

export async function shutdownChannelOutbound(): Promise<void> {
  shutdownRequested = true;
  // Startup lease recovery may still be querying; let it finish before the
  // caller tears down the pools it uses.
  await startup;
  await poller.stop();
  // Sends already handed to a provider finish and record their result
  // before the caller closes the pools they write to.
  await settleChannelOutboundInFlight();
}
