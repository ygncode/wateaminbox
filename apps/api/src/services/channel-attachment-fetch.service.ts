import { downloadTelegramFile } from "@wateaminbox/adapter-telegram";
import type { ChannelProvider } from "@wateaminbox/shared";
import { sql } from "kysely";
import { GatewayRequestError } from "../channel-spine/providers/external-gateway/client.js";
import { channelGatewayFor } from "../channel-spine/providers/external-gateway/gateways.js";
import { createLogger, formatError } from "../lib/logger.js";
import { deleteMedia, uploadMedia } from "../lib/storage.js";
import { readChannelCredential } from "./channel-credential.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import {
  CHANNEL_POLLERS,
  registerChannelPoller,
  wakeChannelMessageDelivery,
} from "./channel-poller.js";
import { DispatchPoller, type TickResult } from "./dispatch-poller.js";
import {
  type ChannelPollingCompany,
  dueChannelPollingCompanies,
  providerArray,
  tenantTable,
} from "./channel-polling-companies.js";
import {
  downloadMetaAttachment,
  isPermanentMetaMediaError,
} from "./meta-media.service.js";
import { getTenantConnection } from "./tenant.service.js";

const logger = createLogger("ChannelAttachmentFetch");
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 6;
/**
 * Providers whose inbound attachments are fetched after the message arrives.
 * Each has a branch in `downloadAttachment`.
 */
const FETCHING_PROVIDERS: readonly ChannelProvider[] = [
  "telegram_bot",
  "external_gateway",
  "meta_cloud",
];

interface AttachmentClaim {
  companyId: string;
  attachmentId: string;
  messageId: string;
  channelAccountId: string;
  channel: string;
  provider: string;
  providerAttachmentId: string;
  fileName: string | null;
  contentType: string | null;
  attempts: number;
  leaseToken: string;
}

export async function dispatchNextChannelAttachmentFetch(): Promise<number> {
  return (await runChannelAttachmentFetchPass()).worked ? 1 : 0;
}

function fetchingProviders(authority: ChannelPollingCompany["authority"]) {
  return FETCHING_PROVIDERS.filter((provider) =>
    isChannelProviderEnabled(authority, provider),
  );
}

/**
 * When each workspace next has an attachment to fetch: the claim's own
 * conditions, with a held lease counted as becoming claimable when it expires.
 * Answered from the partial `ma_fetch_due_idx`.
 */
export const attachmentDue = (schema: string, company: ChannelPollingCompany) =>
  sql`SELECT min(GREATEST(attachment.next_fetch_at,
      CASE WHEN attachment.fetch_lease_token IS NULL THEN '-infinity'::timestamptz
        ELSE attachment.fetch_lease_expires_at END))
    FROM ${tenantTable(schema, "message_attachments")} AS attachment
    JOIN ${tenantTable(schema, "messages")} AS message ON message.id = attachment.message_id
    JOIN ${tenantTable(schema, "channel_accounts")} AS account
      ON account.id = message.channel_account_id
    WHERE attachment.status = 'pending'
      AND attachment.provider_attachment_id IS NOT NULL
      AND account.archived_at IS NULL
      AND account.provider = ANY(${providerArray(fetchingProviders(company.authority))})`;

