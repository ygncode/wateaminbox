import {
  downloadTelegramFile,
  getTelegramProfilePhotoFileId,
} from "@wateaminbox/adapter-telegram";
import { db, getTenantSchemaName } from "@wateaminbox/database";
import { sql } from "kysely";
import { channelGatewayFor } from "../channel-spine/providers/external-gateway/gateways.js";
import { createLogger, formatError } from "../lib/logger.js";
import { uploadMedia } from "../lib/storage.js";
import { readChannelCredential } from "./channel-credential.service.js";
import { fetchMetaAvatar, metaAvatarChannels } from "./meta-media.service.js";
import { periodicSweepCandidates } from "./periodic-sweep-candidates.js";
import { getTenantConnection } from "./tenant.service.js";

const logger = createLogger("ChannelEndpointAvatar");

/**
 * How long an endpoint's avatar is trusted before it is looked up again.
 *
 * A profile photo changes rarely and every check is a provider API call, so
 * this is deliberately long. The timestamp is written on every attempt,
 * including one that finds no photo, so someone without a picture is not
 * re-checked on every inbound message.
 */
const AVATAR_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
/**
 * How soon to look again after an attempt that failed for a reason that
 * will pass: the gateway was restarting, the account was reconnecting. A
 * person with no picture waits the full day; a failed request must not.
 */
const AVATAR_RETRY_MS = 10 * 60 * 1000;

/** The `avatar_fetched_at` that makes a row due again after the retry gap. */
function retrySoon(): Date {
  return new Date(Date.now() - AVATAR_TTL_MS + AVATAR_RETRY_MS);
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let stopping = false;

interface AvatarClaim {
  companyId: string;
  endpointId: string;
  channelAccountId: string;
  externalId: string;
  channel: string;
  provider: string;
}

/**
 * What an avatar really is, from its first bytes.
 *
 * A gateway's picture is rendered in an `<img>`, so its declared type is
 * never trusted, and anything that is not a plain raster image is dropped.
 */
export function sniffAvatarType(
  data: Uint8Array,
): { mimeType: string; extension: string } | null {
  const at = (index: number) => data[index] ?? -1;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
    return { mimeType: "image/png", extension: "png" };
  }
  const tag = (start: number) =>
    String.fromCharCode(at(start), at(start + 1), at(start + 2), at(start + 3));
  if (data.length >= 12 && tag(0) === "RIFF" && tag(8) === "WEBP") {
    return { mimeType: "image/webp", extension: "webp" };
  }
  return null;
}

/**
 * Refresh one stale endpoint avatar.
 *
 * Two kinds of account can resolve a profile photo: a Telegram bot, through
 * the Bot API, and an account on a channel gateway, which is asked for it.
 * Other providers are left untouched rather than claimed and failed.
 */
export async function dispatchNextEndpointAvatar(): Promise<number> {
  const companies = await db
    .selectFrom("companies")
    .select("id")
    .where("status", "=", "active")
    .orderBy("id")
    .execute();
  const candidates = await periodicSweepCandidates(
    companies,
    (companyId) =>
      sql<boolean>`EXISTS (${staleEndpointQuery(companyId)}) OR EXISTS (${staleGroupQuery(companyId)})`,
  );
  for (const company of candidates) {
    const claim = await claimStaleEndpoint(company.id);
    if (claim) {
      await refresh(claim);
      return 1;
    }
    const group = await claimStaleGroup(company.id);
    if (group) {
      await refreshGroup(group);
      return 1;
    }
  }
  return 0;
}

interface GroupAvatarClaim {
  companyId: string;
  conversationId: string;
  channelAccountId: string;
  externalThreadId: string;
  channel: string;
}

/**
 * Claim one group conversation on a gateway whose picture is due a look.
 * Only a gateway can be asked for a group's picture today.
 */
function staleGroupQuery(companyId: string) {
  const schema = getTenantSchemaName(companyId);
  return sql`SELECT candidate.id
          FROM ${sql.table(`${schema}.conversations`)} AS candidate
          JOIN ${sql.table(`${schema}.channel_accounts`)} AS owner
            ON owner.id = candidate.channel_account_id
          WHERE owner.provider = 'external_gateway'
            AND owner.status = 'connected'
            AND owner.archived_at IS NULL
            AND candidate.kind = 'group'
            AND candidate.archived_at IS NULL
            AND candidate.external_thread_id IS NOT NULL
            AND (candidate.avatar_fetched_at IS NULL
                 OR candidate.avatar_fetched_at < now() - ${sql.lit(`${AVATAR_TTL_MS} milliseconds`)}::interval)
          ORDER BY candidate.avatar_fetched_at NULLS FIRST`;
}

