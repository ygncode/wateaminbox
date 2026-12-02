import { LINE_MEDIA_EXPIRED } from "@wateaminbox/adapter-line-personal";
import { downloadTelegramFile } from "@wateaminbox/adapter-telegram";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import { createLogger, formatError } from "../lib/logger.js";
import { broadcastToUsers } from "../lib/realtime.js";
import { deleteMedia, uploadMedia } from "../lib/storage.js";
import { readChannelCredential } from "./channel-credential.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import { getLineSession, liveLineAccountIds } from "./line-session.service.js";
import {
  resolveContactViewerIds,
  resolveConversationViewerIds,
} from "./message-broadcast.service.js";
import { getTenantConnection } from "./tenant.service.js";

const logger = createLogger("ChannelAttachmentFetch");
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 6;
/** How long a fetch waits for a session this replica has just lost. */
const HOST_UNAVAILABLE_RETRY_MS = 30_000;

const TELEGRAM_BOT = "telegram_bot";
const LINE_PERSONAL = "line_personal";
/** Providers whose attachments this service knows how to download. */
const FETCHABLE_PROVIDERS = [TELEGRAM_BOT, LINE_PERSONAL] as const;
type FetchableProvider = (typeof FETCHABLE_PROVIDERS)[number];

/**
 * Answers from LINE that a later attempt will not change: the media is gone,
 * over the size limit, or the message it belonged to no longer exists.
 */
const LINE_FINAL_ERRORS = new Set([
  LINE_MEDIA_EXPIRED,
  "line_media_too_large",
  "line_history_message_not_found",
]);

/** Every code under which a fetch was given up for good. */
const FINAL_ERRORS = new Set([
  ...LINE_FINAL_ERRORS,
  "attachment_too_large_or_invalid",
]);

/**
 * The session that has to make the request is not held by this process right
 * now. Nothing was asked of the provider, so it does not count as an attempt.
 */
class FetchHostUnavailableError extends Error {}

/** A provider's definite answer that this attachment cannot be had. */
class FetchRefusedError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface DownloadedAttachment {
  data: Uint8Array;
  contentType: string;
  fileName?: string;
}
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let stopping = false;

interface AttachmentClaim {
  companyId: string;
  attachmentId: string;
  messageId: string;
  channelAccountId: string;
  provider: FetchableProvider;
  /** The provider's own id of the message and of the thread it is in. */
  externalMessageId: string | null;
  externalThreadId: string | null;
  messageMetadata: Record<string, unknown> | null;
  providerAttachmentId: string;
  fileName: string | null;
  contentType: string | null;
  attempts: number;
  leaseToken: string;
}

