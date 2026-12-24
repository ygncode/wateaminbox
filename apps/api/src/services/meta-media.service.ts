import { MetaMediaError } from "@wateaminbox/adapter-meta";
import { db } from "@wateaminbox/database";
import { META_ACCESS_TOKEN_CREDENTIAL } from "../channel-spine/providers/meta/config.js";
import type { MetaAccountRef } from "../channel-spine/providers/meta/module.js";
import { metaChannelModuleFor } from "../channel-spine/providers/meta/modules.js";
import { readChannelCredential } from "./channel-credential.service.js";
import { META_PROVIDER } from "./meta-account.service.js";
import { getTenantConnection } from "./tenant.service.js";

/** Inbound attachments larger than this are recorded as failed, not stored. */
const MAX_META_ATTACHMENT_BYTES = 100 * 1024 * 1024;

interface MetaMediaTarget {
  companyId: string;
  channelAccountId: string;
  channel: string;
}

async function resolve(target: MetaMediaTarget) {
  const module = metaChannelModuleFor(target.channel);
  if (!module) throw new Error("meta_channel_not_configured");
  const tenantDb = getTenantConnection(target.companyId);
  const [account, binding, accessToken] = await Promise.all([
    tenantDb
      .selectFrom("channel_accounts")
      .select(["external_account_id", "provider_metadata"])
      .where("id", "=", target.channelAccountId)
      .where("provider", "=", META_PROVIDER)
      .where("archived_at", "is", null)
      .executeTakeFirst(),
    db
      .selectFrom("channel_external_bindings")
      .select("subscription_key")
      .where("company_id", "=", target.companyId)
      .where("channel_account_id", "=", target.channelAccountId)
      .where("state", "!=", "released")
      .executeTakeFirst(),
    readChannelCredential(
      tenantDb,
      target.companyId,
      target.channelAccountId,
      META_ACCESS_TOKEN_CREDENTIAL,
    ),
  ]);
  if (!account?.external_account_id) throw new Error("meta_account_missing");
  if (!accessToken) throw new Error("meta_credential_unavailable");
  const ref: MetaAccountRef = {
    companyId: target.companyId,
    channelAccountId: target.channelAccountId,
    externalAccountId: account.external_account_id,
    subscriptionKey: binding?.subscription_key ?? null,
    providerMetadata: account.provider_metadata ?? {},
  };
  return { module, ref, accessToken };
}

/** One inbound attachment's bytes, through the owning channel's module. */
export async function downloadMetaAttachment(
  target: MetaMediaTarget & { providerAttachmentId: string },
): Promise<{ data: Uint8Array; contentType?: string; fileName?: string }> {
  const { module, ref, accessToken } = await resolve(target);
  return module.downloadAttachment({
    ...ref,
    accessToken,
    providerAttachmentId: target.providerAttachmentId,
    maxBytes: MAX_META_ATTACHMENT_BYTES,
  });
}

/** Whether a failed download can never succeed, so it is not retried. */
export function isPermanentMetaMediaError(error: unknown): boolean {
  return error instanceof MetaMediaError && error.code !== "unavailable";
}

/** Channels whose module can provide a person's profile picture. */
export function metaAvatarChannels(): string[] {
  const channels: string[] = [];
  for (const channel of ["whatsapp", "messenger", "instagram"]) {
    if (metaChannelModuleFor(channel)?.fetchAvatar) channels.push(channel);
  }
  return channels;
}

/** A person's profile picture, or null when there is none to show. */
export async function fetchMetaAvatar(
  target: MetaMediaTarget & { externalId: string; maxBytes: number },
): Promise<Uint8Array | null> {
  const { module, ref, accessToken } = await resolve(target);
  if (!module.fetchAvatar) return null;
  return module.fetchAvatar({
    ...ref,
    accessToken,
    externalId: target.externalId,
    maxBytes: target.maxBytes,
  });
}
