import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const GATEWAY_TIMESTAMP_HEADER = "x-gateway-timestamp";
export const GATEWAY_SIGNATURE_HEADER = "x-gateway-signature";

/** How far a signed timestamp may be from this server's clock. */
const SIGNATURE_WINDOW_MS = 5 * 60_000;

function bodyDigest(body: Uint8Array | string): string {
  return createHash("sha256").update(body).digest("hex");
}

function mac(secret: string, message: string): string {
  return `v1=${createHmac("sha256", secret).update(message).digest("hex")}`;
}

/**
 * Sign a request from this API to a gateway.
 *
 * The method and path are signed along with the body, so a captured request
 * cannot be replayed against another account or another operation.
 */
export function signGatewayRequest(
  secret: string,
  method: string,
  pathWithQuery: string,
  body: Uint8Array | string,
  nowMs: number,
): { timestamp: string; signature: string } {
  const timestamp = String(nowMs);
  return {
    timestamp,
    signature: mac(
      secret,
      `v1:${timestamp}:${method.toUpperCase()}:${pathWithQuery}:${bodyDigest(body)}`,
    ),
  };
}

/** The signature a gateway puts on a delivery of events to this API. */
export function signGatewayIngress(
  secret: string,
  body: Uint8Array | string,
  nowMs: number,
): { timestamp: string; signature: string } {
  const timestamp = String(nowMs);
  return {
    timestamp,
    signature: mac(secret, `v1:${timestamp}:${bodyDigest(body)}`),
  };
}

/**
 * Verify a gateway's delivery.
 *
 * Fails closed on every malformed input: a missing header, a timestamp that
 * is not a number, or one outside the window all read as a bad signature.
 */
export function verifyGatewayIngress(
  secret: string,
  headers: Readonly<Record<string, string>>,
  rawBody: Uint8Array,
  nowMs: number,
): boolean {
  const timestamp = headerValue(headers, GATEWAY_TIMESTAMP_HEADER);
  const presented = headerValue(headers, GATEWAY_SIGNATURE_HEADER);
  if (!timestamp || !presented || !/^\d{1,16}$/.test(timestamp)) return false;
  if (Math.abs(nowMs - Number(timestamp)) > SIGNATURE_WINDOW_MS) return false;
  const expected = mac(secret, `v1:${timestamp}:${bodyDigest(rawBody)}`);
  // Compared as digests so the lengths always match and nothing about the
  // presented value leaks through an early return.
  return timingSafeEqual(
    createHash("sha256").update(expected).digest(),
    createHash("sha256").update(presented).digest(),
  );
}

function headerValue(
  headers: Readonly<Record<string, string>>,
  soughtName: string,
): string | undefined {
  let found: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== soughtName) continue;
    // A header repeated by an intermediary is ambiguous; refuse to guess.
    if (found !== undefined) return undefined;
    found = value;
  }
  return found;
}
