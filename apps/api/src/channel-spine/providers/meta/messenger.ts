import {
  downloadMessengerAttachment,
  downloadMessengerProfilePicture,
  fileNameFromUrl,
  getMessengerTokenPage,
  getMessengerUserProfile,
  inspectMetaAccessToken,
  isMessengerPsid,
  isMetaObjectId,
  isUsableMetaAccessToken,
  MESSENGER_MESSAGE_SCOPE,
  MESSENGER_REQUIRED_PERMISSIONS,
  MESSENGER_USER_SCOPE,
  MessengerAdapter,
  type MessengerObservation,
  type MessengerOutboundContext,
  type MessengerOutboundFile,
  type MessengerOutboundTarget,
  type MessengerOwnEcho,
  type MessengerReceipt,
  MessengerTransport,
  type MessengerTransportPorts,
  type MessengerUserProfile,
  type MetaGraphClient,
  MetaLocalFailureError,
  type MetaNormalizationContext,
  messengerStatusEvents,
  messengerThreadKey,
  subscribeMessengerPage,
  unsubscribeMessengerPage,
} from "@wateaminbox/adapter-meta";
import type { TenantDatabase } from "@wateaminbox/database";
import { type Kysely, sql } from "kysely";
import { z } from "zod";
import { createLogger, formatError } from "../../../lib/logger.js";
import {
  getMediaObjectReference,
  readMediaRange,
} from "../../../lib/storage.js";
import { readChannelCredential } from "../../../services/channel-credential.service.js";
import { enqueueOutboundRealtimeFanout } from "../../../services/channel-message-fanout.service.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import { applyNormalizedChannelEvent } from "../../application/event-processor.js";
import { META_ACCESS_TOKEN_CREDENTIAL, type MetaAppConfig } from "./config.js";
import { type MetaChannelModule, MetaConnectError } from "./module.js";
import {
  assertTokenBelongsToApp,
  lastInboundAt,
  readMetaAccessTokenForSend,
} from "./shared.js";

const logger = createLogger("MessengerChannel");

/** A form sends the opt-in as text; an API client may send a boolean. */
const optIn = z
  .union([z.boolean(), z.enum(["true", "false", ""])])
  .optional()
  .transform((value) => value === true || value === "true");

const connectSchema = z.object({
  pageId: z
    .string()
    .trim()
    .regex(/^\d{5,32}$/),
  accessToken: z.string().trim().min(20).max(1024),
  /**
   * Answer for up to 7 days with the `HUMAN_AGENT` tag. Off unless asked
   * for: it needs the Human Agent permission on the Meta app, and without it
   * Meta refuses every tagged message.
   */
  humanAgent: optIn,
});

/** A token that dies within a day is not one to build an inbox on. */
const MIN_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
/** How many stored messages one receipt may move at a time. */
const MAX_RECEIPT_MESSAGES = 500;
/** People looked up by name per delivery; the rest wait for the avatar pass. */
const MAX_PROFILE_LOOKUPS = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function humanAgentEnabled(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as Record<string, unknown>).humanAgent === true
  );
}