export async function dispatchNextChannelAttachmentFetch(): Promise<number> {
  const companies = await db
    .selectFrom("companies")
    .select("id")
    .where("status", "=", "active")
    .orderBy("id")
    .execute();
  for (const company of companies) {
    const authority = await getChannelSpineWorkspaceAuthority(company.id);
    if (authority.writeAuthority !== "neutral") continue;
    const providers = FETCHABLE_PROVIDERS.filter((provider) =>
      isChannelProviderEnabled(authority, provider),
    );
    if (providers.length === 0) continue;
    // A LINE download is made by a signed-in session, and a session lives in
    // one process. Claiming for an account held elsewhere would only spend
    // the attachment's attempts on a request that was never made.
    const lineAccountIds = providers.includes(LINE_PERSONAL)
      ? liveLineAccountIds(company.id)
      : [];
    const tenantDb = await getTenantConnection(company.id);
    const claim = await tenantDb.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("message_attachments as attachment")
        .innerJoin("messages as message", "message.id", "attachment.message_id")
        .innerJoin(
          "channel_accounts as account",
          "account.id",
          "message.channel_account_id",
        )
        .leftJoin(
          "conversations as conversation",
          "conversation.id",
          "message.conversation_id",
        )
        .select([
          "account.provider",
          "message.external_message_id",
          "message.provider_metadata as message_metadata",
          "conversation.external_thread_id",
          "attachment.id",
          "attachment.message_id",
          "attachment.provider_attachment_id",
          "attachment.file_name",
          "attachment.content_type",
          "attachment.fetch_attempts",
          "account.id as channel_account_id",
        ])
        .where("attachment.status", "=", "pending")
        .where("attachment.provider_attachment_id", "is not", null)
        .where("attachment.next_fetch_at", "<=", new Date())
        .where((eb) =>
          eb.or([
            eb("attachment.fetch_lease_token", "is", null),
            eb("attachment.fetch_lease_expires_at", "<", new Date()),
          ]),
        )
        .where((eb) =>
          eb.or([
            ...(providers.includes(TELEGRAM_BOT)
              ? [eb("account.provider", "=", TELEGRAM_BOT)]
              : []),
            ...(lineAccountIds.length > 0
              ? [
                  eb.and([
                    eb("account.provider", "=", LINE_PERSONAL),
                    eb("account.id", "in", lineAccountIds),
                  ]),
                ]
              : []),
            // Never empty, so an `or` of nothing cannot read as "everything".
            eb.lit(false),
          ]),
        )
        .where("account.archived_at", "is", null)
        .orderBy("attachment.next_fetch_at")
        .orderBy("attachment.created_at")
        .forUpdate("attachment")
        .skipLocked()
        .executeTakeFirst();
      if (!row?.provider_attachment_id) return null;
      const leaseToken = crypto.randomUUID();
      await trx
        .updateTable("message_attachments")
        .set({
          fetch_attempts: sql`fetch_attempts + 1`,
          fetch_lease_token: leaseToken,
          fetch_lease_expires_at: new Date(Date.now() + LEASE_MS),
          updated_at: new Date(),
        })
        .where("id", "=", row.id)
        .execute();
      return {
        companyId: company.id,
        attachmentId: row.id,
        messageId: row.message_id,
        channelAccountId: row.channel_account_id,
        provider: row.provider as FetchableProvider,
        externalMessageId: row.external_message_id,
        externalThreadId: row.external_thread_id,
        messageMetadata: row.message_metadata,
        providerAttachmentId: row.provider_attachment_id,
        fileName: row.file_name,
        contentType: row.content_type,
        attempts: row.fetch_attempts + 1,
        leaseToken,
      } satisfies AttachmentClaim;
    });
    if (!claim) continue;
    await fetchClaim(claim);
    return 1;
  }
  return 0;
}

async function downloadTelegramAttachment(
  claim: AttachmentClaim,
): Promise<DownloadedAttachment> {
  const tenantDb = await getTenantConnection(claim.companyId);
  const token = await readChannelCredential(
    tenantDb,
    claim.companyId,
    claim.channelAccountId,
    "telegram_bot_token",
  );
  if (!token) throw new Error("telegram_credential_unavailable");
  try {
    return await downloadTelegramFile(token, claim.providerAttachmentId);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes("exceeds the download limit") ||
        error.message.includes("invalid file"))
    ) {
      throw new FetchRefusedError("attachment_too_large_or_invalid");
    }
    throw error;
  }
}

/** What the import recorded about a LINE message, as far as a fetch needs. */
export function lineFetchReference(metadata: Record<string, unknown> | null): {
  deliveredTime: number;
  sealed?: boolean;
} {
  const line =
    metadata && typeof metadata.line === "object" && metadata.line !== null
      ? (metadata.line as Record<string, unknown>)
      : {};
  const deliveredTime = Number(line.deliveredTime);
  return {
    deliveredTime:
      Number.isSafeInteger(deliveredTime) && deliveredTime > 0
        ? deliveredTime
        : 0,
    ...(typeof line.sealed === "boolean" ? { sealed: line.sealed } : {}),
  };
}