async function claimStaleGroup(
  companyId: string,
): Promise<GroupAvatarClaim | null> {
  const schema = getTenantSchemaName(companyId);
  try {
    const claimed = await sql<{
      id: string;
      channel_account_id: string;
      external_thread_id: string;
      channel: string;
    }>`
      UPDATE ${sql.table(`${schema}.conversations`)} AS conversation
      SET avatar_fetched_at = now()
      FROM ${sql.table(`${schema}.channel_accounts`)} AS account
      WHERE account.id = conversation.channel_account_id
        AND conversation.id = (
          ${staleGroupQuery(companyId)}
          FOR UPDATE OF candidate SKIP LOCKED
          LIMIT 1
        )
      RETURNING conversation.id, conversation.channel_account_id,
                conversation.external_thread_id, account.channel`.execute(
      getTenantConnection(companyId),
    );
    const row = claimed.rows[0];
    if (!row) return null;
    return {
      companyId,
      conversationId: row.id,
      channelAccountId: row.channel_account_id,
      externalThreadId: row.external_thread_id,
      channel: row.channel,
    };
  } catch {
    // A tenant whose schema predates the conversation avatar columns has
    // nothing to claim; it must not stall every other workspace.
    return null;
  }
}

async function refreshGroup(claim: GroupAvatarClaim): Promise<void> {
  try {
    const gateway = channelGatewayFor(claim.channel);
    if (!gateway) return;
    const data = await gateway.client.fetchAvatar(
      claim.channelAccountId,
      claim.companyId,
      { externalThreadId: claim.externalThreadId },
      MAX_AVATAR_BYTES,
    );
    if (!data) return;
    const type = sniffAvatarType(data);
    if (!type) return;
    const uploaded = await uploadMedia(
      Buffer.from(data),
      type.mimeType,
      claim.companyId,
      `avatar-conversation-${claim.conversationId}.${type.extension}`,
    );
    await getTenantConnection(claim.companyId)
      .updateTable("conversations")
      .set({ avatar_url: uploaded.reference })
      .where("id", "=", claim.conversationId)
      .execute();
  } catch (error) {
    logger.warn(
      {
        err: formatError(error),
        companyId: claim.companyId,
        conversationId: claim.conversationId,
      },
      "Conversation avatar refresh failed",
    );
    await getTenantConnection(claim.companyId)
      .updateTable("conversations")
      .set({ avatar_fetched_at: retrySoon() })
      .where("id", "=", claim.conversationId)
      .execute()
      .catch(() => undefined);
  }
}

function staleEndpointQuery(companyId: string) {
  // Only the Meta channels whose module can fetch a picture are claimed, so
  // a channel that cannot (WhatsApp) is not stamped every day for nothing.
  const metaChannels = metaAvatarChannels();
  return sql`SELECT id FROM ${sql.table(`${getTenantSchemaName(companyId)}.contact_endpoints`)}
        WHERE ((provider = 'telegram_bot' AND endpoint_kind = 'person')
               OR (provider = 'external_gateway'
                   AND endpoint_kind IN ('person', 'bot'))
               OR (provider = 'meta_cloud' AND endpoint_kind = 'person'
                   AND channel = ANY(${sql.val(metaChannels)}::text[])))
          AND channel_account_id IS NOT NULL
          AND (avatar_fetched_at IS NULL
               OR avatar_fetched_at < now() - ${sql.lit(`${AVATAR_TTL_MS} milliseconds`)}::interval)
        ORDER BY avatar_fetched_at NULLS FIRST`;
}

async function claimStaleEndpoint(
  companyId: string,
): Promise<AvatarClaim | null> {
  const tenantDb = getTenantConnection(companyId);
  try {
    // The timestamp is claimed before the network call, so two replicas
    // cannot fetch the same avatar and a failure still backs off.
    const claimed = await sql<{
      id: string;
      channel_account_id: string;
      external_id: string;
      channel: string;
      provider: string;
    }>`
      UPDATE ${sql.table(`${getTenantSchemaName(companyId)}.contact_endpoints`)}
      SET avatar_fetched_at = now()
      WHERE id = (
        ${staleEndpointQuery(companyId)}
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING id, channel_account_id, external_id, channel, provider`.execute(
      tenantDb,
    );
    const row = claimed.rows[0];
    if (!row) return null;
    return {
      companyId,
      endpointId: row.id,
      channelAccountId: row.channel_account_id,
      externalId: row.external_id,
      channel: row.channel,
      provider: row.provider,
    };
  } catch {
    // A tenant whose schema predates the avatar columns simply has nothing to
    // claim; it must not stall every other workspace.
    return null;
  }
}