async function runChannelAttachmentFetchPass(): Promise<TickResult> {
  // Workspaces without a fetching provider were skipped before any query;
  // the rest are probed together and only those with a fetch due are visited.
  const { due: companies, nextDueInMs } = await dueChannelPollingCompanies(
    (company) =>
      company.authority.writeAuthority === "neutral" &&
      fetchingProviders(company.authority).length > 0,
    attachmentDue,
    new Date(),
  );
  for (const company of companies) {
    // Isolated per workspace, as in the outbound poller: the
    // loop walks workspaces in id order, so one that throws (a missing or
    // half-built schema reported due by a failed probe) would otherwise starve
    // every workspace after it on every tick, with nothing logged against them.
    let claim: AttachmentClaim | null;
    try {
      // Read fresh: the candidate list is not an authorization gate.
      const authority = await getChannelSpineWorkspaceAuthority(company.id);
      if (authority.writeAuthority !== "neutral") continue;
      const providers = FETCHING_PROVIDERS.filter((provider) =>
        isChannelProviderEnabled(authority, provider),
      );
      if (providers.length === 0) continue;
      const tenantDb = await getTenantConnection(company.id);
      claim = await tenantDb.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom("message_attachments as attachment")
          .innerJoin(
            "messages as message",
            "message.id",
            "attachment.message_id",
          )
          .innerJoin(
            "channel_accounts as account",
            "account.id",
            "message.channel_account_id",
          )
          .select([
            "attachment.id",
            "attachment.message_id",
            "attachment.provider_attachment_id",
            "attachment.file_name",
            "attachment.content_type",
            "attachment.fetch_attempts",
            "account.id as channel_account_id",
            "account.channel as channel",
            "account.provider as provider",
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
          .where("account.provider", "in", providers)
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
          channel: row.channel,
          provider: row.provider,
          providerAttachmentId: row.provider_attachment_id,
          fileName: row.file_name,
          contentType: row.content_type,
          attempts: row.fetch_attempts + 1,
          leaseToken,
        } satisfies AttachmentClaim;
      });
    } catch (error) {
      logger.warn(
        { err: formatError(error), companyId: company.id },
        "Channel attachment fetch skipped a workspace",
      );
      continue;
    }
    if (!claim) continue;
    await fetchClaim(claim);
    return { worked: true };
  }
  return { worked: false, nextDueMs: nextDueInMs };
}

async function fetchClaim(claim: AttachmentClaim): Promise<void> {
  const tenantDb = await getTenantConnection(claim.companyId);
  try {
    const downloaded = await downloadAttachment(claim);
    const contentType = storedContentType(
      downloaded.contentType,
      claim.contentType,
    );
    const uploaded = await uploadMedia(
      downloaded.data,
      contentType,
      claim.companyId,
      claim.fileName ?? downloaded.fileName ?? undefined,
    );
    let queued = false;
    const stored = await tenantDb.transaction().execute(async (trx) => {
      queued = false;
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
          media_downloaded_at: new Date(),
        })
        .where("id", "=", claim.messageId)
        .execute();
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
        queued = true;
      }
      return true;
    });
    if (!stored) await deleteMedia(uploaded.key);
    // After commit, and only when a delivery row was queued.
    else if (queued) wakeChannelMessageDelivery("realtime");
  } catch (error) {
    const permanent =
      // A gateway answers 410 for a file that can never be fetched and 413
      // for one over the limit; neither improves with another attempt.
      (error instanceof GatewayRequestError &&
        (error.status === 410 || error.status === 413)) ||
      isPermanentMetaMediaError(error) ||
      (error instanceof Error &&
        (error.message.includes("exceeds the download limit") ||
          error.message.includes("invalid file")));
    await tenantDb
      .updateTable("message_attachments")
      .set({
        status:
          permanent || claim.attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        error_code: permanent
          ? "attachment_too_large_or_invalid"
          : "attachment_fetch_failed",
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
      .execute();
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

/** Fetch one attachment's bytes from the provider that holds them. */
async function downloadAttachment(claim: AttachmentClaim): Promise<{
  data: Uint8Array;
  contentType?: string;
  fileName?: string;
}> {
  if (claim.provider === "external_gateway") {
    const gateway = channelGatewayFor(claim.channel);
    if (!gateway) throw new Error("channel_gateway_not_configured");
    return gateway.client.fetchAttachment(
      claim.channelAccountId,
      claim.companyId,
      claim.providerAttachmentId,
    );
  }
  if (claim.provider === "meta_cloud") {
    return downloadMetaAttachment({
      companyId: claim.companyId,
      channelAccountId: claim.channelAccountId,
      channel: claim.channel,
      providerAttachmentId: claim.providerAttachmentId,
    });
  }
  const tenantDb = await getTenantConnection(claim.companyId);
  const token = await readChannelCredential(
    tenantDb,
    claim.companyId,
    claim.channelAccountId,
    "telegram_bot_token",
  );
  if (!token) throw new Error("telegram_credential_unavailable");
  return downloadTelegramFile(token, claim.providerAttachmentId);
}

const poller = registerChannelPoller(
  CHANNEL_POLLERS.attachmentFetch,
  new DispatchPoller(runChannelAttachmentFetchPass, (error) =>
    logger.warn(
      { err: formatError(error) },
      "Channel attachment polling failed",
    ),
  ),
);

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
  poller.start();
}

export async function shutdownChannelAttachmentFetch(): Promise<void> {
  await poller.stop();
}