async function downloadLineAttachment(
  claim: AttachmentClaim,
): Promise<DownloadedAttachment> {
  const session = getLineSession(claim.companyId, claim.channelAccountId);
  if (!session?.isListening) throw new FetchHostUnavailableError();
  if (!claim.externalThreadId) {
    throw new FetchRefusedError("line_history_message_not_found");
  }
  try {
    const image = await session.fetchHistoryImage(claim.externalThreadId, {
      id: claim.externalMessageId ?? claim.providerAttachmentId,
      ...lineFetchReference(claim.messageMetadata),
    });
    return {
      data: image.data,
      contentType: image.mimeType,
      ...(image.fileName ? { fileName: image.fileName } : {}),
    };
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "line_session_not_ready") {
      throw new FetchHostUnavailableError();
    }
    if (LINE_FINAL_ERRORS.has(code)) throw new FetchRefusedError(code);
    throw error;
  }
}

/** Who may be told about a message of this conversation, and under which ids. */
async function announceMedia(
  claim: AttachmentClaim,
  event: "media:downloaded" | "media:download_failed",
  detail: { mediaSize?: number; error?: string },
): Promise<void> {
  try {
    const tenantDb = await getTenantConnection(claim.companyId);
    const row = await tenantDb
      .selectFrom("messages as message")
      .innerJoin(
        "conversations as conversation",
        "conversation.id",
        "message.conversation_id",
      )
      .select(["conversation.id", "conversation.legacy_contact_id"])
      .where("message.id", "=", claim.messageId)
      .executeTakeFirst();
    if (!row) return;
    const viewerIds = [
      ...new Set([
        ...(row.legacy_contact_id
          ? await resolveContactViewerIds(
              claim.companyId,
              row.legacy_contact_id,
              tenantDb,
            )
          : []),
        ...(await resolveConversationViewerIds(
          claim.companyId,
          row.id,
          tenantDb,
        )),
      ]),
    ];
    // A bridged thread is open under its inbox row or under its own id,
    // depending on how it was reached, so it is named both ways.
    const threadIds = row.legacy_contact_id
      ? [row.id, row.legacy_contact_id]
      : [row.id];
    for (const conversationId of threadIds) {
      await broadcastToUsers(claim.companyId, viewerIds, event, {
        messageId: claim.messageId,
        conversationId,
        ...(event === "media:downloaded" ? { mediaAvailable: true } : {}),
        ...detail,
      });
    }
  } catch (error) {
    // The stored state is already right; an open screen catches up on its
    // next read.
    logger.warn(
      { err: formatError(error), companyId: claim.companyId },
      "Channel attachment announcement failed",
    );
  }
}

