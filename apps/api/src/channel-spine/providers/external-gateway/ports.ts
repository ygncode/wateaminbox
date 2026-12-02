import {
  getPresignedUrl,
  resolveMediaKeyForCompany,
} from "../../../lib/storage.js";
import {
  ChannelCredentialKeyError,
  resolveGatewayIngressSecret,
} from "../../../services/channel-credential.service.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import {
  type ExternalGatewayPorts,
  GatewayLocalFailureError,
} from "./adapter.js";

/** How long a gateway has to download an outbound attachment. */
const ATTACHMENT_URL_TTL_SECONDS = 10 * 60;

/**
 * The application half of the gateway adapter.
 *
 * The adapter holds no tenant database or media-store knowledge, so the
 * credential read, the conversation lookup and media presigning are bound
 * here and injected by the registry.
 */
export const externalGatewayPorts: ExternalGatewayPorts = {
  resolveIngressSecret: resolveGatewayIngressSecret,
  isCredentialUnavailable: (error) =>
    error instanceof ChannelCredentialKeyError,

  async resolveSendTarget(intent) {
    const tenantDb = await getTenantConnection(intent.companyId);
    const conversation = await tenantDb
      .selectFrom("conversations as conversation")
      .innerJoin(
        "channel_accounts as account",
        "account.id",
        "conversation.channel_account_id",
      )
      .select([
        "conversation.external_thread_id",
        "conversation.kind",
        "account.status as account_status",
      ])
      .where("conversation.id", "=", intent.conversationId)
      // The account is part of the key, not a filter added for tidiness: an
      // intent must never resolve to a thread on some other account.
      .where("conversation.channel_account_id", "=", intent.channelAccountId)
      .where("conversation.archived_at", "is", null)
      .where("account.archived_at", "is", null)
      .executeTakeFirst();
    if (
      !conversation?.external_thread_id ||
      conversation.account_status !== "connected"
    ) {
      return null;
    }
    return {
      externalThreadId: conversation.external_thread_id,
      kind: conversation.kind,
    };
  },

  async resolveAttachment(companyId, attachment) {
    const storageUri =
      typeof attachment.storageUri === "string"
        ? attachment.storageUri
        : undefined;
    if (!storageUri) {
      throw new GatewayLocalFailureError("gateway_attachment_missing");
    }
    // Resolved against the sending workspace, so a storage reference can
    // only ever name that workspace's own media.
    const key = resolveMediaKeyForCompany(storageUri, companyId);
    // A short-lived URL instead of the bytes: the gateway streams the file
    // from the media store, and the name and type travel as the object's own
    // response headers.
    return { url: await getPresignedUrl(key, ATTACHMENT_URL_TTL_SECONDS) };
  },
};
