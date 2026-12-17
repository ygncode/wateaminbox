import { createHash } from "node:crypto";
import type { TenantDatabase } from "@wateaminbox/database";
import { sql, type Transaction } from "kysely";
import { isChannelSpineTenantReady } from "../../../services/channel-spine-readiness.service.js";

export interface LinkedDeviceBridge {
  channelAccountId: string;
  contactEndpointId: string;
  conversationId: string;
  accountParticipantId: string;
  externalParticipantId: string;
  externalThreadId: string;
}

export type LinkedDeviceBridgeResult =
  | { status: "ready"; bridge: LinkedDeviceBridge }
  | {
      status: "unresolved";
      errorCode:
        | "legacy_contact_missing"
        | "legacy_connection_missing"
        | "legacy_endpoint_missing";
    };

interface LegacyConnectionProjection {
  id: string;
  name: string | null;
  phone_number: string | null;
  jid: string | null;
  status:
    | "connected"
    | "connecting"
    | "disconnected"
    | "banned"
    | "pending"
    | "error";
  connected_by: string | null;
  connected_at: Date | null;
  last_sync_at: Date | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

export async function ensureLinkedDeviceAccount(
  trx: Transaction<TenantDatabase>,
  legacyConnectionId: string,
): Promise<boolean> {
  const connection = await trx
    .selectFrom("whatsapp_connections")
    .select([
      "id",
      "name",
      "phone_number",
      "jid",
      "status",
      "connected_by",
      "connected_at",
      "last_sync_at",
      "created_at",
      "updated_at",
      "archived_at",
    ])
    .where("id", "=", legacyConnectionId)
    .executeTakeFirst();
  if (!connection) return false;
  await upsertLinkedDeviceAccount(trx, connection);
  return true;
}

/**
 * The bridge for a contact, built only if it is not already there.
 *
 * `ensureLinkedDeviceBridge` rewrites eight rows, and every one of them is
 * shared by all of that contact's messages. Calling it per message made a
 * backfill rewrite the same conversation, endpoint, presence, and participant
 * rows once for every message in the thread - two hundred thousand times for a
 * four-thousand-contact workspace - which dominated the run and produced most
 * of its write amplification and lock contention.
 *
 * Every identity in the bridge is a deterministic UUID of values this function
 * already has, so when the graph is present it can be described without
 * touching it. Both the conversation and the external participant are checked:
 * the participant carries the foreign key to the endpoint, so its presence is
 * what makes the derived ids safe to reference. Anything less than a complete
 * graph falls through and is built properly.
 */
async function resolveLinkedDeviceBridge(
  trx: Transaction<TenantDatabase>,
  legacyContactId: string,
): Promise<LinkedDeviceBridgeResult> {
  const contact = await trx
    .selectFrom("contacts")
    .select(["id", "whatsapp_connection_id", "jid"])
    .where("id", "=", legacyContactId)
    .executeTakeFirst();
  if (!contact?.whatsapp_connection_id || !contact.jid) {
    return ensureLinkedDeviceBridge(trx, legacyContactId);
  }
  const channelAccountId = contact.whatsapp_connection_id;
  const conversationId = contact.id;
  const contactEndpointId = deterministicChannelUuid(
    "linked-device-endpoint",
    channelAccountId,
    contact.jid,
  );
  const externalParticipantId = deterministicChannelUuid(
    "linked-device-external-participant",
    conversationId,
    contactEndpointId,
  );
  const [conversation, participant] = await Promise.all([
    trx
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", conversationId)
      .where("channel_account_id", "=", channelAccountId)
      .executeTakeFirst(),
    trx
      .selectFrom("conversation_participants")
      .select("id")
      .where("id", "=", externalParticipantId)
      .executeTakeFirst(),
  ]);
  if (!conversation || !participant) {
    return ensureLinkedDeviceBridge(trx, legacyContactId);
  }
  return {
    status: "ready",
    bridge: {
      channelAccountId,
      contactEndpointId,
      conversationId,
      accountParticipantId: deterministicChannelUuid(
        "linked-device-account-participant",
        conversationId,
        channelAccountId,
      ),
      externalParticipantId,
      externalThreadId: contact.jid,
    },
  };
}

export async function ensureLinkedDeviceBridge(
  trx: Transaction<TenantDatabase>,
  legacyContactId: string,
): Promise<LinkedDeviceBridgeResult> {
  const contact = await trx
    .selectFrom("contacts")
    .select([
      "id",
      "whatsapp_connection_id",
      "jid",
      "phone_number",
      "push_name",
      "username",
      "custom_name",
      "profile_picture_url",
      "is_group",
      "is_blocked",
      "is_online",
      "last_seen",
      "remote_history_status",
      "remote_history_updated_at",
      "created_at",
      "updated_at",
    ])
    .where("id", "=", legacyContactId)
    .executeTakeFirst();
  if (!contact) {
    return { status: "unresolved", errorCode: "legacy_contact_missing" };
  }
  if (!contact.whatsapp_connection_id) {
    return { status: "unresolved", errorCode: "legacy_connection_missing" };
  }
  if (!contact.jid) {
    return { status: "unresolved", errorCode: "legacy_endpoint_missing" };
  }

  const connection = await trx
    .selectFrom("whatsapp_connections")
    .select([
      "id",
      "name",
      "phone_number",
      "jid",
      "status",
      "connected_by",
      "connected_at",
      "last_sync_at",
      "created_at",
      "updated_at",
      "archived_at",
    ])
    .where("id", "=", contact.whatsapp_connection_id)
    .executeTakeFirst();
  if (!connection) {
    return { status: "unresolved", errorCode: "legacy_connection_missing" };
  }

  const channelAccountId = connection.id;
  const conversationId = contact.id;
  const contactEndpointId = deterministicChannelUuid(
    "linked-device-endpoint",
    connection.id,
    contact.jid,
  );
  const accountParticipantId = deterministicChannelUuid(
    "linked-device-account-participant",
    conversationId,
    connection.id,
  );
  const externalParticipantId = deterministicChannelUuid(
    "linked-device-external-participant",
    conversationId,
    contactEndpointId,
  );

  await upsertLinkedDeviceAccount(trx, connection);

  await trx
    .updateTable("contacts")
    .set({
      display_name:
        contact.custom_name ??
        contact.push_name ??
        contact.username ??
        contact.phone_number,
      avatar_url: contact.profile_picture_url,
      record_kind: contact.is_group ? "legacy_group_projection" : "customer",
    })
    .where("id", "=", contact.id)
    .execute();

  await trx
    .insertInto("contact_endpoints")
    .values({
      id: contactEndpointId,
      contact_id: contact.is_group ? null : contact.id,
      channel: "whatsapp",
      provider: "whatsapp_linked_device",
      channel_account_id: channelAccountId,
      endpoint_kind: contact.is_group ? "group" : "person",
      external_id: contact.jid,
      identity_scope: linkedDeviceIdentityScope(connection.id),
      normalized_address: contact.phone_number,
      address_display: contact.phone_number ?? contact.jid,
      display_name:
        contact.custom_name ?? contact.push_name ?? contact.username ?? null,
      verification_state: "provider_verified",
      provider_metadata: {},
      first_seen_at: contact.created_at,
      last_seen_at: contact.updated_at,
      created_at: contact.created_at,
      updated_at: contact.updated_at,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({
        contact_id: contact.is_group ? null : contact.id,
        normalized_address: contact.phone_number,
        address_display: contact.phone_number ?? contact.jid,
        display_name:
          contact.custom_name ?? contact.push_name ?? contact.username ?? null,
        last_seen_at: contact.updated_at,
        updated_at: contact.updated_at,
      }),
    )
    .execute();

  await trx
    .insertInto("endpoint_account_states")
    .values({
      channel_account_id: channelAccountId,
      contact_endpoint_id: contactEndpointId,
      provider_block_state: contact.is_blocked ? "blocked" : "allowed",
      provider_status: null,
      updated_at: contact.updated_at,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["channel_account_id", "contact_endpoint_id"])
        .doUpdateSet({
          provider_block_state: contact.is_blocked ? "blocked" : "allowed",
          updated_at: contact.updated_at,
        }),
    )
    .execute();

  await trx
    .insertInto("endpoint_presence")
    .values({
      channel_account_id: channelAccountId,
      contact_endpoint_id: contactEndpointId,
      availability: contact.is_online ? "online" : "offline",
      last_seen_at: contact.last_seen,
      observed_at: contact.updated_at,
      expires_at: null,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["channel_account_id", "contact_endpoint_id"])
        .doUpdateSet({
          availability: contact.is_online ? "online" : "offline",
          last_seen_at: contact.last_seen,
          observed_at: contact.updated_at,
        }),
    )
    .execute();

  await trx
    .insertInto("conversations")
    .values({
      id: conversationId,
      channel_account_id: channelAccountId,
      external_thread_id: contact.jid,
      client_thread_key: `legacy-contact:${contact.id}`,
      kind: contact.is_group ? "group" : "direct",
      subject: contact.is_group
        ? (contact.custom_name ?? contact.push_name)
        : null,
      provider_status: null,
      provider_metadata: {},
      legacy_contact_id: contact.id,
      created_at: contact.created_at,
      updated_at: contact.updated_at,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({
        external_thread_id: contact.jid,
        kind: contact.is_group ? "group" : "direct",
        subject: contact.is_group
          ? (contact.custom_name ?? contact.push_name)
          : null,
        updated_at: contact.updated_at,
      }),
    )
    .execute();

  await trx
    .insertInto("conversation_sync_states")
    .values({
      conversation_id: conversationId,
      provider: "whatsapp_linked_device",
      status: contact.remote_history_status,
      cursor_or_anchor: null,
      request_generation: "0",
      last_requested_at:
        contact.remote_history_status === "requesting"
          ? contact.remote_history_updated_at
          : null,
      last_completed_at:
        contact.remote_history_status === "exhausted"
          ? contact.remote_history_updated_at
          : null,
      error_code:
        contact.remote_history_status === "failed"
          ? "legacy_history_failed"
          : null,
      updated_at: contact.remote_history_updated_at ?? contact.updated_at,
    })
    .onConflict((conflict) =>
      conflict.columns(["conversation_id", "provider"]).doUpdateSet({
        status: contact.remote_history_status,
        last_requested_at:
          contact.remote_history_status === "requesting"
            ? contact.remote_history_updated_at
            : null,
        last_completed_at:
          contact.remote_history_status === "exhausted"
            ? contact.remote_history_updated_at
            : null,
        error_code:
          contact.remote_history_status === "failed"
            ? "legacy_history_failed"
            : null,
        updated_at: contact.remote_history_updated_at ?? contact.updated_at,
      }),
    )
    .execute();

  await trx
    .insertInto("conversation_participants")
    .values([
      {
        id: accountParticipantId,
        conversation_id: conversationId,
        participant_kind: "account",
        role: "account",
        is_self: true,
        provider_metadata: {},
        created_at: contact.created_at,
        updated_at: contact.updated_at,
      },
      {
        id: externalParticipantId,
        conversation_id: conversationId,
        contact_endpoint_id: contactEndpointId,
        participant_kind: "external",
        role: contact.is_group ? "member" : "guest",
        is_self: false,
        provider_metadata: {},
        created_at: contact.created_at,
        updated_at: contact.updated_at,
      },
    ])
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ updated_at: contact.updated_at }),
    )
    .execute();

