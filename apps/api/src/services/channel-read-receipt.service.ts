import { createHash } from "node:crypto";
import type { TenantDatabase } from "@wateaminbox/database";
import { isChannel, isChannelProvider } from "@wateaminbox/shared";
import type { Kysely } from "kysely";
import { resolveAdapterCapabilities } from "../channel-spine/application/adapter-registry.js";
import { channelAdapterRegistry } from "../channel-spine/registry.js";
import { createLogger, formatError } from "../lib/logger.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import { wakeChannelOutbound } from "./channel-poller.js";

const logger = createLogger("ChannelReadReceipt");

/**
 * Providers whose adapters are asked to send a read receipt.
 *
 * Deliberately a short list rather than "every adapter that says it has read
 * receipts": resolving capabilities can be a network call for some providers
 * (a gateway), and this runs every time a conversation is opened. A linked
 * WhatsApp device sends its own receipts through the worker.
 */
const READ_RECEIPT_PROVIDERS: ReadonlySet<string> = new Set(["meta_cloud"]);

/**
 * Tell the customer their messages were read, on channels that support it.
 *
 * Called when someone opens a conversation. It queues an ordinary outbound
 * action for the newest inbound message, which on WhatsApp marks that message
 * and everything before it as read. Going through the queue means the
 * dispatcher applies the same checks as for a reply: the reader must still be
 * allowed to act in the conversation when the receipt is sent.
 *
 * Best effort by design. A receipt is a courtesy; failing to queue one must
 * never fail the request that marked the conversation read.
 */
export async function queueProviderReadReceipt(
  tenantDb: Kysely<TenantDatabase>,
  input: { companyId: string; conversationId: string; userId: string },
): Promise<boolean> {
  try {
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
        "account.status",
      ])
      .where("conversation.id", "=", input.conversationId)
      .where("conversation.archived_at", "is", null)
      .where("account.archived_at", "is", null)
      .executeTakeFirst();
    if (
      !conversation ||
      conversation.status !== "connected" ||
      !READ_RECEIPT_PROVIDERS.has(conversation.provider) ||
      !isChannelProvider(conversation.provider) ||
      !isChannel(conversation.channel) ||
      !channelAdapterRegistry.has(conversation.channel, conversation.provider)
    ) {
      return false;
    }
    const authority = await getChannelSpineWorkspaceAuthority(input.companyId);
    if (
      authority.writeAuthority !== "neutral" ||
      !isChannelProviderEnabled(authority, conversation.provider)
    ) {
      return false;
    }
    const capabilities = await resolveAdapterCapabilities(
      channelAdapterRegistry,
      conversation.channel,
      conversation.provider,
      {
        companyId: input.companyId,
        channelAccountId: conversation.channel_account_id,
        now: new Date().toISOString(),
      },
    );
    if (
      !capabilities.readReceipts ||
      capabilities.constraints.readReceiptAction !== "mark_read"
    ) {
      return false;
    }
    const newest = await tenantDb
      .selectFrom("messages")
      .select(["id", "external_message_id"])
      .where("conversation_id", "=", input.conversationId)
      .where("direction", "=", "inbound")
      .where("external_message_id", "is not", null)
      .orderBy("timestamp", "desc")
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!newest?.external_message_id) return false;

    const payload = {
      // The dispatcher re-verifies this user's permission and assignment.
      actorUserId: input.userId,
      externalMessageId: newest.external_message_id,
    };
    const inserted = await tenantDb
      .insertInto("outbound_message_intents")
      .values({
        channel_account_id: conversation.channel_account_id,
        conversation_id: input.conversationId,
        message_id: newest.id,
        scheduled_message_id: null,
        operation: "action:mark_read",
        // One receipt per message, whoever opens the conversation and
        // however often.
        idempotency_key: `mark_read:${newest.id}`,
        request_fingerprint: createHash("sha256")
          .update(
            JSON.stringify({ externalMessageId: newest.external_message_id }),
          )
          .digest("hex"),
        normalized_payload: payload,
        lease_token: null,
        lease_expires_at: null,
        provider_request_id: null,
        last_error_code: null,
      })
      // Already sent, or on its way: nothing to do. One that failed is
      // tried again on behalf of whoever opened the conversation now - the
      // usual reason is that the earlier reader was not allowed to act in
      // it (assigned to someone else), and this one may be.
      .onConflict((oc) =>
        oc
          .columns(["channel_account_id", "operation", "idempotency_key"])
          .doUpdateSet({
            status: "pending",
            normalized_payload: payload,
            next_attempt_at: new Date(),
            last_error_code: null,
            updated_at: new Date(),
          })
          .where("outbound_message_intents.status", "=", "failed"),
      )
      .returning("id")
      .executeTakeFirst();
    if (!inserted) return false;
    wakeChannelOutbound();
    return true;
  } catch (error) {
    logger.warn(
      {
        err: formatError(error),
        companyId: input.companyId,
        conversationId: input.conversationId,
      },
      "Read receipt could not be queued",
    );
    return false;
  }
}
