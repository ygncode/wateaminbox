import {
  downloadWhatsAppMedia,
  getWhatsAppPhoneNumber,
  isMetaObjectId,
  isUsableMetaAccessToken,
  isWhatsAppBsuid,
  isWhatsAppId,
  isWhatsAppUserIdentifier,
  type MetaGraphClient,
  MetaLocalFailureError,
  type MetaResolvedIdentity,
  sanitizeMetaValue,
  subscribeWhatsAppBusinessAccount,
  unsubscribeWhatsAppBusinessAccount,
  WHATSAPP_CAPABILITIES_VERSION,
  WHATSAPP_CLOUD_ALIAS_SCOPE,
  WHATSAPP_CLOUD_USER_SCOPE,
  WhatsAppCloudAdapter,
  WhatsAppCloudTransport,
  type WhatsAppOutboundContext,
  type WhatsAppOutboundFile,
  type WhatsAppOutboundTarget,
  type WhatsAppTransportPorts,
  whatsAppCloudAliasEvent,
  whatsAppCloudConversation,
  whatsAppCloudEndpoint,
  whatsAppDeliveryIdentifiers,
} from "@wateaminbox/adapter-meta";
import type { TenantDatabase } from "@wateaminbox/database";
import { type Kysely, sql } from "kysely";
import { z } from "zod";
import {
  getMediaObjectReference,
  readMediaRange,
} from "../../../lib/storage.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import { applyNormalizedChannelEvent } from "../../application/event-processor.js";
import type { MetaAppConfig } from "./config.js";
import { MetaConnectError, type MetaChannelModule } from "./module.js";
import {
  assertMetaTokenUsable,
  assertTokenBelongsToApp,
  lastInboundAt,
  markMetaTokenInvalid,
  readMetaAccessTokenForSend,
  watchMetaTokenFailures,
} from "./shared.js";

/**
 * What a token must be allowed to do: send and receive messages, and read
 * the account's phone numbers and templates and subscribe the app to it.
 */
const WHATSAPP_REQUIRED_PERMISSIONS = [
  "whatsapp_business_messaging",
  "whatsapp_business_management",
] as const;

/**
 * Which stored customer each WhatsApp identifier belongs to.
 *
 * A customer is one endpoint (scope `whatsapp-cloud-user`) keyed by the
 * identifier they were first seen by; every other identifier of theirs is an
 * alias row naming that endpoint. An identifier this account has never seen
 * is simply absent from the result.
 */
export async function resolveWhatsAppIdentities(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  identifiers: readonly string[],
): Promise<Map<string, MetaResolvedIdentity>> {
  const resolved = new Map<string, MetaResolvedIdentity>();
  const wanted = [...new Set(identifiers.filter(isWhatsAppUserIdentifier))];
  if (wanted.length === 0) return resolved;
  const read = async (scope: string, ids: readonly string[]) => {
    const rows: {
      external_id: string;
      normalized_address: string | null;
      provider_metadata: Record<string, unknown> | null;
    }[] = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      rows.push(
        ...(await tenantDb
          .selectFrom("contact_endpoints")
          .select(["external_id", "normalized_address", "provider_metadata"])
          .where("channel", "=", "whatsapp")
          .where("provider", "=", "meta_cloud")
          .where("channel_account_id", "=", channelAccountId)
          .where("identity_scope", "=", scope)
          .where("external_id", "in", ids.slice(offset, offset + 500))
          .execute()),
      );
    }
    return rows;
  };
  const [users, aliases] = await Promise.all([
    read(WHATSAPP_CLOUD_USER_SCOPE, wanted),
    read(WHATSAPP_CLOUD_ALIAS_SCOPE, wanted),
  ]);
  const phoneOf = (value: string | null) =>
    isWhatsAppId(value) ? value : undefined;
  for (const user of users) {
    resolved.set(user.external_id, {
      externalId: user.external_id,
      phone: phoneOf(user.normalized_address),
    });
  }
  const targets = new Map<string, string>();
  for (const alias of aliases) {
    const target = alias.provider_metadata?.aliasOf;
    // An identifier that is itself an endpoint's key stays that endpoint.
    if (resolved.has(alias.external_id) || !isWhatsAppUserIdentifier(target)) {
      continue;
    }
    targets.set(alias.external_id, target);
  }
  if (targets.size > 0) {
    const owners = new Map(
      (
        await read(WHATSAPP_CLOUD_USER_SCOPE, [...new Set(targets.values())])
      ).map((row) => [row.external_id, phoneOf(row.normalized_address)]),
    );
    for (const [alias, target] of targets) {
      // An alias whose endpoint is gone names nobody.
      if (!owners.has(target)) continue;
      resolved.set(alias, { externalId: target, phone: owners.get(target) });
    }
  }
  return resolved;
}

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
        // The customer's endpoint is keyed like their thread.
        (eb) =>
          eb
            .selectFrom("contact_endpoints as endpoint")
            .select("endpoint.normalized_address")
            .whereRef(
              "endpoint.channel_account_id",
              "=",
              "conversation.channel_account_id",
            )
            .where("endpoint.identity_scope", "=", WHATSAPP_CLOUD_USER_SCOPE)
            .whereRef(
              "endpoint.external_id",
              "=",
              "conversation.external_thread_id",
            )
            .limit(1)
            .as("customer_phone"),
        (eb) =>
          eb
            .selectFrom("contact_endpoints as endpoint")
            .select(
              sql<string | null>`endpoint.provider_metadata ->> 'bsuid'`.as(
                "bsuid",
              ),
            )
            .whereRef(
              "endpoint.channel_account_id",
              "=",
              "conversation.channel_account_id",
            )
            .where("endpoint.identity_scope", "=", WHATSAPP_CLOUD_USER_SCOPE)
            .whereRef(
              "endpoint.external_id",
              "=",
              "conversation.external_thread_id",
            )
            .limit(1)
            .as("customer_bsuid"),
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
  // The phone number when WhatsApp has shared it (Meta gives it precedence
  // and every message type can be sent to it), otherwise the customer's
  // business-scoped user ID, otherwise whatever the thread is keyed by.
  const recipient = isWhatsAppId(conversation.customer_phone)
    ? conversation.customer_phone
    : isWhatsAppBsuid(conversation.customer_bsuid)
      ? conversation.customer_bsuid
      : conversation.external_thread_id;
  if (conversation.kind !== "direct" || !isWhatsAppUserIdentifier(recipient)) {
    throw new MetaLocalFailureError("whatsapp_conversation_invalid");
  }
  return {
    accessToken,
    phoneNumberId: conversation.external_account_id,
    recipient,
    lastInboundAt: last ? last.toISOString() : null,
  };
}