  return {
    status: "ready",
    bridge: {
      channelAccountId,
      contactEndpointId,
      conversationId,
      accountParticipantId,
      externalParticipantId,
      externalThreadId: contact.jid,
    },
  };
}

export async function shadowLinkedDeviceMessage(
  trx: Transaction<TenantDatabase>,
  messageId: string,
): Promise<LinkedDeviceBridgeResult> {
  const message = await trx
    .selectFrom("messages")
    .selectAll()
    .where("id", "=", messageId)
    .executeTakeFirst();
  if (!message?.contact_id) {
    return { status: "unresolved", errorCode: "legacy_contact_missing" };
  }
  const result = await resolveLinkedDeviceBridge(trx, message.contact_id);
  if (result.status !== "ready") return result;

  const { bridge } = result;
  const confirmedProviderId =
    message.message_id && !message.message_id.startsWith("pending_")
      ? message.message_id
      : null;
  let replyToMessageId: string | null = null;
  if (message.quoted_message_id) {
    const reply = await trx
      .selectFrom("messages")
      .select("id")
      .where("whatsapp_connection_id", "=", bridge.channelAccountId)
      .where("message_id", "=", message.quoted_message_id)
      .executeTakeFirst();
    replyToMessageId = reply?.id ?? null;
  }

  await trx
    .updateTable("messages")
    .set({
      channel_account_id: bridge.channelAccountId,
      conversation_id: bridge.conversationId,
      external_message_id: confirmedProviderId,
      external_identity_scope: confirmedProviderId
        ? linkedDeviceMessageScope(bridge.externalThreadId)
        : null,
      client_idempotency_key: confirmedProviderId ? null : message.message_id,
      direction: message.from_me ? "outbound" : "inbound",
      sender_participant_id: message.from_me
        ? bridge.accountParticipantId
        : bridge.externalParticipantId,
      reply_to_message_id: replyToMessageId,
      provider_occurred_at: message.timestamp,
      normalized_type: message.message_type,
      // NULL, not "", when a media message carries no caption: absence is the
      // neutral model's representation and keeps the shadow comparison honest.
      text_content: message.content || null,
      provider_metadata: {},
    })
    .where("id", "=", message.id)
    .execute();

  if (
    message.media_url ||
    message.media_direct_path ||
    message.media_mime_type ||
    message.media_key
  ) {
    const attachmentId = deterministicChannelUuid(
      "linked-device-attachment",
      message.id,
      "0",
    );
    // What the mirror row would have been before deferred media got its own
    // state. Still used for a row that carries a provider attachment id, so a
    // fetch-queue row keeps exactly its previous behaviour.
    const queueStatus =
      message.media_download_status === "failed"
        ? "failed"
        : message.media_url
          ? "available"
          : "pending";
    const mirrored = linkedDeviceAttachmentState(message);
    await trx
      .insertInto("message_attachments")
      .values({
        id: attachmentId,
        message_id: message.id,
        ordinal: 0,
        kind: message.message_type,
        file_name: null,
        content_type: message.media_mime_type,
        byte_size:
          message.media_size === null ? null : String(message.media_size),
        storage_uri: message.media_url,
        status: mirrored.status,
        error_code: mirrored.errorCode,
        provider_metadata: {},
      })
      .onConflict((conflict) =>
        conflict.columns(["message_id", "ordinal"]).doUpdateSet({
          // A re-upsert (history re-import, reconciler sweep) never takes an
          // `available` row back: once a download stored the object, a later
          // copy of the legacy row without a URL must not hide it again -
          // nor blank the size and type the download recorded with it.
          content_type: sql<string | null>`CASE
            WHEN message_attachments.provider_attachment_id IS NULL
              AND message_attachments.status = 'available'
              AND ${mirrored.status}::text <> 'available'
              THEN COALESCE(${message.media_mime_type}::text, message_attachments.content_type)
            ELSE ${message.media_mime_type}::text
          END`,
          byte_size: sql<string | null>`CASE
            WHEN message_attachments.provider_attachment_id IS NULL
              AND message_attachments.status = 'available'
              AND ${mirrored.status}::text <> 'available'
              THEN COALESCE(${
                message.media_size === null ? null : String(message.media_size)
              }::bigint, message_attachments.byte_size)
            ELSE ${
              message.media_size === null ? null : String(message.media_size)
            }::bigint
          END`,
          storage_uri: sql<string | null>`CASE
            WHEN message_attachments.provider_attachment_id IS NOT NULL
              THEN ${message.media_url}::text
            WHEN message_attachments.status = 'available'
              AND ${mirrored.status}::text <> 'available'
              THEN message_attachments.storage_uri
            ELSE ${message.media_url}::text
          END`,
          status: sql<"pending" | "available" | "failed" | "deleted">`CASE
            WHEN message_attachments.provider_attachment_id IS NOT NULL
              THEN ${queueStatus}::text
            WHEN message_attachments.status = 'available'
              AND ${mirrored.status}::text <> 'available'
              THEN message_attachments.status
            ELSE ${mirrored.status}::text
          END`,
          error_code: sql<string | null>`CASE
            WHEN message_attachments.provider_attachment_id IS NOT NULL
              THEN ${message.media_download_error}::text
            WHEN message_attachments.status = 'available'
              AND ${mirrored.status}::text <> 'available'
              THEN message_attachments.error_code
            ELSE ${mirrored.errorCode}::text
          END`,
          updated_at: new Date(),
        }),
      )
      .execute();

    if (
      message.media_direct_path ||
      message.media_key ||
      message.media_file_sha256 ||
      message.media_file_enc_sha256
    ) {
      await trx
        .insertInto("whatsapp_attachment_fetch_state")
        .values({
          attachment_id: attachmentId,
          direct_path: message.media_direct_path,
          media_key: message.media_key,
          file_sha256: message.media_file_sha256,
          file_enc_sha256: message.media_file_enc_sha256,
        })
        .onConflict((conflict) =>
          conflict.column("attachment_id").doUpdateSet({
            direct_path: message.media_direct_path,
            media_key: message.media_key,
            file_sha256: message.media_file_sha256,
            file_enc_sha256: message.media_file_enc_sha256,
            updated_at: new Date(),
          }),
        )
        .execute();
    }
  }

  return result;
}