async function refresh(claim: AvatarClaim): Promise<void> {
  const tenantDb = getTenantConnection(claim.companyId);
  try {
    if (claim.provider === "external_gateway") {
      await refreshFromGateway(claim);
      return;
    }
    if (claim.provider === "meta_cloud") {
      await storeAvatar(
        claim,
        await fetchMetaAvatar({
          companyId: claim.companyId,
          channelAccountId: claim.channelAccountId,
          channel: claim.channel,
          externalId: claim.externalId,
          maxBytes: MAX_AVATAR_BYTES,
        }),
      );
      return;
    }
    const token = await readChannelCredential(
      tenantDb,
      claim.companyId,
      claim.channelAccountId,
      "telegram_bot_token",
    );
    if (!token) return;
    const fileId = await getTelegramProfilePhotoFileId(token, claim.externalId);
    if (!fileId) {
      // No photo, or not visible to this bot. The claimed timestamp already
      // recorded the attempt, so this backs off on its own.
      return;
    }
    const downloaded = await downloadTelegramFile(
      token,
      fileId,
      MAX_AVATAR_BYTES,
    );
    // Telegram profile photos are always JPEG; never trust a provider-declared
    // type for something rendered in an <img>.
    const uploaded = await uploadMedia(
      downloaded.data,
      "image/jpeg",
      claim.companyId,
      `avatar-${claim.endpointId}.jpg`,
    );
    await tenantDb
      .updateTable("contact_endpoints")
      .set({ avatar_url: uploaded.reference, updated_at: new Date() })
      .where("id", "=", claim.endpointId)
      .execute();
  } catch (error) {
    logger.warn(
      {
        err: formatError(error),
        companyId: claim.companyId,
        endpointId: claim.endpointId,
      },
      "Endpoint avatar refresh failed",
    );
    if (
      claim.provider === "external_gateway" ||
      claim.provider === "meta_cloud"
    ) {
      await tenantDb
        .updateTable("contact_endpoints")
        .set({ avatar_fetched_at: retrySoon() })
        .where("id", "=", claim.endpointId)
        .execute()
        .catch(() => undefined);
    }
  }
}

/**
 * Ask the channel's gateway for a person's picture and store it.
 *
 * A gateway that is not configured, an account that is not running and a
 * person with no picture all end the same way: nothing is stored, and the
 * claimed timestamp makes the next attempt wait.
 */
async function refreshFromGateway(claim: AvatarClaim): Promise<void> {
  const gateway = channelGatewayFor(claim.channel);
  if (!gateway) return;
  const data = await gateway.client.fetchAvatar(
    claim.channelAccountId,
    claim.companyId,
    { externalId: claim.externalId },
    MAX_AVATAR_BYTES,
  );
  await storeAvatar(claim, data);
}

/**
 * Store a fetched picture on its endpoint. The bytes are sniffed, never
 * trusted: whatever is not a plain raster image is dropped.
 */
async function storeAvatar(
  claim: AvatarClaim,
  data: Uint8Array | null,
): Promise<void> {
  if (!data) return;
  const type = sniffAvatarType(data);
  if (!type) return;
  const uploaded = await uploadMedia(
    Buffer.from(data),
    type.mimeType,
    claim.companyId,
    `avatar-${claim.endpointId}.${type.extension}`,
  );
  await getTenantConnection(claim.companyId)
    .updateTable("contact_endpoints")
    .set({ avatar_url: uploaded.reference, updated_at: new Date() })
    .where("id", "=", claim.endpointId)
    .execute();
}

async function poll(): Promise<void> {
  if (stopping || running) return;
  running = true;
  let processed = 0;
  try {
    processed = await dispatchNextEndpointAvatar();
  } catch (error) {
    logger.warn({ err: formatError(error) }, "Endpoint avatar poll failed");
  } finally {
    running = false;
    if (!stopping) {
      timer = setTimeout(poll, processed ? 250 : 60_000);
    }
  }
}

export function initializeChannelEndpointAvatars(): void {
  stopping = false;
  if (!timer && !running) timer = setTimeout(poll, 5_000);
}

export async function shutdownChannelEndpointAvatars(): Promise<void> {
  stopping = true;
  if (timer) clearTimeout(timer);
  timer = null;
  while (running) await new Promise((resolve) => setTimeout(resolve, 25));
}
