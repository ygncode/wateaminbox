import type { TenantDatabase } from "@wateaminbox/database";
import type { Kysely, Transaction } from "kysely";
import { resolveWorkflowContactId } from "./channel-workflow.service.js";
import { resolveCanonicalContactId } from "./contact-merge.service.js";

type ChatsDb = Kysely<TenantDatabase> | Transaction<TenantDatabase>;

/**
 * One reachable thread belonging to a customer.
 *
 * `chatId` is what the web router addresses, and it has to be the same
 * overloaded value an inbox row carries: the conversation when there is one,
 * the contact otherwise - the order `transformContactToChat` uses.
 *
 * Preferring the contact instead inverted it for every neutral thread, so the
 * switcher could not recognise the chat already open: it marked nothing as
 * current, and selecting the open thread set a redirect to itself rather than
 * clearing one.
 */
export interface CustomerChat {
  chatId: string;
  conversationId: string | null;
  contactId: string | null;
  channel: string;
  provider: string;
  accountId: string | null;
  accountName: string | null;
  /** Display address of the endpoint this thread reaches, never a raw secret. */
  address: string | null;
  /**
   * The WhatsApp connection that routes this thread, when one does.
   *
   * The connection is the authority on whether the phone is online - the
   * mirrored channel account only refreshes when a message flows through the
   * bridge - and the composer needs it for the thread it is about to write to,
   * not for the customer's surviving contact.
   */
  connection: {
    id: string;
    name: string | null;
    phoneNumber: string | null;
    status: string;
  } | null;
  /**
   * The WhatsApp JID this thread is sent on, when it has one.
   *
   * Carried because the composer needs the identity of the thread being read,
   * and a contact read cannot supply it: contact reads follow merge aliases to
   * the surviving customer, whose JID is null when that customer arrived on a
   * channel other than WhatsApp.
   */
  jid: string | null;
  displayName: string | null;
  /**
   * The counterpart's picture, as a stored media reference.
   *
   * Left unsigned here: signing needs the workspace, which the route has and
   * the service deliberately does not. Two threads of one customer often
   * differ by face before they differ by anything a label can say.
   */
  avatarUrl: string | null;
  lastMessageAt: Date | null;
  unreadCount: number;
}

/**
 * Every contact row that now resolves to `canonicalId`.
 *
 * Merges chain, so this walks the alias graph downward - canonical first, then
 * the rows merged into it, then rows merged into those. The depth bound is the
 * same one `resolveCanonicalContactId` uses walking upward; a cycle or an
 * unexpectedly deep chain stops the walk rather than looping.
 *
 * Exported because the chat list needs the same grouping the chat switcher
 * shows. Two different answers to "who is this customer" would let a thread be
 * hidden from the list without appearing behind the switcher.
 */
export async function resolveMergedContactIds(
  db: ChatsDb,
  canonicalId: string,
  maxDepth = 8,
): Promise<string[]> {
  const collected = new Set<string>([canonicalId]);
  let frontier = [canonicalId];
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const rows = await db
      .selectFrom("contacts")
      .select("id")
      .where("merged_into_contact_id", "in", frontier)
      .execute();
    frontier = rows.map((row) => row.id).filter((id) => !collected.has(id));
    for (const id of frontier) collected.add(id);
  }
  return [...collected];
}

/**
 * The threads a customer can be reached on, newest activity first.
 *
 * Reachable is the operative word: a thread whose channel account has been
 * archived is history, not a way to contact anyone, and is left out. Its
 * messages still belong to the customer and still appear in their timeline.
 *
 * Resolved through endpoints rather than by walking merge aliases: endpoints
 * are what a merge actually moves, every conversation carries exactly one
 * endpoint-linked participant, and that path also covers a neutral thread that
 * has no `legacy_contact_id` to walk back from.
 *
 * The merged contact rows are still unioned in, because a contact that predates
 * the spine - no endpoint, no conversation - has a chat in the inbox that the
 * endpoint path cannot see. Dropping it would hide a real thread.
 */