/**
 * Error code of a linked-device attachment whose media WhatsApp only offered
 * as a deferred reference (history sync) and that was never downloaded.
 *
 * Nothing queues such a row: the attachment fetcher claims only rows with a
 * provider attachment id, and WhatsApp media is fetched on demand through
 * `POST /media/download/:id`. Recording it as `pending` therefore showed a
 * backlog that nothing would ever process. A successful on-demand download
 * still upgrades the row to `available` (see `mirrorLinkedDeviceDownloadResult`).
 */
export const HISTORY_MEDIA_NOT_FETCHED = "history_media_not_fetched";

/** Error code recorded on the mirror when an on-demand download fails. */
export const LINKED_DEVICE_DOWNLOAD_FAILED = "media_download_failed";

/**
 * Mirror state of the single attachment of a legacy linked-device message.
 * Never `pending`: a linked-device attachment has no provider id, so no queue
 * would ever pick a pending row up.
 */
export function linkedDeviceAttachmentState(message: {
  media_url: string | null;
  media_download_status: string | null;
  media_download_error: string | null;
}): {
  status: "available" | "failed";
  errorCode: string | null;
} {
  if (message.media_download_status === "failed") {
    // A stable code rather than the worker's free-text error, which stays on
    // the legacy row.
    return { status: "failed", errorCode: LINKED_DEVICE_DOWNLOAD_FAILED };
  }
  if (message.media_url) return { status: "available", errorCode: null };
  return { status: "failed", errorCode: HISTORY_MEDIA_NOT_FETCHED };
}

