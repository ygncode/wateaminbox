import {
  inspectMetaAccessToken,
  META_DELIVERED_PARTS_KEY,
  MetaGraphClient,
  MetaGraphError,
  MetaLocalFailureError,
  type MetaTokenInfo,
} from "@wateaminbox/adapter-meta";
import { sql } from "kysely";
import {
  ChannelCredentialKeyError,
  readChannelCredential,
} from "../../../services/channel-credential.service.js";
import { createLogger, formatError } from "../../../lib/logger.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import { META_ACCESS_TOKEN_CREDENTIAL, type MetaAppConfig } from "./config.js";
import { MetaConnectError } from "./module.js";

const logger = createLogger("MetaAccounts");

/** The Graph client every Meta channel of this deployment shares. */
export function createMetaGraphClient(app: MetaAppConfig): MetaGraphClient {
  return new MetaGraphClient({
    version: app.graphVersion,
    // Sent as `appsecret_proof` on every call, so the tokens keep working
    // when the app has "Require app secret" switched on.
    appSecret: app.appSecret,
  });
}

/**
 * An account's access token, for outbound work.
 *
 * Failures are translated into the adapter package's protocol, which
 * classifies by code and knows nothing of this application's error types. A
 * key the process was started without is an operator-fixable fault: left
 * untranslated it would read as an unknown send outcome and park the
 * message for ever.
 */
export async function readMetaAccessTokenForSend(
  companyId: string,
  channelAccountId: string,
  prefix: string,
): Promise<string> {
  let token: string | null;
  try {
    token = await readChannelCredential(
      await getTenantConnection(companyId),
      companyId,
      channelAccountId,
      META_ACCESS_TOKEN_CREDENTIAL,
    );
  } catch (error) {
    if (error instanceof ChannelCredentialKeyError) {
      throw new MetaLocalFailureError(`${prefix}_credential_key_unavailable`);
    }
    throw error;
  }
  if (!token) {
    throw new MetaLocalFailureError(`${prefix}_credential_unavailable`);
  }
  return token;
}

/**
 * Refuse a token that was issued for some other Meta app.
 *
 * Webhooks for an asset go to the app that subscribed to it. A token from
 * another app would connect an account that can send and never receives,
 * which looks like a broken product rather than a wrong token.
 */
export async function assertTokenBelongsToApp(
  graph: MetaGraphClient,
  app: MetaAppConfig,
  accessToken: string,
): Promise<MetaTokenInfo> {
  let info;
  try {
    info = await inspectMetaAccessToken(graph, app, accessToken);
  } catch (error) {
    if (error instanceof MetaGraphError && error.kind === "http") {
      // Meta refuses to inspect a token it does not recognise at all.
      if (!error.rateLimited && !error.serverFault) {
        throw new MetaConnectError(
          400,
          "Meta did not recognise this access token. Generate a new one and try again.",
          "META_TOKEN_INVALID",
        );
      }
    }
    throw error;
  }
  if (!info.valid) {
    throw new MetaConnectError(
      400,
      "This access token is expired or has been revoked. Generate a new one and try again.",
      "META_TOKEN_INVALID",
    );
  }
  if (info.appId !== app.appId) {
    throw new MetaConnectError(
      400,
      "This access token was created for a different Meta app than the one this server uses. Generate it from the app whose ID is shown in the setup guide.",
      "META_TOKEN_WRONG_APP",
    );
  }
  return info;
}

/** A token that will stop working sooner than this is refused at connect. */
export const MIN_META_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;

/**
 * Refuse a token that lacks a permission the channel needs, or that expires
 * within a day.
 *
 * Both connect without complaint and then fail in the least helpful way: a
 * token without the messaging permission receives and cannot send, and the
 * temporary token Meta's setup page offers dies within hours while the
 * account still reads "connected". Meta lists a token's permissions only for
 * some token types; when it lists none, nothing is concluded from that
 * unless the caller says the token type always lists them. One check for
 * every Meta channel, on the one `debug_token` answer
 * `assertTokenBelongsToApp` already fetched.
 */
export function assertMetaTokenUsable(
  token: MetaTokenInfo,
  requiredPermissions: readonly string[],
  codes: { missing: string; shortLived: string },
  tokenName: string,
  options: {
    /**
     * Refuse a token that lists no permissions at all. For token types that
     * always list theirs (a Page access token).
     */
    requireListed?: boolean;
  } = {},
): void {
  const missing = requiredPermissions.filter(
    (permission) => !token.scopes.includes(permission),
  );
  if (
    (token.scopes.length > 0 || options.requireListed === true) &&
    missing.length > 0
  ) {
    throw new MetaConnectError(
      400,
      `This access token is missing the ${missing.join(" and ")} permission${missing.length > 1 ? "s" : ""}. Generate a new ${tokenName} with the permissions listed in the setup guide.`,
      codes.missing,
    );
  }
  if (
    token.expiresAt &&
    token.expiresAt - Date.now() / 1000 < MIN_META_TOKEN_LIFETIME_SECONDS
  ) {
    throw new MetaConnectError(
      400,
      `This access token expires within a day. Generate a long-lived ${tokenName} as the setup guide describes.`,
      codes.shortLived,
    );
  }
}

/**
 * The subscription key of everything that lives on one Facebook Page.
 *
 * The app is installed on a Page once (`/{page-id}/subscribed_apps`), and
 * that one installation delivers the Page's Messenger events and the events
 * of the Instagram account linked to it. Both channels record this key, so
 * the installation is removed only when neither needs it.
 */
