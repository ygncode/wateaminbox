import {
  downloadWhatsAppMedia,
  getWhatsAppPhoneNumber,
  isMetaObjectId,
  isUsableMetaAccessToken,
  isWhatsAppId,
  type MetaGraphClient,
  MetaLocalFailureError,
  subscribeWhatsAppBusinessAccount,
  unsubscribeWhatsAppBusinessAccount,
  WhatsAppCloudAdapter,
  WhatsAppCloudTransport,
  type WhatsAppOutboundContext,
  type WhatsAppOutboundFile,
  type WhatsAppOutboundTarget,
  type WhatsAppTransportPorts,
  whatsAppCloudConversation,
  whatsAppCloudEndpoint,
} from "@wateaminbox/adapter-meta";
import { sql } from "kysely";
import { z } from "zod";
import {
  getMediaObjectReference,
  readMediaRange,
} from "../../../lib/storage.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import type { MetaAppConfig } from "./config.js";
import { MetaConnectError, type MetaChannelModule } from "./module.js";
import {
  assertTokenBelongsToApp,
  readMetaAccessTokenForSend,
} from "./shared.js";

const connectSchema = z.object({
  wabaId: z
    .string()
    .trim()
    .regex(/^\d{5,32}$/),
  phoneNumberId: z
    .string()
    .trim()
    .regex(/^\d{5,32}$/),
  accessToken: z.string().trim().min(20).max(1024),
});

/** When the customer of a conversation last wrote, or null. */
export async function lastInboundAt(
  companyId: string,
  conversationId: string,
): Promise<Date | null> {
  const row = await getTenantConnection(companyId)
    .selectFrom("messages")
    .select((eb) => eb.fn.max("timestamp").as("at"))
    .where("conversation_id", "=", conversationId)
    .where("direction", "=", "inbound")
    .executeTakeFirst();
  return row?.at ? new Date(row.at) : null;
}

async function resolveOutboundContext(
  target: WhatsAppOutboundTarget,
): Promise<WhatsAppOutboundContext> {
  const tenantDb = getTenantConnection(target.companyId);
  const [accessToken, conversation, last] = await Promise.all([
    readMetaAccessTokenForSend(
      target.companyId,
      target.channelAccountId,
      "whatsapp",
    ),
    tenantDb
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
        "account.external_account_id",
      ])
      .where("conversation.id", "=", target.conversationId)
      .where("conversation.channel_account_id", "=", target.channelAccountId)
      .where("conversation.archived_at", "is", null)
      .where("account.archived_at", "is", null)
      .executeTakeFirst(),
    lastInboundAt(target.companyId, target.conversationId),
  ]);
  if (
    !conversation?.external_thread_id ||
    !conversation.external_account_id ||
    conversation.account_status !== "connected"
  ) {
    throw new MetaLocalFailureError("whatsapp_conversation_unavailable");
  }
  if (
    conversation.kind !== "direct" ||
    !isWhatsAppId(conversation.external_thread_id)
  ) {
    throw new MetaLocalFailureError("whatsapp_conversation_invalid");
  }
  return {
    accessToken,
    phoneNumberId: conversation.external_account_id,
    recipient: conversation.external_thread_id,
    lastInboundAt: last ? last.toISOString() : null,
  };
}

async function readAttachment(
  companyId: string,
  attachment: Record<string, unknown> | undefined,
): Promise<WhatsAppOutboundFile> {
  const storageUri =
    attachment && typeof attachment.storageUri === "string"
      ? attachment.storageUri
      : undefined;
  if (!storageUri) {
    throw new MetaLocalFailureError("whatsapp_attachment_missing");
  }
  let reference: Awaited<ReturnType<typeof getMediaObjectReference>>;
  try {
    // Resolves the key and refuses an object of another workspace.
    reference = await getMediaObjectReference(storageUri, companyId);
  } catch {
    throw new MetaLocalFailureError("whatsapp_attachment_missing");
  }
  let data: Buffer;
  try {
    data = await readMediaRange(reference.key, 0, reference.size - 1);
  } catch {
    // Object storage is this deployment's own; it will be back.
    throw new MetaLocalFailureError("whatsapp_attachment_unavailable", true);
  }
  return {
    data,
    contentType: reference.mimeType,
    fileName: reference.filename,
  };
}

const ports: WhatsAppTransportPorts = {
  resolveOutboundContext,
  readAttachment,
};

