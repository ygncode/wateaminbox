import {
  DEFAULT_META_GRAPH_VERSION,
  isMetaGraphVersion,
} from "@wateaminbox/adapter-meta";

/** The one Meta app this deployment receives webhooks for. */
export interface MetaAppConfig {
  appId: string;
  appSecret: string;
  verifyToken: string;
  graphVersion: string;
}

/** The shortest verify token accepted; it is the only gate on the handshake. */
export const MIN_META_VERIFY_TOKEN_LENGTH = 16;

/**
 * Read the Meta app from the environment.
 *
 * With nothing set the feature is off and this returns null: no adapter is
 * registered, the provider is reported unavailable and the webhook answers
 * 404. A partial or malformed configuration throws instead of being treated
 * as "off". A deployment that set an app ID but forgot the secret would
 * otherwise look, from the product, exactly like one that never offered the
 * channels, and that is a much harder fault to find than a process that
 * refuses to start and says why.
 */
export function parseMetaAppConfig(source: {
  META_APP_ID: string;
  META_APP_SECRET: string;
  META_WEBHOOK_VERIFY_TOKEN: string;
  META_GRAPH_API_VERSION: string;
}): MetaAppConfig | null {
  const appId = source.META_APP_ID.trim();
  const appSecret = source.META_APP_SECRET.trim();
  const verifyToken = source.META_WEBHOOK_VERIFY_TOKEN.trim();
  const graphVersion = source.META_GRAPH_API_VERSION.trim();
  if (!appId && !appSecret && !verifyToken) {
    // A version on its own configures nothing.
    return null;
  }
  if (!appId || !appSecret || !verifyToken) {
    throw new Error(
      "META_APP_ID, META_APP_SECRET and META_WEBHOOK_VERIFY_TOKEN must be set together",
    );
  }
  if (!/^\d{5,32}$/.test(appId)) {
    throw new Error("META_APP_ID must be the numeric ID of the Meta app");
  }
  if (!/^[0-9a-f]{32}$/i.test(appSecret)) {
    throw new Error(
      "META_APP_SECRET must be the app secret from the Meta app dashboard",
    );
  }
  if (
    verifyToken.length < MIN_META_VERIFY_TOKEN_LENGTH ||
    verifyToken.length > 256 ||
    !/^[\x21-\x7e]+$/.test(verifyToken)
  ) {
    throw new Error(
      `META_WEBHOOK_VERIFY_TOKEN must be ${MIN_META_VERIFY_TOKEN_LENGTH}-256 printable characters without spaces`,
    );
  }
  if (graphVersion && !isMetaGraphVersion(graphVersion)) {
    throw new Error("META_GRAPH_API_VERSION must look like v24.0");
  }
  return {
    appId,
    appSecret,
    verifyToken,
    graphVersion: graphVersion || DEFAULT_META_GRAPH_VERSION,
  };
}

/** The `external_scope_id` every Meta account of a channel carries. */
export function metaAccountScope(channel: string): string {
  return `meta:${channel}`;
}

/** The credential kind a Meta account's access token is stored under. */
export const META_ACCESS_TOKEN_CREDENTIAL = "meta_access_token" as const;