async function fetchClaim(claim: AttachmentClaim): Promise<void> {
  const tenantDb = await getTenantConnection(claim.companyId);
  // Media fetched because someone opened an old conversation is not a new
  // message. Announcing it as one would raise an alert for a photo that may
  // be years old, so those rows report on the media channel instead.
  const onDemand = claim.provider === LINE_PERSONAL;
  try {
    const downloaded =
      claim.provider === LINE_PERSONAL
        ? await downloadLineAttachment(claim)
        : await downloadTelegramAttachment(claim);
    const contentType = storedContentType(
      downloaded.contentType,
      claim.contentType,
    );
    const uploaded = await uploadMedia(
      downloaded.data,
      contentType,
      claim.companyId,
      claim.fileName ?? downloaded.fileName,
    );
    const stored = await tenantDb.transaction().execute(async (trx) => {
      const attachment = await trx
        .updateTable("message_attachments")
        .set({
          storage_uri: uploaded.reference,
          content_type: contentType,
          byte_size: downloaded.data.byteLength.toString(),
          status: "available",
          error_code: null,
          fetch_lease_token: null,
          fetch_lease_expires_at: null,
          updated_at: new Date(),
        })
        .where("id", "=", claim.attachmentId)
        .where("fetch_lease_token", "=", claim.leaseToken)
        .returning("message_id")
        .executeTakeFirst();
      if (!attachment) return false;
      await trx
        .updateTable("messages")
        .set({
          media_url: uploaded.reference,
          media_mime_type: contentType,
          media_size: downloaded.data.byteLength,
          media_download_status: "completed",
          media_download_error: null,
          media_downloaded_at: new Date(),
        })
        .where("id", "=", claim.messageId)
        .execute();
      if (onDemand) return true;
      const message = await trx
        .selectFrom("messages")
        .select(["channel_account_id", "conversation_id"])
        .where("id", "=", claim.messageId)
        .executeTakeFirst();
      if (message?.channel_account_id && message.conversation_id) {
        await sql`INSERT INTO public.channel_message_delivery_outbox
            (company_id, channel_account_id, conversation_id, message_id, kind, case_event)
          VALUES (${claim.companyId}::uuid, ${message.channel_account_id}::uuid,
            ${message.conversation_id}::uuid, ${claim.messageId}::uuid, 'realtime', NULL)
          ON CONFLICT DO NOTHING`.execute(trx);
      }
      return true;
    });
    if (!stored) {
      await deleteMedia(uploaded.key);
      return;
    }
    if (onDemand) {
      await announceMedia(claim, "media:downloaded", {
        mediaSize: downloaded.data.byteLength,
      });
    }
  } catch (error) {
    if (error instanceof FetchHostUnavailableError) {
      await tenantDb
        .updateTable("message_attachments")
        .set({
          fetch_attempts: sql`GREATEST(fetch_attempts - 1, 0)`,
          next_fetch_at: new Date(Date.now() + HOST_UNAVAILABLE_RETRY_MS),
          fetch_lease_token: null,
          fetch_lease_expires_at: null,
          updated_at: new Date(),
        })
        .where("id", "=", claim.attachmentId)
        .where("fetch_lease_token", "=", claim.leaseToken)
        .execute();
      return;
    }
    const refused = error instanceof FetchRefusedError ? error.code : null;
    const gaveUp = refused !== null || claim.attempts >= MAX_ATTEMPTS;
    const errorCode = refused ?? "attachment_fetch_failed";
    const released = await tenantDb
      .updateTable("message_attachments")
      .set({
        status: gaveUp ? "failed" : "pending",
        error_code: errorCode,
        next_fetch_at: new Date(
          Date.now() +
            Math.min(15 * 60_000, 5_000 * 2 ** Math.min(claim.attempts, 8)),
        ),
        fetch_lease_token: null,
        fetch_lease_expires_at: null,
        updated_at: new Date(),
      })
      .where("id", "=", claim.attachmentId)
      .where("fetch_lease_token", "=", claim.leaseToken)
      .executeTakeFirst();
    if (onDemand && gaveUp && released.numUpdatedRows > 0n) {
      // A refusal is final and the message simply has no image to show. Any
      // other failure may pass, so the row keeps a state that can be retried.
      await tenantDb
        .updateTable("messages")
        .set({
          media_download_status: refused ? null : "failed",
          media_download_error: errorCode,
        })
        .where("id", "=", claim.messageId)
        .where("media_url", "is", null)
        .execute();
      await announceMedia(claim, "media:download_failed", { error: errorCode });
    }
    logger.warn(
      {
        err: formatError(error),
        companyId: claim.companyId,
        attachmentId: claim.attachmentId,
      },
      "Channel attachment fetch failed",
    );
  }
}

export type ChannelAttachmentRequest =
  | { status: "completed"; reference: string }
  | { status: "downloading" }
  /** The channel is signed out; nothing can fetch until it is back. */
  | { status: "offline" }
  /** There is nothing to fetch, or the provider has already said no. */
  | { status: "unavailable" };

/**
 * Ask for the media of one message that was stored without it.
 *
 * Imported history arrives with its attachments named but not downloaded, and
 * unscheduled. This is the moment someone looks at one: it is given a fetch
 * time, and the poller of whichever replica holds the account's session picks
 * it up. The answer reaches the screen as `media:downloaded`.
 */