/**
 * Carry the result of an on-demand WhatsApp media download over to the
 * channel-neutral attachment row, which the legacy download handler used to
 * leave untouched. Runs inside the caller's transaction, after the legacy row
 * was settled; only an existing mirror row is updated (a message that has none
 * yet is mirrored later from the settled legacy row, which already carries the
 * result).
 *
 * A failure never takes an `available` row back. A row with a provider
 * attachment id belongs to the fetch queue and is left alone.
 *
 * Best-effort like every shadow write: it runs under a savepoint, and on error
 * it rolls back only its own statement and returns `false`, so the legacy
 * settlement still commits.
 */
export async function mirrorLinkedDeviceDownloadResult(
  trx: Transaction<TenantDatabase>,
  messageId: string,
  result:
    | { success: true; storageUri: string; byteSize?: number | null }
    | { success: false },
): Promise<boolean> {
  const savepointName = sql.id(
    `linked_device_download_mirror_${nextSavepointSuffix()}`,
  );
  await sql`SAVEPOINT ${savepointName}`.execute(trx);
  try {
    if (result.success) {
      await trx
        .updateTable("message_attachments")
        .set({
          status: "available",
          storage_uri: result.storageUri,
          error_code: null,
          ...(result.byteSize ? { byte_size: String(result.byteSize) } : {}),
          updated_at: new Date(),
        })
        .where("message_id", "=", messageId)
        .where("ordinal", "=", 0)
        .where("provider_attachment_id", "is", null)
        .execute();
    } else {
      await trx
        .updateTable("message_attachments")
        .set({
          status: "failed",
          error_code: LINKED_DEVICE_DOWNLOAD_FAILED,
          updated_at: new Date(),
        })
        .where("message_id", "=", messageId)
        .where("ordinal", "=", 0)
        .where("provider_attachment_id", "is", null)
        .where("status", "!=", "available")
        .execute();
    }
    await sql`RELEASE SAVEPOINT ${savepointName}`.execute(trx);
    return true;
  } catch {
    try {
      await sql`ROLLBACK TO SAVEPOINT ${savepointName}`.execute(trx);
      await sql`RELEASE SAVEPOINT ${savepointName}`.execute(trx);
    } catch {
      // The transaction itself is unusable; report the failure and let the
      // caller's commit surface it rather than throwing from a best-effort
      // mirror.
    }
    return false;
  }
}

