import { type MetaGraphClient, MetaGraphError } from "./graph.js";

export interface MetaTokenInfo {
  appId: string;
  valid: boolean;
  /** Unix seconds; 0 or absent for a token that does not expire. */
  expiresAt?: number;
  scopes: string[];
  /** `SYSTEM_USER`, `PAGE`, `USER`, ... as Meta reports it. */
  type?: string;
}

/**
 * Ask Meta what a pasted access token is.
 *
 * A token is issued for one app. Webhooks for an asset go to the app that
 * subscribed to it, so a token from some other app would connect an account
 * that sends but never receives. This is the only way to see that before it
 * happens.
 *
 * `debug_token` takes the inspected token as the `input_token` query
 * parameter; there is no header or body form. It is sent over TLS straight to
 * Graph and never logged here, but a deployment that routes outbound HTTPS
 * through a TLS-inspecting proxy that logs URLs would record it there.
 */
export async function inspectMetaAccessToken(
  graph: MetaGraphClient,
  app: { appId: string; appSecret: string },
  accessToken: string,
): Promise<MetaTokenInfo> {
  const result = await graph.request<{ data?: Record<string, unknown> }>({
    path: "debug_token",
    // The app access token form documented for this endpoint.
    accessToken: `${app.appId}|${app.appSecret}`,
    query: { input_token: accessToken },
  });
  const data = result.data;
  if (!data || typeof data !== "object") {
    throw new MetaGraphError("invalid_response");
  }
  return {
    appId: String(data.app_id ?? ""),
    valid: data.is_valid === true,
    expiresAt:
      typeof data.expires_at === "number" ? data.expires_at : undefined,
    scopes: Array.isArray(data.scopes)
      ? data.scopes.filter(
          (scope): scope is string => typeof scope === "string",
        )
      : [],
    type: typeof data.type === "string" ? data.type : undefined,
  };
}