/**
 * Remember who WhatsApp says a message went to.
 *
 * The WhatsApp ID in a send answer can differ from the number that was
 * dialled (Brazil's ninth digit, Mexico's and Argentina's mobile prefixes).
 * The customer's reply arrives under that ID; recorded as an alias of the
 * conversation's customer, it lands in the conversation the message left
 * from instead of opening a second one.
 */
async function recordRecipient(
  target: WhatsAppOutboundTarget,
  recipient: { sentTo: string; waId?: string; userId?: string },
): Promise<void> {
  const tenantDb = getTenantConnection(target.companyId);
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("external_thread_id")
    .where("id", "=", target.conversationId)
    .where("channel_account_id", "=", target.channelAccountId)
    .executeTakeFirst();
  const externalId = conversation?.external_thread_id;
  if (!externalId) return;
  const candidates = [recipient.waId, recipient.userId].filter(
    (id): id is string => isWhatsAppUserIdentifier(id) && id !== externalId,
  );
  if (candidates.length === 0) return;
  const known = await resolveWhatsAppIdentities(
    tenantDb,
    target.channelAccountId,
    candidates,
  );
  for (const alias of candidates) {
    // Already someone (this customer, or another conversation's): left as
    // it is. Joining two existing customers is an operator's decision.
    if (known.has(alias)) continue;
    await applyNormalizedChannelEvent(
      tenantDb,
      // JSON-clean, so a retried event has the fingerprint it was stored
      // with.
      sanitizeMetaValue(
        whatsAppCloudAliasEvent(
          {
            companyId: target.companyId,
            channelAccountId: target.channelAccountId,
            receivedAt: new Date().toISOString(),
          },
          alias,
          externalId,
        ),
      ),
    );
  }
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
  recordRecipient,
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
    outboundTransport: watchMetaTokenFailures(
      new WhatsAppCloudTransport(graph, ports),
      ({ companyId, channelAccountId }) =>
        markMetaTokenInvalid(companyId, channelAccountId),
    ),
  });
  return {
    channel: "whatsapp",
    webhookObject: "whatsapp_business_account",
    adapter,
    capabilitiesRevision: WHATSAPP_CAPABILITIES_VERSION,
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
      assertMetaTokenUsable(
        await assertTokenBelongsToApp(graph, app, accessToken),
        WHATSAPP_REQUIRED_PERMISSIONS,
        {
          missing: "WHATSAPP_PERMISSION_MISSING",
          shortLived: "WHATSAPP_TOKEN_SHORT_LIVED",
        },
        "system user access token",
      );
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

    async prepareNormalization(route, delivery) {
      return {
        identities: await resolveWhatsAppIdentities(
          route.tenantDb,
          route.channelAccountId,
          whatsAppDeliveryIdentifiers(delivery),
        ),
      };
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

    async lookupContact(account, lookup, tenantDb) {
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
      //
      // A number this account already knows - as a customer, or as another
      // identifier of one (the WhatsApp ID an earlier send answered with, a
      // number they changed to) - opens that customer's conversation rather
      // than a second one.
      const known = (
        await resolveWhatsAppIdentities(tenantDb, account.channelAccountId, [
          digits,
        ])
      ).get(digits);
      const externalId = known?.externalId ?? digits;
      return {
        endpoint: whatsAppCloudEndpoint({
          externalId,
          phone: known ? (known.phone ?? digits) : digits,
        }),
        conversation: {
          ...whatsAppCloudConversation(externalId),
          externalThreadId: externalId,
          kind: "direct",
        },
      };
    },
  };
}