async function resolveOutboundContext(
  target: MessengerOutboundTarget,
): Promise<MessengerOutboundContext> {
  const tenantDb = getTenantConnection(target.companyId);
  const [accessToken, conversation, last] = await Promise.all([
    readMetaAccessTokenForSend(
      target.companyId,
      target.channelAccountId,
      "messenger",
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
        "account.provider_metadata",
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
    throw new MetaLocalFailureError("messenger_conversation_unavailable");
  }
  if (
    conversation.kind !== "direct" ||
    !isMessengerPsid(conversation.external_thread_id)
  ) {
    throw new MetaLocalFailureError("messenger_conversation_invalid");
  }
  return {
    accessToken,
    pageId: conversation.external_account_id,
    recipient: conversation.external_thread_id,
    lastInboundAt: last ? last.toISOString() : null,
    humanAgent: humanAgentEnabled(conversation.provider_metadata),
  };
}

async function readAttachment(
  companyId: string,
  attachment: Record<string, unknown> | undefined,
): Promise<MessengerOutboundFile> {
  const storageUri =
    attachment && typeof attachment.storageUri === "string"
      ? attachment.storageUri
      : undefined;
  if (!storageUri) {
    throw new MetaLocalFailureError("messenger_attachment_missing");
  }
  let reference: Awaited<ReturnType<typeof getMediaObjectReference>>;
  try {
    // Resolves the key and refuses an object of another workspace.
    reference = await getMediaObjectReference(storageUri, companyId);
  } catch {
    throw new MetaLocalFailureError("messenger_attachment_missing");
  }
  let data: Buffer;
  try {
    data = await readMediaRange(reference.key, 0, reference.size - 1);
  } catch {
    // Object storage is this deployment's own; it will be back.
    throw new MetaLocalFailureError("messenger_attachment_unavailable", true);
  }
  return {
    data,
    contentType: reference.mimeType,
    fileName: reference.filename,
  };
}

/** Where the `mid` of an echo is kept until its send is settled. */
const ECHO_METADATA_KEY = "messengerEchoMessageId";

async function findEchoedMessageId(
  target: MessengerOutboundTarget,
  intentId: string,
): Promise<string | null> {
  const row = await getTenantConnection(target.companyId)
    .selectFrom("outbound_message_intents as intent")
    .innerJoin("messages as message", "message.id", "intent.message_id")
    .select(
      sql<string | null>`message.metadata ->> ${ECHO_METADATA_KEY}`.as("mid"),
    )
    .where("intent.id", "=", intentId)
    .where("intent.channel_account_id", "=", target.channelAccountId)
    .executeTakeFirst();
  return row?.mid || null;
}

const ports: MessengerTransportPorts = {
  resolveOutboundContext,
  readAttachment,
  findEchoedMessageId,
};

/**
 * Mark the messages a delivery or read receipt covers.
 *
 * Messenger says "everything up to this moment", so the messages are found
 * here and each gets an ordinary delivery update, through the same processor
 * as any other event. Only messages that are actually stored are touched: an
 * update for one that is not would wait in the retry queue for ever.
 */
async function applyReceipt(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  receipt: MessengerReceipt,
): Promise<{ unmatched: string[] }> {
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", context.channelAccountId)
    .where("client_thread_key", "=", messengerThreadKey(receipt.psid))
    .executeTakeFirst();
  if (!conversation) return { unmatched: receipt.messageIds };
  const watermark = receipt.watermark ? new Date(receipt.watermark) : null;
  const ids = receipt.messageIds;
  if (!watermark && ids.length === 0) return { unmatched: [] };
  const sent = () =>
    tenantDb
      .selectFrom("messages")
      .select("external_message_id")
      .where("conversation_id", "=", conversation.id)
      .where("channel_account_id", "=", context.channelAccountId)
      .where("direction", "=", "outbound")
      .where("external_identity_scope", "=", MESSENGER_MESSAGE_SCOPE)
      .where("external_message_id", "is not", null);
  // Only messages the receipt would move forward: a repeated watermark, or
  // a delivery receipt arriving after the read, finds nothing to do.
  const due = await sent()
    .where(
      "status",
      "in",
      receipt.status === "read"
        ? ["pending", "sent", "delivered"]
        : ["pending", "sent"],
    )
    .where((eb) =>
      eb.or([
        ...(watermark ? [eb("timestamp", "<=", watermark)] : []),
        ...(ids.length > 0 ? [eb("external_message_id", "in", ids)] : []),
      ]),
    )
    .orderBy("timestamp", "desc")
    .limit(MAX_RECEIPT_MESSAGES)
    .execute();
  for (const event of messengerStatusEvents(
    due.flatMap((row) => row.external_message_id ?? []),
    receipt.status,
    context,
  )) {
    await applyNormalizedChannelEvent(tenantDb, event);
  }
  if (ids.length === 0) return { unmatched: [] };
  const known = new Set(
    (await sent().where("external_message_id", "in", ids).execute()).map(
      (row) => row.external_message_id,
    ),
  );
  return { unmatched: ids.filter((id) => !known.has(id)) };
}

/**
 * Note the echo of one of our own sends, and settle the send if its answer
 * was lost.
 *
 * Messenger has no idempotency key, so a send that got no answer cannot be
 * retried and would stay "unconfirmed". The echo carries the reference this
 * application put on the message, which proves it went out and gives the ID
 * Messenger assigned. While the send is still in flight the ID is only kept
 * with the message, where the transport looks before giving up; a send
 * already marked unconfirmed is settled here.
 */
async function settleFromEcho(
  tenantDb: Kysely<TenantDatabase>,
  context: MetaNormalizationContext,
  echo: MessengerOwnEcho,
): Promise<void> {
  // A caption's echo (`<intent>:caption`) proves nothing about its file.
  if (!UUID.test(echo.reference)) return;
  await tenantDb.transaction().execute(async (trx) => {
    const intent = await trx
      .selectFrom("outbound_message_intents")
      .select(["id", "message_id", "conversation_id", "status"])
      .where("id", "=", echo.reference)
      .where("channel_account_id", "=", context.channelAccountId)
      .where("operation", "=", "send")
      .forUpdate()
      .executeTakeFirst();
    if (!intent?.message_id) return;
    const uncertain = intent.status === "uncertain";
    const updated = await trx
      .updateTable("messages")
      .set({
        metadata: uncertain
          ? sql`(COALESCE(metadata, '{}'::jsonb) - 'error' - 'error_message') || ${JSON.stringify({ [ECHO_METADATA_KEY]: echo.messageId })}::jsonb`
          : sql`COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ [ECHO_METADATA_KEY]: echo.messageId })}::jsonb`,
        ...(uncertain
          ? {
              message_id: echo.messageId,
              external_message_id: echo.messageId,
              external_identity_scope: MESSENGER_MESSAGE_SCOPE,
              status: sql<"sent">`CASE WHEN status = 'pending' THEN 'sent' ELSE status END`,
            }
          : {}),
      })
      .where("id", "=", intent.message_id)
      .where("channel_account_id", "=", context.channelAccountId)
      // The send's own answer, when it arrived, is the authority.
      .where("external_message_id", "is", null)
      .returning("id")
      .executeTakeFirst();
    if (!updated || !uncertain) return;
    await trx
      .updateTable("outbound_message_intents")
      .set({
        status: "confirmed",
        last_error_code: null,
        updated_at: new Date(),
      })
      .where("id", "=", intent.id)
      .execute();
    await enqueueOutboundRealtimeFanout(
      trx,
      context.companyId,
      context.channelAccountId,
      intent.conversation_id,
      intent.message_id,
    );
  });
}

/**
 * Store a person's name where the inbox reads it.
 *
 * A Messenger webhook names nobody, only an ID. The name is written to the
 * endpoint and, while the customer record still has none, to that record:
 * a name a teammate typed is never replaced.
 */
async function applyProfileName(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  psid: string,
  profile: MessengerUserProfile | null,
): Promise<void> {
  const name = profile?.name?.trim().slice(0, 200);
  if (!name) return;
  await applyKnownName(tenantDb, channelAccountId, psid, name);
}

async function applyKnownName(
  tenantDb: Kysely<TenantDatabase>,
  channelAccountId: string,
  psid: string,
  name: string,
): Promise<void> {
  const endpoint = await tenantDb
    .updateTable("contact_endpoints")
    .set({ display_name: name, updated_at: new Date() })
    .where("channel", "=", "messenger")
    .where("provider", "=", "meta_cloud")
    .where("channel_account_id", "=", channelAccountId)
    .where("identity_scope", "=", MESSENGER_USER_SCOPE)
    .where("external_id", "=", psid)
    .returning("contact_id")
    .executeTakeFirst();
  if (endpoint?.contact_id) {
    await tenantDb
      .updateTable("contacts")
      .set({ push_name: name, display_name: name, updated_at: new Date() })
      .where("id", "=", endpoint.contact_id)
      .where("push_name", "is", null)
      .execute();
  }
  const conversation = await tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", channelAccountId)
    .where("client_thread_key", "=", messengerThreadKey(psid))
    .executeTakeFirst();
  if (!conversation) return;
  // Messages are stored as they arrive, before anyone has been looked up.
  await tenantDb
    .updateTable("messages")
    .set({ sender_name: name })
    .where("conversation_id", "=", conversation.id)
    .where("direction", "=", "inbound")
    .where("sender_name", "is", null)
    .execute();
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Follow-up work started by deliveries and still running.
 *
 * It runs after the webhook has been answered, so Meta is never kept
 * waiting on a profile lookup. Bounded: under a flood of deliveries the
 * optional part (looking people up by name) is skipped, and the avatar pass
 * names them later.
 */
const backgroundWork = new Set<Promise<void>>();
const MAX_BACKGROUND_PROFILE_WORK = 50;

/** Resolves once every follow-up started so far has finished. For tests. */
export async function settleMessengerBackgroundWork(): Promise<void> {
  while (backgroundWork.size > 0) {
    await Promise.allSettled([...backgroundWork]);
  }
}

/** Messenger on the shared Meta foundation: a Facebook Page's inbox. */
export function createMessengerMetaModule(
  app: MetaAppConfig,
  graph: MetaGraphClient,
): MetaChannelModule {
  /** Look up the people who just wrote and have no name yet. */
  async function nameSenders(
    tenantDb: Kysely<TenantDatabase>,
    context: MetaNormalizationContext,
    senders: readonly string[],
  ): Promise<void> {
    // The events of this delivery are being applied as this runs; give the
    // endpoint rows a moment to exist.
    await pause(250);
    const known = await tenantDb
      .selectFrom("contact_endpoints")
      .select(["external_id", "display_name"])
      .where("channel_account_id", "=", context.channelAccountId)
      .where("identity_scope", "=", MESSENGER_USER_SCOPE)
      .where("external_id", "in", [...senders])
      .execute();
    const nameless: string[] = [];
    for (const psid of senders) {
      const name = known
        .find((row) => row.external_id === psid)
        ?.display_name?.trim();
      // A webhook names nobody, so even a known person's new message
      // arrives without a name on it.
      if (name) {
        await applyKnownName(tenantDb, context.channelAccountId, psid, name);
      } else if (nameless.length < MAX_PROFILE_LOOKUPS) nameless.push(psid);
    }
    if (nameless.length === 0) return;
    const accessToken = await readChannelCredential(
      tenantDb,
      context.companyId,
      context.channelAccountId,
      META_ACCESS_TOKEN_CREDENTIAL,
    );
    if (!accessToken) return;
    for (const psid of nameless) {
      const profile = await getMessengerUserProfile(
        graph,
        accessToken,
        psid,
        5_000,
      );
      await applyProfileName(tenantDb, context.channelAccountId, psid, profile);
    }
  }

  async function observe(
    context: MetaNormalizationContext,
    observation: MessengerObservation,
  ): Promise<void> {
    const tenantDb = getTenantConnection(context.companyId);
    const step = async (name: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        // Best effort throughout: the next receipt covers the same
        // messages, and the avatar pass names whoever was missed.
        logger.warn(
          {
            err: formatError(error),
            companyId: context.companyId,
            channelAccountId: context.channelAccountId,
          },
          `Messenger ${name} could not be applied`,
        );
      }
    };
    for (const echo of observation.ownEchoes) {
      await step("echo", () => settleFromEcho(tenantDb, context, echo));
    }
    for (const receipt of observation.receipts) {
      await step("receipt", async () => {
        const { unmatched } = await applyReceipt(tenantDb, context, receipt);
        if (unmatched.length === 0) return;
        // A receipt can overtake the answer to the send it is about.
        await pause(2_000);
        await applyReceipt(tenantDb, context, {
          ...receipt,
          watermark: undefined,
          messageIds: unmatched,
        });
      });
    }
    if (
      observation.senders.length > 0 &&
      backgroundWork.size <= MAX_BACKGROUND_PROFILE_WORK
    ) {
      await step("profile", () =>
        nameSenders(tenantDb, context, observation.senders),
      );
    }
  }

  const adapter = new MessengerAdapter({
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
    resolveConversationWindow: async ({
      companyId,
      channelAccountId,
      conversationId,
    }) => {
      const [last, account] = await Promise.all([
        lastInboundAt(companyId, conversationId),
        getTenantConnection(companyId)
          .selectFrom("channel_accounts")
          .select("provider_metadata")
          .where("id", "=", channelAccountId)
          .executeTakeFirst(),
      ]);
      return {
        lastInboundAt: last,
        humanAgent: humanAgentEnabled(account?.provider_metadata),
      };
    },
    observe: (context, observation) => {
      const work = observe(context, observation).finally(() =>
        backgroundWork.delete(work),
      );
      backgroundWork.add(work);
    },
    outboundTransport: new MessengerTransport(graph, ports),
  });

  return {
    channel: "messenger",
    webhookObject: "page",
    adapter,
    capabilitiesRevision: "messenger:v1",
    connectSchema,

    async resolveIdentity(input) {
      const { pageId, accessToken, humanAgent } = connectSchema.parse(input);
      if (!isMetaObjectId(pageId) || !isUsableMetaAccessToken(accessToken)) {
        throw new MetaConnectError(
          400,
          "The Page ID or the access token is not in the expected format.",
          "META_INPUT_INVALID",
        );
      }
      await assertTokenBelongsToApp(graph, app, accessToken);
      const token = await inspectMetaAccessToken(graph, app, accessToken);
      // Meta lists what a token may do. When it does, a missing permission
      // is named here rather than discovered as a silent inbox.
      const missing = MESSENGER_REQUIRED_PERMISSIONS.filter(
        (permission) => !token.scopes.includes(permission),
      );
      if (token.scopes.length > 0 && missing.length > 0) {
        throw new MetaConnectError(
          400,
          `This access token is missing the ${missing.join(" and ")} permission${missing.length > 1 ? "s" : ""}. Generate a new Page access token with the permissions listed in the setup guide.`,
          "MESSENGER_PERMISSION_MISSING",
        );
      }
      if (
        token.expiresAt &&
        token.expiresAt - Date.now() / 1000 < MIN_TOKEN_LIFETIME_SECONDS
      ) {
        throw new MetaConnectError(
          400,
          "This access token expires within a day. Generate a long-lived Page access token as the setup guide describes.",
          "MESSENGER_TOKEN_SHORT_LIVED",
        );
      }
      const page = await getMessengerTokenPage(graph, accessToken);
      if (!page || page.id !== pageId) {
        // A user or system-user token answers `me` with a person. Only the
        // Page's own token can send as the Page.
        throw new MetaConnectError(
          400,
          "This is not the Page access token of that Page. Copy the token generated for this Page, not a user token, and check the Page ID.",
          "MESSENGER_TOKEN_NOT_FOR_PAGE",
        );
      }
      return {
        externalAccountId: page.id,
        displayName: page.name,
        accessToken,
        providerMetadata: {
          pageName: page.name,
          ...(page.username ? { username: page.username } : {}),
          humanAgent,
          ...(token.expiresAt
            ? {
                tokenExpiresAt: new Date(token.expiresAt * 1000).toISOString(),
              }
            : {}),
        },
      };
    },

    async subscribe(account, accessToken) {
      await subscribeMessengerPage(
        graph,
        accessToken,
        account.externalAccountId,
      );
    },

    async unsubscribe(account, accessToken) {
      await unsubscribeMessengerPage(
        graph,
        accessToken,
        account.externalAccountId,
      );
    },

    async downloadAttachment(request) {
      // The normalizer stored the CDN URL the webhook carried. It is
      // fetched without the token, and only from Meta's own hosts.
      const downloaded = await downloadMessengerAttachment(
        request.providerAttachmentId,
        request.maxBytes,
      );
      return {
        ...downloaded,
        fileName: fileNameFromUrl(request.providerAttachmentId),
      };
    },

    async fetchAvatar(request) {
      if (!isMessengerPsid(request.externalId)) return null;
      const profile = await getMessengerUserProfile(
        graph,
        request.accessToken,
        request.externalId,
      );
      // The same answer carries the name; this pass is what names anyone
      // the lookup at delivery time missed.
      await applyProfileName(
        getTenantConnection(request.companyId),
        request.channelAccountId,
        request.externalId,
        profile,
      );
      return downloadMessengerProfilePicture(profile, request.maxBytes);
    },

    // No `lookupContact`: a Page cannot write to someone who has not
    // written to it first.
  };
}