/** Journal error code of an on-demand download the mirror could not record. */
export const DOWNLOAD_MIRROR_FAILED = "download_mirror_failed";

/**
 * Record a mirror that could not carry a download result over, so the
 * reconciler re-mirrors the message from its settled legacy row (which holds
 * the result). Same readiness gate and journal as every other linked-device
 * shadow write; best-effort under its own savepoint, so even a journal failure
 * leaves the legacy settlement committable. Returns whether it was journalled.
 */
export async function journalLinkedDeviceDownloadMirrorFailure(
  trx: Transaction<TenantDatabase>,
  companyId: string,
  messageId: string,
): Promise<boolean> {
  if (!(await isChannelSpineTenantReady(trx, companyId))) return false;
  const savepointName = sql.id(
    `linked_device_download_journal_${nextSavepointSuffix()}`,
  );
  try {
    await sql`SAVEPOINT ${savepointName}`.execute(trx);
  } catch {
    return false;
  }
  try {
    await journalLinkedDeviceShadowFailure(
      trx,
      "message",
      "messages",
      messageId,
      DOWNLOAD_MIRROR_FAILED,
    );
    await sql`RELEASE SAVEPOINT ${savepointName}`.execute(trx);
    return true;
  } catch {
    try {
      await sql`ROLLBACK TO SAVEPOINT ${savepointName}`.execute(trx);
      await sql`RELEASE SAVEPOINT ${savepointName}`.execute(trx);
    } catch {
      // Transaction unusable; nothing more to do here.
    }
    return false;
  }
}