export async function listCustomerChats(
  db: ChatsDb,
  requestedContactId: string,
): Promise<CustomerChat[]> {
  // The chat list addresses a thread by whichever id it has - the legacy
  // contact for a bridged WhatsApp chat, the conversation for a neutral one -
  // so the switcher is asked with either. Mapping the conversation back to its
  // customer first is what the contact profile does; without it a Telegram
  // chat answered "no other chats" and the switcher hid itself on exactly the
  // merged customer it exists for.
  const workflowContactId =
    (await resolveWorkflowContactId(db, requestedContactId)) ??
    requestedContactId;
  const canonicalId =
    (await resolveCanonicalContactId(db, workflowContactId)) ??
    workflowContactId;
  const contactIds = await resolveMergedContactIds(db, canonicalId);

  const [viaEndpoint, viaContact] = await Promise.all([
    db
      .selectFrom("contact_endpoints as endpoint")
      .innerJoin(
        "conversation_participants as participant",
        "participant.contact_endpoint_id",
        "endpoint.id",
      )
      .innerJoin(
        "conversations as conversation",
        "conversation.id",
        "participant.conversation_id",
      )
      .leftJoin(
        "channel_accounts as account",
        "account.id",
        "conversation.channel_account_id",
      )
      .leftJoin("conversation_states as state", (join) =>
        join.onRef("state.conversation_id", "=", "conversation.id"),
      )
      .leftJoin("contacts as legacy", (join) =>
        join.onRef("legacy.id", "=", "conversation.legacy_contact_id"),
      )
      .leftJoin("whatsapp_connections as connection", (join) =>
        join.onRef(
          "connection.id",
          "=",
          "account.legacy_whatsapp_connection_id",
        ),
      )
      .select([
        "legacy.jid as jid",
        "connection.id as connection_id",
        "connection.name as connection_name",
        "connection.phone_number as connection_phone_number",
        "connection.status as connection_status",
        "conversation.id as conversation_id",
        "conversation.legacy_contact_id as legacy_contact_id",
        "conversation.last_message_at as last_message_at",
        "endpoint.channel as channel",
        "endpoint.provider as provider",
        "endpoint.address_display as address_display",
        "endpoint.normalized_address as normalized_address",
        "endpoint.display_name as display_name",
        "endpoint.avatar_url as endpoint_avatar_url",
        "legacy.profile_picture_url as legacy_avatar_url",
        "account.id as account_id",
        "account.display_name as account_name",
        "state.unread_count as unread_count",
      ])
      .where("endpoint.contact_id", "in", contactIds)
      .where("conversation.archived_at", "is", null)
      .where("participant.left_at", "is", null)
      // Personal threads only. A group the customer happens to be in is a
      // place, not another chat with them: listing it here labelled a
      // fifty-message group as a second thread of one customer, and picking it
      // from a control that says "Switch chats" reads as switching to the same
      // person. Groups are reached from the chat list, where they are named.
      .where("conversation.kind", "=", "direct")
      // A thread whose account was archived cannot be written to: the
      // credentials are gone and the dispatcher will never claim its intents.
      // Offering it in the switcher queues a message that sits pending for
      // ever with no error, which reads as the product losing the message.
      .where("account.archived_at", "is", null)
      .execute(),
    db
      .selectFrom("contacts as contact")
      .leftJoin("whatsapp_connections as connection", (join) =>
        join.onRef("connection.id", "=", "contact.whatsapp_connection_id"),
      )
      .leftJoin("conversation_states as state", (join) =>
        join.onRef("state.contact_id", "=", "contact.id"),
      )
      .select([
        "contact.id as contact_id",
        "contact.jid as jid",
        "contact.phone_number as phone_number",
        "contact.push_name as push_name",
        "contact.custom_name as custom_name",
        "contact.profile_picture_url as profile_picture_url",
        "connection.id as connection_id",
        "connection.name as connection_name",
        "connection.status as connection_status",
        "state.unread_count as unread_count",
        "state.last_message_at as last_message_at",
      ])
      .where("contact.id", "in", contactIds)
      .execute(),
  ]);

  const chats = new Map<string, CustomerChat>();
  // Threads the endpoint pass already described, by the contact that owns
  // them. The fallback below is keyed by contact while these are keyed by
  // conversation, so without this the same thread is returned twice.
  const describedContacts = new Set<string>();
  for (const row of viaEndpoint) {
    const chatId = row.conversation_id ?? row.legacy_contact_id!;
    chats.set(chatId, {
      chatId,
      conversationId: row.conversation_id,
      contactId: row.legacy_contact_id,
      channel: row.channel,
      provider: row.provider,
      accountId: row.account_id,
      accountName: row.account_name,
      address: row.address_display ?? row.normalized_address,
      connection: row.connection_id
        ? {
            id: row.connection_id,
            name: row.connection_name,
            phoneNumber: row.connection_phone_number,
            // Absent only for a row the bridge has not stamped yet; treated
            // as offline rather than assumed live.
            status: row.connection_status ?? "disconnected",
          }
        : null,
      jid: row.jid,
      displayName: row.display_name,
      // The endpoint's own picture is the thread's face; the bridged contact's
      // is the fallback for a thread whose endpoint was never fetched.
      avatarUrl: row.endpoint_avatar_url ?? row.legacy_avatar_url,
      lastMessageAt: row.last_message_at,
      unreadCount: Number(row.unread_count ?? 0),
    });
    if (row.legacy_contact_id) describedContacts.add(row.legacy_contact_id);
  }
  for (const row of viaContact) {
    // A contact whose thread the endpoint pass already described is the same
    // chat, not a second one; the endpoint row carries the better identity.
    if (describedContacts.has(row.contact_id) || chats.has(row.contact_id)) {
      continue;
    }
    chats.set(row.contact_id, {
      chatId: row.contact_id,
      conversationId: null,
      contactId: row.contact_id,
      channel: "whatsapp",
      provider: "whatsapp_linked_device",
      accountId: row.connection_id,
      accountName: row.connection_name,
      address: row.phone_number ?? row.jid,
      connection: row.connection_id
        ? {
            id: row.connection_id,
            name: row.connection_name,
            phoneNumber: row.phone_number,
            status: row.connection_status ?? "disconnected",
          }
        : null,
      jid: row.jid,
      displayName: row.custom_name ?? row.push_name,
      avatarUrl: row.profile_picture_url,
      lastMessageAt: row.last_message_at,
      unreadCount: Number(row.unread_count ?? 0),
    });
  }

  return [...chats.values()].sort((a, b) => {
    const left = a.lastMessageAt?.getTime() ?? 0;
    const right = b.lastMessageAt?.getTime() ?? 0;
    if (left !== right) return right - left;
    return a.chatId.localeCompare(b.chatId);
  });
}