/** WhatsApp Business Platform (Cloud API) on the shared Meta foundation. */
export function createWhatsAppMetaModule(
  app: MetaAppConfig,
  graph: MetaGraphClient,
): MetaChannelModule {
  const adapter = new WhatsAppCloudAdapter({
    resolveAppSecret: () => app.appSecret,
    resolveExternalAccountId: async ({ companyId, channelAccountId }) =>
      (
        await getTenantConnection(companyId)
          .selectFrom("channel_accounts")
          .select("external_account_id")
          .where("id", "=", channelAccountId)
          .where("archived_at", "is", null)
          .executeTakeFirst()
      )?.external_account_id,
    resolveLastInboundAt: ({ companyId, conversationId }) =>
      lastInboundAt(companyId, conversationId),
    outboundTransport: new WhatsAppCloudTransport(graph, ports),
  });
  return {
    channel: "whatsapp",
    webhookObject: "whatsapp_business_account",
    adapter,
    capabilitiesRevision: "whatsapp-cloud:v1",
    connectSchema,

    async resolveIdentity(input) {
      const { wabaId, phoneNumberId, accessToken } = connectSchema.parse(input);
      if (
        !isMetaObjectId(wabaId) ||
        !isMetaObjectId(phoneNumberId) ||
        !isUsableMetaAccessToken(accessToken)
      ) {
        throw new MetaConnectError(
          400,
          "The IDs or the access token are not in the expected format.",
          "META_INPUT_INVALID",
        );
      }
      await assertTokenBelongsToApp(graph, app, accessToken);
      const phone = await getWhatsAppPhoneNumber(
        graph,
        accessToken,
        wabaId,
        phoneNumberId,
      );
      if (!phone) {
        throw new MetaConnectError(
          400,
          "That phone number ID does not belong to that WhatsApp Business Account. Copy both from the same API Setup page.",
          "WHATSAPP_PHONE_NOT_IN_ACCOUNT",
        );
      }
      return {
        externalAccountId: phone.id,
        // Webhooks are subscribed per business account, not per number.
        subscriptionKey: wabaId,
        displayName: phone.verifiedName ?? phone.displayPhoneNumber,
        accessToken,
        providerMetadata: {
          wabaId,
          phoneNumber: phone.phoneNumber,
          displayAddress: phone.displayPhoneNumber,
          ...(phone.verifiedName ? { verifiedName: phone.verifiedName } : {}),
          ...(phone.qualityRating
            ? { qualityRating: phone.qualityRating }
            : {}),
        },
      };
    },

    async beforeBind(tenant, identity) {
      const phoneNumber = String(identity.providerMetadata.phoneNumber ?? "");
      if (!phoneNumber) return;
      // The lock the linked-device pairing takes for the same number, so a
      // QR scan and this connect cannot both pass their check.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${phoneNumber}, 1))`.execute(
        tenant,
      );
      const linked = await tenant
        .selectFrom("whatsapp_connections")
        .select("id")
        .where("phone_number", "=", phoneNumber)
        .where("archived_at", "is", null)
        .executeTakeFirst();
      if (linked) {
        // One number, two ways in, would file every conversation twice.
        throw new MetaConnectError(
          409,
          "This number is already linked to this workspace as WhatsApp Web. Remove that connection first, then connect it as WhatsApp Business.",
          "WHATSAPP_NUMBER_ALREADY_LINKED",
        );
      }
    },

    async subscribe(account, accessToken) {
      if (!account.subscriptionKey) {
        throw new Error("WhatsApp account has no business account ID");
      }
      await subscribeWhatsAppBusinessAccount(
        graph,
        accessToken,
        account.subscriptionKey,
      );
    },

    async unsubscribe(account, accessToken) {
      if (!account.subscriptionKey) return;
      await unsubscribeWhatsAppBusinessAccount(
        graph,
        accessToken,
        account.subscriptionKey,
      );
    },

    downloadAttachment(request) {
      return downloadWhatsAppMedia(
        graph,
        request.accessToken,
        request.externalAccountId,
        request.providerAttachmentId,
        request.maxBytes,
      );
    },

    // WhatsApp does not expose a customer's profile picture to a business.

    async lookupContact(_account, lookup) {
      const digits = lookup.value.replace(/[\s().-]/g, "").replace(/^\+/, "");
      if (
        lookup.kind !== "phone" ||
        !isWhatsAppId(digits) ||
        digits.length < 7
      ) {
        throw new MetaConnectError(
          400,
          "Enter the full phone number with its country code, for example +14155550123.",
          "LOOKUP_INVALID",
        );
      }
      // The Cloud API has no "is this number on WhatsApp" lookup. The
      // conversation is opened on the number as typed; a template sent to a
      // number that is not on WhatsApp fails with a clear delivery error.
      return {
        endpoint: whatsAppCloudEndpoint(digits),
        conversation: {
          ...whatsAppCloudConversation(digits),
          externalThreadId: digits,
          kind: "direct",
        },
      };
    },
  };
}