export async function requestChannelAttachmentFetch(
  companyId: string,
  messageId: string,
): Promise<ChannelAttachmentRequest> {
  const tenantDb = await getTenantConnection(companyId);
  return tenantDb.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom("message_attachments as attachment")
      .innerJoin("messages as message", "message.id", "attachment.message_id")
      .innerJoin(
        "channel_accounts as account",
        "account.id",
        "message.channel_account_id",
      )
      .select([
        "attachment.id",
        "attachment.status",
        "attachment.storage_uri",
        "attachment.error_code",
        "attachment.provider_attachment_id",
        "account.provider",
        "account.status as account_status",
        "account.archived_at",
      ])
      .where("message.id", "=", messageId)
      .where("message.whatsapp_connection_id", "is", null)
      .where("attachment.ordinal", "=", 0)
      .forUpdate("attachment")
      .executeTakeFirst();
    if (!row) return { status: "unavailable" };
    if (row.status === "available" && row.storage_uri) {
      return { status: "completed", reference: row.storage_uri };
    }
    if (
      !row.provider_attachment_id ||
      !FETCHABLE_PROVIDERS.some((provider) => provider === row.provider) ||
      (row.status !== "pending" && row.status !== "failed") ||
      (row.status === "failed" && FINAL_ERRORS.has(row.error_code ?? ""))
    ) {
      return { status: "unavailable" };
    }
    if (row.archived_at || row.account_status !== "connected") {
      return { status: "offline" };
    }
    await trx
      .updateTable("message_attachments")
      .set({
        status: "pending",
        // A fetch that gave up starts over; one already waiting its turn
        // keeps the time it was given.
        fetch_attempts: sql`CASE WHEN status = 'failed' THEN 0 ELSE fetch_attempts END`,
        next_fetch_at: sql`CASE
          WHEN status = 'failed' OR next_fetch_at = 'infinity' THEN now()
          ELSE next_fetch_at
        END`,
        updated_at: new Date(),
      })
      .where("id", "=", row.id)
      .execute();
    await trx
      .updateTable("messages")
      .set({
        media_download_status: "downloading",
        media_download_error: null,
        // Read as the time of the request, as on the WhatsApp path, so a
        // request nobody answered can be told from one still under way.
        media_downloaded_at: new Date(),
      })
      .where("id", "=", messageId)
      .where("media_url", "is", null)
      .execute();
    return { status: "downloading" };
  });
}

async function poll(): Promise<void> {
  if (running || stopping) return;
  running = true;
  let processed = 0;
  try {
    processed = await dispatchNextChannelAttachmentFetch();
  } catch (error) {
    logger.warn(
      { err: formatError(error) },
      "Channel attachment polling failed",
    );
  } finally {
    running = false;
    if (!stopping) timer = setTimeout(poll, processed ? 25 : 1_000);
  }
}

/** Persist only inert media types. Provider-declared HTML/SVG/script types are ignored. */
export function storedContentType(
  ...candidates: Array<string | null | undefined>
): string {
  for (const candidate of candidates) {
    const type = candidate?.split(";")[0]?.trim().toLowerCase();
    if (!type) continue;
    if (
      type === "image/svg+xml" ||
      type === "image/svg" ||
      type.startsWith("image/svg") ||
      type.endsWith("+xml") ||
      type.startsWith("text/") ||
      type.includes("javascript") ||
      type.includes("ecmascript")
    ) {
      continue;
    }
    if (
      type.startsWith("image/") ||
      type.startsWith("audio/") ||
      type.startsWith("video/") ||
      type === "application/pdf" ||
      type === "application/octet-stream"
    ) {
      return type;
    }
  }
  return "application/octet-stream";
}

export function initializeChannelAttachmentFetch(): void {
  stopping = false;
  if (!timer && !running) timer = setTimeout(poll, 0);
}

export async function shutdownChannelAttachmentFetch(): Promise<void> {
  stopping = true;
  if (timer) clearTimeout(timer);
  timer = null;
  while (running) await new Promise((resolve) => setTimeout(resolve, 25));
}
