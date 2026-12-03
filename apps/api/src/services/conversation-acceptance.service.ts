import type { TenantDatabase } from "@wateaminbox/database";
import type { Kysely, Transaction } from "kysely";

type AcceptanceDb = Kysely<TenantDatabase> | Transaction<TenantDatabase>;

/** The reachability a channel reports for someone who has yet to accept. */
export const PENDING_REACHABILITY = "pending";

/**
 * Whether a direct conversation is waiting for the other person to accept.
 *
 * Some networks only let an account write to someone who has accepted it
 * first (a friend request, a follow-back). The channel reports that as the
 * endpoint's reachability on this account. Until it changes, nothing may be
 * sent: on such a network a message to someone who has not accepted is at
 * best undelivered and at worst gets the account sanctioned.
 *
 * Only direct conversations are ever in this state. A group the account is
 * in can be written to whoever is in it.
 */
export async function isAwaitingAcceptance(
  db: AcceptanceDb,
  conversationId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("conversations as conversation")
    .innerJoin(
      "conversation_participants as participant",
      "participant.conversation_id",
      "conversation.id",
    )
    .innerJoin("endpoint_account_states as state", (join) =>
      join
        .onRef(
          "state.contact_endpoint_id",
          "=",
          "participant.contact_endpoint_id",
        )
        .onRef(
          "state.channel_account_id",
          "=",
          "conversation.channel_account_id",
        ),
    )
    .select("state.provider_status")
    .where("conversation.id", "=", conversationId)
    .where("conversation.kind", "=", "direct")
    .where("participant.participant_kind", "=", "external")
    .where("participant.is_self", "=", false)
    .where("participant.left_at", "is", null)
    .where("state.provider_status", "=", PENDING_REACHABILITY)
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

/**
 * Whether the account is no longer in a conversation: it left a group, was
 * removed from it, or the group is gone. The channel reports that as the
 * account's own participant leaving. Nothing can be sent there, and saying so
 * up front beats a message that fails after it was written.
 */
export async function hasLeftConversation(
  db: AcceptanceDb,
  conversationId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("conversation_participants")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .where("is_self", "=", true)
    .where("left_at", "is not", null)
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}
