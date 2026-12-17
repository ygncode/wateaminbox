import type { TenantDatabase } from "@wateaminbox/database";
import type { Kysely, Transaction } from "kysely";

type ConversationDb = Kysely<TenantDatabase> | Transaction<TenantDatabase>;

/**
 * What a conversation should be called in a list, a header, or a notification.
 *
 * A subject is authoritative when the provider gives one - a group title, an
 * email thread subject. Direct conversations usually have none: the identity
 * lives on the counterpart's endpoint, which is where a provider puts a
 * person's name. Without this fallback such a thread rendered under a generic
 * placeholder, so every Telegram chat in the inbox looked identically named.
 *
 * `is_self` marks the workspace's own endpoint in the thread and is excluded,
 * or a direct conversation would be named after the connected bot rather than
 * the person writing to it.
 */
export async function resolveConversationDisplayNames(
  db: ConversationDb,
  conversationIds: readonly string[],
): Promise<Map<string, string>> {
  const counterparts = await resolveConversationCounterparts(
    db,
    conversationIds,
  );
  const names = new Map<string, string>();
  for (const [conversationId, counterpart] of counterparts) {
    if (counterpart.displayName)
      names.set(conversationId, counterpart.displayName);
  }
  return names;
}

/**
 * The other party of each conversation, in one query.
 *
 * Used by the inbox list, which needs a name and a picture per row; resolving
 * these one conversation at a time would reintroduce an N+1 on the hottest
 * read in the product.
 */
export async function resolveConversationCounterparts(
  db: ConversationDb,
  conversationIds: readonly string[],
): Promise<Map<string, ConversationCounterpart>> {
  const counterparts = new Map<string, ConversationCounterpart>();
  if (conversationIds.length === 0) return counterparts;
  const rows = await db
    .selectFrom("conversation_participants as participant")
    .innerJoin(
      "contact_endpoints as endpoint",
      "endpoint.id",
      "participant.contact_endpoint_id",
    )
    .innerJoin(
      "conversations as conversation",
      "conversation.id",
      "participant.conversation_id",
    )
    .select([
      "participant.conversation_id",
      "conversation.kind",
      "conversation.avatar_url as conversation_avatar_url",
      "endpoint.display_name",
      "endpoint.address_display",
      "endpoint.normalized_address",
      "endpoint.external_id",
      "endpoint.avatar_url",
    ])
    .where("participant.conversation_id", "in", [...conversationIds])
    .where("participant.is_self", "=", false)
    // Deterministic across calls, so a two-party thread cannot alternate
    // between names when both participants carry one.
    .orderBy("participant.contact_endpoint_id", "asc")
    .execute();
  for (const row of rows) {
    if (counterparts.has(row.conversation_id)) continue;
    counterparts.set(row.conversation_id, {
      displayName:
        row.display_name?.trim() ||
        row.address_display?.trim() ||
        row.normalized_address?.trim() ||
        row.external_id.trim() ||
        null,
      // Only a direct conversation has "the other person". In a group this
      // row is merely the first member, and showing their handle or face as
      // the group's would be wrong.
      addressDisplay:
        row.kind === "direct" ? row.address_display?.trim() || null : null,
      // A group shows its own picture, never a member's.
      avatarUrl:
        row.kind === "direct" ? row.avatar_url : row.conversation_avatar_url,
    });
  }
  // A group nobody has been seen in yet still has a picture of its own.
  const missing = conversationIds.filter((id) => !counterparts.has(id));
  if (missing.length > 0) {
    const pictured = await db
      .selectFrom("conversations")
      .select(["id", "avatar_url"])
      .where("id", "in", missing)
      .where("kind", "<>", "direct")
      .where("avatar_url", "is not", null)
      .execute();
    for (const row of pictured) {
      counterparts.set(row.id, {
        displayName: null,
        addressDisplay: null,
        avatarUrl: row.avatar_url,
      });
    }
  }
  return counterparts;
}

