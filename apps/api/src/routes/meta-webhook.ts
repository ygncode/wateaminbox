import {
  isWellFormedMetaSignature,
  MAX_META_WEBHOOK_BYTES,
  META_SIGNATURE_HEADER,
  type MetaRoutedDelivery,
  type MetaSkippedItem,
  MetaWebhookPayloadError,
  parseMetaWebhook,
  verifyMetaChallenge,
  verifyMetaSignature,
} from "@wateaminbox/adapter-meta";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  metaApp,
  metaChannelModuleForWebhookObject,
} from "../channel-spine/providers/meta/modules.js";
import { createLogger, formatError } from "../lib/logger.js";
import { rateLimitConfig, rateLimitStore } from "../lib/rate-limit-store.js";
import { getClientIp } from "../middleware/rate-limit.js";
import { MetaIngestRequest } from "../services/meta-ingest.service.js";

const logger = createLogger("MetaWebhook");

/**
 * Requests per minute one address may make that fail verification.
 *
 * The global per-address limiter does not apply to this path: every
 * workspace's traffic arrives from the same few Meta addresses, so a busy
 * hour would be answered 429, which Meta counts as failure for the whole
 * app. A good signature is the proof a request is Meta's and is never
 * limited. What is limited is the only thing an outsider can do here: send
 * requests that fail the check.
 */
export const BAD_REQUEST_LIMIT = 60;
const BAD_REQUEST_WINDOW_SECONDS = 60;

/**
 * Count one failed verification against its sender, and refuse when there
 * have been too many. A limiter that cannot answer never blocks: failing
 * closed here would turn a limiter outage into an outage of the check that
 * tells Meta its callback URL is still good.
 */
export interface UnverifiedRequestLimiter {
  enabled: boolean;
  store: {
    increment(
      key: string,
      limit: number,
      windowSeconds: number,
    ): Promise<{ allowed: boolean }>;
  };
}

export async function limitUnverifiedMetaRequest(
  clientIp: string,
  limiter: UnverifiedRequestLimiter = {
    enabled: rateLimitConfig.enabled,
    store: rateLimitStore,
  },
): Promise<void> {
  if (!limiter.enabled) return;
  let allowed = true;
  try {
    allowed = (
      await limiter.store.increment(
        `meta-webhook-unverified:ip:${clientIp}`,
        BAD_REQUEST_LIMIT,
        BAD_REQUEST_WINDOW_SECONDS,
      )
    ).allowed;
  } catch {
    return;
  }
  if (!allowed) {
    throw new HTTPException(429, { message: "Too many requests" });
  }
}

const limitUnverified = (c: Context) =>
  limitUnverifiedMetaRequest(getClientIp(c));

/**
 * The one callback URL of this deployment's Meta app.
 *
 * Meta delivers every connected account's events here - WhatsApp, Messenger
 * and Instagram alike - so unlike `/channel-ingress/:provider/:routeKey`
 * there is no per-account URL to authenticate by. Instead:
 *
 * 1. the app-secret signature over the raw body proves Meta sent it;
 * 2. each part of the delivery names an asset (a phone number ID, a Page
 *    ID), and `channel_external_bindings` - written only by an authenticated
 *    connect - is the single thing that maps that name to a workspace.
 *
 * Whatever cannot be routed is acknowledged and dropped. Meta retries any
 * non-200 answer for hours and then disables the subscription for the whole
 * app, so an asset this deployment no longer serves must not be able to take
 * every other account offline.
 */
export const metaWebhookRoutes = new Hono();

/** The subscription handshake Meta performs when the callback URL is saved. */
metaWebhookRoutes.get("/", async (c) => {
  if (!metaApp) {
    throw new HTTPException(404, { message: "Not Found" });
  }
  const challenge = verifyMetaChallenge(
    {
      mode: c.req.query("hub.mode"),
      verifyToken: c.req.query("hub.verify_token"),
      challenge: c.req.query("hub.challenge"),
    },
    metaApp.verifyToken,
  );
  if (challenge === null) {
    await limitUnverified(c);
    throw new HTTPException(403, { message: "Verification failed" });
  }
  // Echoed as plain text, never as HTML: the value came from the query.
  return c.text(challenge, 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
});

metaWebhookRoutes.post("/", async (c) => {
  if (!metaApp) {
    throw new HTTPException(404, { message: "Not Found" });
  }
  // A request that does not even carry a well-formed signature cannot be
  // Meta's. It is counted before any of its body is read, so an address
  // already over its limit costs nothing more than this check. A request
  // with a well-formed signature is never refused here: it may be genuine,
  // and only the HMAC over its body can tell.
  const signature = c.req.header(META_SIGNATURE_HEADER);
  const unsigned = !isWellFormedMetaSignature(signature);
  if (unsigned) await limitUnverified(c);
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_META_WEBHOOK_BYTES
  ) {
    if (!unsigned) await limitUnverified(c);
    throw new HTTPException(413, { message: "Webhook body is too large" });
  }
  if (unsigned) {
    throw new HTTPException(401, { message: "Webhook verification failed" });
  }
  const rawBody = new Uint8Array(await c.req.arrayBuffer());
  if (rawBody.byteLength === 0 || rawBody.byteLength > MAX_META_WEBHOOK_BYTES) {
    await limitUnverified(c);
    throw new HTTPException(413, { message: "Webhook body is invalid" });
  }
  // Before anything in the body is read.
  if (!verifyMetaSignature(rawBody, signature, metaApp.appSecret)) {
    await limitUnverified(c);
    throw new HTTPException(401, { message: "Webhook verification failed" });
  }

  const request = new MetaIngestRequest(new Date().toISOString());
  const skipEnvelope = (skipped: MetaSkippedItem) =>
    request.skip("envelope", skipped);
  let envelope;
  try {
    envelope = parseMetaWebhook(rawBody, skipEnvelope);
  } catch (error) {
    if (!(error instanceof MetaWebhookPayloadError)) throw error;
    // Authentic but unreadable. Meta would only send the same bytes again.
    logger.warn({ err: formatError(error) }, "Meta webhook delivery dropped");
    return c.json({ ok: true });
  }
  const module = metaChannelModuleForWebhookObject(envelope.object);
  if (!module) {
    // A product this deployment has no channel for (or not yet).
    logger.warn(
      {
        object: envelope.object.slice(0, 64),
        entries: envelope.entries.length,
      },
      "Meta webhook delivery for an unserved product dropped",
    );
    return c.json({ ok: true });
  }

  let undelivered = false;
  for (const entry of envelope.entries) {
    let deliveries: MetaRoutedDelivery[];
    try {
      deliveries = module.adapter.splitEntry(entry, (skipped) =>
        request.skip(module.channel, skipped),
      );
    } catch (error) {
      logger.warn(
        { err: formatError(error), channel: module.channel },
        "Meta webhook entry could not be read",
      );
      request.skip(module.channel, { item: "entry", reason: "unreadable" });
      continue;
    }
    for (const delivery of deliveries) {
      // One account's failure must not cost the others their events;
      // `deliver` does not throw.
      if ((await request.deliver(module, delivery)) === "retry") {
        undelivered = true;
      }
    }
  }
  request.report();
  // Only for a fault that passes (the database is unreachable, an account
  // is half-way through connecting): Meta then sends the whole delivery
  // again, and what was stored is deduplicated. Anything that would fail the
  // same way next time was logged and dropped instead, because Meta
  // disables a subscription that keeps failing.
  if (undelivered) {
    throw new HTTPException(503, { message: "Webhook could not be stored" });
  }
  return c.json({ ok: true });
});
