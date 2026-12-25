import {
  MAX_META_WEBHOOK_BYTES,
  META_SIGNATURE_HEADER,
  type MetaRoutedDelivery,
  MetaWebhookPayloadError,
  parseMetaWebhook,
  verifyMetaChallenge,
  verifyMetaSignature,
} from "@wateaminbox/adapter-meta";
import { db } from "@wateaminbox/database";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { applyNormalizedChannelEvent } from "../channel-spine/application/event-processor.js";
import type { MetaChannelModule } from "../channel-spine/providers/meta/module.js";
import {
  metaApp,
  metaChannelModuleForWebhookObject,
} from "../channel-spine/providers/meta/modules.js";
import { createLogger, formatError } from "../lib/logger.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "../services/channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "../services/channel-spine-readiness.service.js";
import { META_PROVIDER } from "../services/meta-account.service.js";
import { getTenantConnection } from "../services/tenant.service.js";

const logger = createLogger("MetaWebhook");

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
metaWebhookRoutes.get("/", (c) => {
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
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_META_WEBHOOK_BYTES
  ) {
    throw new HTTPException(413, { message: "Webhook body is too large" });
  }
  const rawBody = new Uint8Array(await c.req.arrayBuffer());
  if (rawBody.byteLength === 0 || rawBody.byteLength > MAX_META_WEBHOOK_BYTES) {
    throw new HTTPException(413, { message: "Webhook body is invalid" });
  }
  // Before anything in the body is read.
  if (
    !verifyMetaSignature(
      rawBody,
      c.req.header(META_SIGNATURE_HEADER),
      metaApp.appSecret,
    )
  ) {
    throw new HTTPException(401, { message: "Webhook verification failed" });
  }

  let envelope;
  try {
    envelope = parseMetaWebhook(rawBody);
  } catch (error) {
    if (!(error instanceof MetaWebhookPayloadError)) throw error;
    // Authentic but unreadable. Meta would only send the same bytes again.
    logger.warn({ err: formatError(error) }, "Meta webhook delivery dropped");
    return c.json({ ok: true });
  }
  const module = metaChannelModuleForWebhookObject(envelope.object);
  if (!module) return c.json({ ok: true });

  const receivedAt = new Date().toISOString();
  let undelivered = false;
  for (const entry of envelope.entries) {
    let deliveries: MetaRoutedDelivery[];
    try {
      deliveries = module.adapter.splitEntry(entry);
    } catch (error) {
      logger.warn(
        { err: formatError(error), channel: module.channel },
        "Meta webhook entry could not be read",
      );
      continue;
    }
    for (const delivery of deliveries) {
      try {
        if (!(await deliver(module, delivery, receivedAt))) undelivered = true;
      } catch (error) {
        // One account's failure must not cost the others their events.
        undelivered = true;
        logger.error(
          { err: formatError(error), channel: module.channel },
          "Meta webhook delivery failed",
        );
      }
    }
  }
  // Only when something was neither applied nor durably queued: Meta then
  // sends the whole delivery again, and what was applied is deduplicated.
  if (undelivered) {
    throw new HTTPException(503, { message: "Webhook could not be stored" });
  }
  return c.json({ ok: true });
});

/**
 * Hand one account's share of a delivery to the event processor.
 *
 * Returns false only when an event could not even be recorded for retry.
 */
async function deliver(
  module: MetaChannelModule,
  delivery: MetaRoutedDelivery,
  receivedAt: string,
): Promise<boolean> {
  const binding = await db
    .selectFrom("channel_external_bindings")
    .select(["company_id", "channel_account_id"])
    .where("provider", "=", META_PROVIDER)
    .where("channel", "=", module.channel)
    .where("external_account_id", "=", delivery.externalAccountId)
    .where("state", "=", "active")
    .executeTakeFirst();
  // An asset nobody here has connected, or one that is paused. Dropped.
  if (!binding) return true;

  const authority = await getChannelSpineWorkspaceAuthority(binding.company_id);
  if (
    authority.writeAuthority !== "neutral" ||
    !isChannelProviderEnabled(authority, META_PROVIDER)
  ) {
    return true;
  }
  const tenantDb = getTenantConnection(binding.company_id);
  // Not ready is a state that passes; let Meta send it again.
  if (!(await isChannelSpineTenantReady(tenantDb, binding.company_id))) {
    return false;
  }
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select([
      "id",
      "channel",
      "provider",
      "status",
      "archived_at",
      "external_account_id",
    ])
    .where("id", "=", binding.channel_account_id)
    .executeTakeFirst();
  // The binding is the route; the account row must agree with it in every
  // respect before a single event is written to this workspace.
  if (
    !account ||
    account.archived_at ||
    account.status !== "connected" ||
    account.provider !== META_PROVIDER ||
    account.channel !== module.channel ||
    account.external_account_id !== delivery.externalAccountId
  ) {
    return true;
  }

  const context = {
    companyId: binding.company_id,
    channelAccountId: account.id,
    receivedAt,
  };
  let events: NormalizedChannelEvent[];
  try {
    events = await module.adapter.normalizeDelivery(delivery, context);
  } catch (error) {
    logger.warn(
      {
        err: formatError(error),
        companyId: binding.company_id,
        channel: module.channel,
      },
      "Meta webhook delivery could not be normalized",
    );
    return true;
  }

  let stored = true;
  for (const event of events) {
    try {
      await applyNormalizedChannelEvent(tenantDb, event);
    } catch (error) {
      // The processor reserves the event before applying it, so a failure
      // usually leaves it queued for its own retry (a status that arrived
      // before the send was recorded, say). That is as good as stored.
      const queued = await tenantDb
        .selectFrom("channel_event_inbox")
        .select("status")
        .where("channel_account_id", "=", account.id)
        .where("external_event_scope", "=", event.provider)
        .where("external_event_id", "=", event.eventId)
        .executeTakeFirst()
        .catch(() => undefined);
      if (!queued) {
        stored = false;
        logger.error(
          {
            err: formatError(error),
            companyId: binding.company_id,
            eventId: event.eventId,
          },
          "Meta webhook event could not be stored",
        );
      }
    }
  }
  if (stored) {
    await module.reserveDeliveryFollowUp?.(tenantDb, delivery, context);
  }
  return stored;
}