export interface ConversationCounterpart {
  displayName: string | null;
  /** Provider-native handle, e.g. a Telegram "@username". */
  addressDisplay: string | null;
  /** Storage reference, not a URL; the route signs it before returning. */
  avatarUrl: string | null;
}

/**
 * The other party's identity for a direct conversation, for the profile pane.
 *
 * What a provider discloses varies: Telegram gives a username only when the
 * person set one, and never a phone number - a bot cannot request one, so the
 * absence here is a provider limit rather than missing data to backfill.
 */
export async function resolveConversationCounterpart(
  db: ConversationDb,
  conversationId: string,
): Promise<ConversationCounterpart | null> {
  const row = await db
    .selectFrom("conversation_participants as participant")
    .innerJoin(
      "contact_endpoints as endpoint",
      "endpoint.id",
      "participant.contact_endpoint_id",
    )
    .innerJoin(
      "conversations as conversation",
      "conversation.id",
      "participant.conversation_id",
    )
    .select([
      "endpoint.display_name",
      "endpoint.address_display",
      "endpoint.avatar_url",
    ])
    // A group has members, not a counterpart.
    .where("conversation.kind", "=", "direct")
    .where("participant.conversation_id", "=", conversationId)
    .where("participant.is_self", "=", false)
    .orderBy("participant.contact_endpoint_id", "asc")
    .executeTakeFirst();
  if (!row) {
    // What a group has is a picture of its own.
    const group = await db
      .selectFrom("conversations")
      .select("avatar_url")
      .where("id", "=", conversationId)
      .where("kind", "<>", "direct")
      .where("avatar_url", "is not", null)
      .executeTakeFirst();
    return group
      ? { displayName: null, addressDisplay: null, avatarUrl: group.avatar_url }
      : null;
  }
  return {
    displayName: row.display_name?.trim() || null,
    addressDisplay: row.address_display?.trim() || null,
    avatarUrl: row.avatar_url,
  };
}

/** Single-conversation convenience over the batch lookup. */
export async function resolveConversationDisplayName(
  db: ConversationDb,
  conversationId: string,
  subject: string | null,
): Promise<string | null> {
  const trimmed = subject?.trim();
  if (trimmed) return trimmed;
  const names = await resolveConversationDisplayNames(db, [conversationId]);
  return names.get(conversationId) ?? null;
}

/**
 * Pictures for customers who have none of their own, taken from the person
 * they are on a channel.
 *
 * A customer row carries a profile picture only when a WhatsApp worker set
 * one. Someone who arrived on another channel has theirs on the endpoint of
 * their direct conversation, and without this their row shows initials
 * while the same person, before they became a customer, showed a face.
 *
 * Returns storage references keyed by contact; the caller signs them.
 */
export async function resolveContactChannelAvatars(
  db: ConversationDb,
  contactIds: readonly string[],
): Promise<Map<string, string>> {
  const avatars = new Map<string, string>();
  if (contactIds.length === 0) return avatars;
  const rows = await db
    .selectFrom("conversations as conversation")
    .innerJoin(
      "conversation_participants as participant",
      "participant.conversation_id",
      "conversation.id",
    )
    .innerJoin(
      "contact_endpoints as endpoint",
      "endpoint.id",
      "participant.contact_endpoint_id",
    )
    .select(["conversation.legacy_contact_id", "endpoint.avatar_url"])
    .where("conversation.legacy_contact_id", "in", [...contactIds])
    .where("conversation.kind", "=", "direct")
    .where("participant.is_self", "=", false)
    .where("endpoint.avatar_url", "is not", null)
    // The conversation most recently active wins when a customer has several.
    .orderBy("conversation.last_message_at", "desc")
    .execute();
  for (const row of rows) {
    if (
      row.legacy_contact_id &&
      row.avatar_url &&
      !avatars.has(row.legacy_contact_id)
    ) {
      avatars.set(row.legacy_contact_id, row.avatar_url);
    }
  }
  return avatars;
}