export async function shadowLinkedDeviceWorkflow(
  trx: Transaction<TenantDatabase>,
  companyId: string,
  legacyContactId: string,
): Promise<LinkedDeviceBridgeResult> {
  const result = await ensureLinkedDeviceBridge(trx, legacyContactId);
  if (result.status !== "ready") return result;
  const conversationId = result.bridge.conversationId;
  for (const tableName of [
    "conversation_states",
    "contact_assignments",
    "contact_notes_private",
    "contact_notes_shared",
    "scheduled_messages",
  ] as const) {
    await trx
      .updateTable(tableName)
      .set({ conversation_id: conversationId })
      .where("contact_id", "=", legacyContactId)
      .where("conversation_id", "is", null)
      .execute();
  }
  await trx
    .updateTable("conversation_cases")
    .set({ conversation_id: conversationId, company_id: companyId })
    .where("contact_id", "=", legacyContactId)
    .execute();
  await trx
    .insertInto("conversation_tags")
    .columns(["conversation_id", "tag_id"])
    .expression((expression) =>
      expression
        .selectFrom("contact_tags")
        .select([
          expression.val(conversationId).as("conversation_id"),
          "tag_id",
        ])
        .where("contact_id", "=", legacyContactId),
    )
    .onConflict((conflict) => conflict.doNothing())
    .execute();
  return result;
}

/**
 * Shadow writes are best-effort: a failure must never abort the legacy
 * mutation that is still authoritative. Kysely's `Transaction.transaction()`
 * throws outright rather than nesting, so the isolation comes from a real
 * PostgreSQL savepoint - roll back to it and the caller's transaction is
 * still usable for the journal write and the legacy commit.
 */
let shadowSavepointCounter = 0;

function nextSavepointSuffix(): number {
  shadowSavepointCounter = (shadowSavepointCounter + 1) % 1_000_000;
  return shadowSavepointCounter;
}