export function metaPageSubscriptionKey(pageId: string): string {
  return `page:${pageId}`;
}

/** Turn a Graph failure during connect into something to show an operator. */
export function metaConnectFailure(error: unknown): MetaConnectError {
  if (error instanceof MetaConnectError) return error;
  if (error instanceof MetaGraphError && error.kind === "http") {
    if (error.tokenInvalid) {
      return new MetaConnectError(
        400,
        "Meta rejected the access token. It may be expired, revoked, or copied incompletely.",
        "META_TOKEN_INVALID",
      );
    }
    if (error.rateLimited) {
      return new MetaConnectError(
        503,
        "Meta is rate limiting this app right now. Wait a few minutes and try again.",
        "META_RATE_LIMITED",
      );
    }
    if (!error.serverFault) {
      // Permission and "object does not exist" errors: the IDs or the
      // token's permissions are wrong. Meta's wording is not shown; it can
      // name objects that belong to someone else.
      return new MetaConnectError(
        400,
        "Meta refused the request. Check that the IDs are correct and that the access token has the permissions listed in the setup guide.",
        "META_REQUEST_REFUSED",
      );
    }
  }
  return new MetaConnectError(
    502,
    "Meta could not be reached. Try again in a moment.",
    "META_UNAVAILABLE",
  );
}

/**
 * When the customer of a conversation last wrote, or null when they never
 * have. This is what every Meta messaging window is measured from.
 */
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

/** `channel_accounts.provider_status` of an account whose token Meta refuses. */
export const META_TOKEN_INVALID_STATUS = "token_invalid";

/**
 * Record that Meta no longer accepts an account's access token.
 *
 * Without this the account keeps reading "connected" while every send
 * fails. The account moves to `error`, where the connections page offers to
 * replace the token; connecting the same asset again with a new token
 * updates this account in place and keeps its conversations. Incoming
 * messages are still accepted meanwhile: Meta keeps delivering them, and
 * they must not be lost because the sending credential expired.
 *
 * `failingToken` is the token the refused request carried. The account is
 * changed only while that is still its stored token, compared under the
 * account's row lock: a request that was already on its way with an old
 * token must not switch off an account whose token was replaced meanwhile.
 * One function for every Meta channel.
 */
export async function markMetaTokenInvalid(
  target: { companyId: string; channelAccountId: string },
  failingToken: string,
): Promise<void> {
  const { companyId, channelAccountId } = target;
  try {
    const marked = await getTenantConnection(companyId)
      .transaction()
      .execute(async (trx) => {
        const connected = await trx
          .selectFrom("channel_accounts")
          .select("id")
          .where("id", "=", channelAccountId)
          .where("provider", "=", "meta_cloud")
          .where("status", "=", "connected")
          .where("archived_at", "is", null)
          .forUpdate()
          .executeTakeFirst();
        if (!connected) return false;
        const current = await readChannelCredential(
          trx,
          companyId,
          channelAccountId,
          META_ACCESS_TOKEN_CREDENTIAL,
        );
        if (current !== failingToken) return false;
        await trx
          .updateTable("channel_accounts")
          .set({
            status: "error",
            provider_status: META_TOKEN_INVALID_STATUS,
            updated_at: new Date(),
          })
          .where("id", "=", channelAccountId)
          .execute();
        return true;
      });
    if (marked) {
      logger.warn(
        { companyId, channelAccountId },
        "Meta rejected an account's access token; the account needs a new one",
      );
    }
  } catch (error) {
    logger.warn(
      { err: formatError(error), companyId, channelAccountId },
      "Could not record an invalid Meta access token",
    );
  }
}

/**
 * Note a provider message that is one part of a send but not the one the
 * stored message is named after: a caption sent ahead of its file, or an
 * earlier piece of a long text.
 *
 * Written to two places. On the message (`metadataKey`), so a receipt or an
 * echo naming the part is recognised as belonging to it. On the intent, in
 * order, so that when a later part fails and a person presses Retry the
 * transport skips what the customer already has.
 */
export async function recordMetaDeliveredPart(
  intent: {
    id: string;
    companyId: string;
    channelAccountId: string;
    messageId?: string;
  },
  partMessageId: string,
  metadataKey: string,
): Promise<void> {
  const append = (column: "metadata" | "normalized_payload", key: string) =>
    sql<Record<string, unknown>>`jsonb_set(
      COALESCE(${sql.ref(column)}, '{}'::jsonb),
      ${`{${key}}`}::text[],
      CASE
        WHEN COALESCE(${sql.ref(column)} -> ${key}, '[]'::jsonb) @> jsonb_build_array(${partMessageId}::text)
          THEN COALESCE(${sql.ref(column)} -> ${key}, '[]'::jsonb)
        ELSE COALESCE(${sql.ref(column)} -> ${key}, '[]'::jsonb) || jsonb_build_array(${partMessageId}::text)
      END
    )`;
  await getTenantConnection(intent.companyId)
    .transaction()
    .execute(async (trx) => {
      await trx
        .updateTable("outbound_message_intents")
        .set({
          normalized_payload: append(
            "normalized_payload",
            META_DELIVERED_PARTS_KEY,
          ),
        })
        .where("id", "=", intent.id)
        .where("channel_account_id", "=", intent.channelAccountId)
        .execute();
      if (!intent.messageId) return;
      await trx
        .updateTable("messages")
        .set({ metadata: append("metadata", metadataKey) })
        .where("id", "=", intent.messageId)
        .where("channel_account_id", "=", intent.channelAccountId)
        .execute();
    });
}
