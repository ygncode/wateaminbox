import {
  inspectMetaAccessToken,
  MetaGraphClient,
  MetaGraphError,
  MetaLocalFailureError,
} from "@wateaminbox/adapter-meta";
import {
  ChannelCredentialKeyError,
  readChannelCredential,
} from "../../../services/channel-credential.service.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import { META_ACCESS_TOKEN_CREDENTIAL, type MetaAppConfig } from "./config.js";
import { MetaConnectError } from "./module.js";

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
): Promise<void> {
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