export async function shadowLinkedDeviceLegacyMutation(
  trx: Transaction<TenantDatabase>,
  companyId: string,
  legacyContactId: string,
  messageId?: string,
): Promise<boolean> {
  if (!(await isChannelSpineTenantReady(trx, companyId))) return false;
  let errorCode: string | null = null;
  // Unique per call so a caller that shadows twice in one transaction cannot
  // release an outer savepoint of the same name.
  const savepointName = sql.id(`channel_spine_shadow_${nextSavepointSuffix()}`);
  await sql`SAVEPOINT ${savepointName}`.execute(trx);
  try {
    if (messageId) {
      const message = await shadowLinkedDeviceMessage(trx, messageId);
      if (message.status === "unresolved") errorCode = message.errorCode;
    }
    const workflow = await shadowLinkedDeviceWorkflow(
      trx,
      companyId,
      legacyContactId,
    );
    if (workflow.status === "unresolved") errorCode = workflow.errorCode;
    await sql`RELEASE SAVEPOINT ${savepointName}`.execute(trx);
  } catch {
    errorCode = "shadow_write_failed";
    try {
      // Discards only the shadow writes; the legacy statements that ran
      // before this call keep their effects and the transaction stays open,
      // which is what lets the journal row below still be written.
      await sql`ROLLBACK TO SAVEPOINT ${savepointName}`.execute(trx);
      await sql`RELEASE SAVEPOINT ${savepointName}`.execute(trx);
    } catch {
      // The transaction is unusable, so the journal write would fail too.
      // Report the shadow failure rather than failing the legacy mutation.
      return false;
    }
  }
  if (!errorCode) return true;
  await journalLinkedDeviceShadowFailure(
    trx,
    messageId ? "message" : "workflow",
    messageId ? "messages" : "contacts",
    messageId ?? legacyContactId,
    errorCode,
  );
  return false;
}

export async function journalLinkedDeviceShadowFailure(
  trx: Transaction<TenantDatabase>,
  kind: "graph" | "message" | "workflow",
  legacyTable: string,
  legacyId: string,
  errorCode: string,
): Promise<void> {
  await trx
    .insertInto("channel_spine_reconciliation_journal")
    .values({
      kind,
      legacy_table: legacyTable,
      legacy_id: legacyId,
      error_code: errorCode,
      detail: {},
      status: "pending",
      next_attempt_at: new Date(),
    })
    .onConflict((conflict) =>
      conflict.columns(["kind", "legacy_table", "legacy_id"]).doUpdateSet({
        error_code: errorCode,
        status: "pending",
        next_attempt_at: new Date(),
        updated_at: new Date(),
      }),
    )
    .execute();
}

async function upsertLinkedDeviceAccount(
  trx: Transaction<TenantDatabase>,
  connection: LegacyConnectionProjection,
): Promise<void> {
  await trx
    .insertInto("channel_accounts")
    .values({
      id: connection.id,
      channel: "whatsapp",
      provider: "whatsapp_linked_device",
      display_name: connection.name,
      external_account_id: connection.jid ?? connection.phone_number,
      external_scope_id: connection.id,
      status: mapLegacyConnectionStatus(connection.status),
      provider_status: connection.status,
      provider_metadata: {},
      legacy_whatsapp_connection_id: connection.id,
      connected_by: connection.connected_by,
      connected_at: connection.connected_at,
      last_sync_at: connection.last_sync_at,
      created_at: connection.created_at,
      updated_at: connection.updated_at,
      archived_at: connection.archived_at,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({
        display_name: connection.name,
        external_account_id: connection.jid ?? connection.phone_number,
        status: mapLegacyConnectionStatus(connection.status),
        provider_status: connection.status,
        connected_by: connection.connected_by,
        connected_at: connection.connected_at,
        last_sync_at: connection.last_sync_at,
        updated_at: connection.updated_at,
        archived_at: connection.archived_at,
      }),
    )
    .execute();
}

export function deterministicChannelUuid(
  purpose: string,
  ...parts: string[]
): string {
  const bytes = createHash("sha256")
    .update(["wateaminbox-channel-spine-v1", purpose, ...parts].join("\u001f"))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function linkedDeviceIdentityScope(connectionId: string): string {
  return `linked-device-account:${connectionId}`;
}

function linkedDeviceMessageScope(externalThreadId: string): string {
  return `linked-device-thread:${externalThreadId}`;
}

function mapLegacyConnectionStatus(
  status:
    | "connected"
    | "connecting"
    | "disconnected"
    | "banned"
    | "pending"
    | "error",
): "connecting" | "connected" | "disconnected" | "disabled" | "error" {
  if (status === "pending") return "connecting";
  if (status === "banned") return "disabled";
  return status;
}
