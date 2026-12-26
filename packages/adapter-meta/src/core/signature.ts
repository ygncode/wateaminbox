import { createHmac, timingSafeEqual } from "node:crypto";

/** The header Meta signs every webhook delivery with. */
export const META_SIGNATURE_HEADER = "x-hub-signature-256";

export class MetaIngressVerificationError extends Error {
  constructor() {
    super("Meta webhook verification failed");
    this.name = "MetaIngressVerificationError";
  }
}

const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/i;

/**
 * Whether a signature header has the shape Meta sends, whatever it signs.
 * A request without one cannot be Meta's, which a host can know before it
 * reads the body.
 */
export function isWellFormedMetaSignature(
  signatureHeader: string | null | undefined,
): signatureHeader is string {
  return (
    typeof signatureHeader === "string" &&
    SIGNATURE_PATTERN.test(signatureHeader.trim())
  );
}

/**
 * Verify `X-Hub-Signature-256` over the exact bytes Meta sent.
 *
 * The signature is an HMAC-SHA256 of the raw body keyed with the app secret.
 * It must be checked before the body is parsed: the payload names the asset
 * it is about, and nothing in it may be believed until the app secret says
 * Meta wrote it.
 */
export function verifyMetaSignature(
  rawBody: Uint8Array,
  signatureHeader: string | null | undefined,
  appSecret: string | null | undefined,
): boolean {
  if (!appSecret || !signatureHeader) return false;
  const match = SIGNATURE_PATTERN.exec(signatureHeader.trim());
  if (!match) return false;
  const presented = Buffer.from(match[1]!, "hex");
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  return (
    presented.length === expected.length && timingSafeEqual(presented, expected)
  );
}

/** Sign a body the way Meta does. For tests and local tooling. */
export function signMetaPayload(
  rawBody: Uint8Array | string,
  appSecret: string,
): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}

/**
 * Answer Meta's subscription handshake.
 *
 * Meta calls the callback URL with `hub.mode=subscribe`, the verify token the
 * operator typed into the app dashboard, and a challenge to echo. Returns the
 * challenge to send back, or null when the request is not a valid handshake.
 */
export function verifyMetaChallenge(
  query: {
    mode?: string | null;
    verifyToken?: string | null;
    challenge?: string | null;
  },
  expectedVerifyToken: string | null | undefined,
): string | null {
  if (!expectedVerifyToken || query.mode !== "subscribe") return null;
  if (!query.verifyToken || !query.challenge) return null;
  if (query.challenge.length > 256) return null;
  // Compared as digests so the comparison takes the same time whatever the
  // lengths are.
  const expected = createHmac("sha256", "meta-verify-token")
    .update(expectedVerifyToken)
    .digest();
  const presented = createHmac("sha256", "meta-verify-token")
    .update(query.verifyToken)
    .digest();
  return timingSafeEqual(expected, presented) ? query.challenge : null;
}

/** Read one header whatever its case; ambiguous duplicates read as absent. */
export function metaHeaderValue(
  headers: Readonly<Record<string, string>>,
  soughtName: string,
): string | undefined {
  const matches = Object.entries(headers).filter(
    ([name]) => name.toLowerCase() === soughtName,
  );
  return matches.length === 1 ? matches[0]?.[1] : undefined;
}
