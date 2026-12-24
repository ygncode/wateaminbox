import { isChannel } from "@wateaminbox/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import {
  metaApp,
  metaChannelModules,
} from "../channel-spine/providers/meta/modules.js";
import { forbidden, notFound } from "../lib/errors.js";
import { successData } from "../lib/response.js";
import { authMiddleware } from "../middleware/auth.js";
import { getRouteContext } from "../middleware/context.js";
import { tenantMiddleware } from "../middleware/tenant.js";
import {
  connectMetaAccount,
  MetaAccountError,
  metaUnavailable,
  metaWebhookCallbackUrl,
} from "../services/meta-account.service.js";

/**
 * Connecting an account on a Meta channel (WhatsApp Business Platform,
 * Messenger, Instagram) with credentials the operator pastes.
 *
 * Pause, resume, removal and "add contact" are provider-neutral and live on
 * `/channel-accounts/:id`; only what is specific to Meta is here.
 */
export const channelMetaRoutes = new Hono();
channelMetaRoutes.use("/*", authMiddleware);
channelMetaRoutes.use("/*", tenantMiddleware());

export function metaAccountError(c: Context, error: unknown): Response {
  if (error instanceof MetaAccountError) {
    return c.json(
      {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...error.details,
      },
      error.status,
    );
  }
  throw error;
}

/**
 * What an operator needs from this server to finish setting up the Meta app:
 * where webhooks must be sent and which app tokens must come from. Neither
 * is a secret; the verify token and the app secret are never returned.
 */
channelMetaRoutes.get("/setup", async (c) => {
  const { tenantDb, companyId, role } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const unavailable = await metaUnavailable(tenantDb, companyId);
  if (unavailable || !metaApp) return notFound(c, "Channel");
  return successData(c, {
    appId: metaApp.appId,
    webhookCallbackUrl: metaWebhookCallbackUrl(),
    graphApiVersion: metaApp.graphVersion,
    channels: [...metaChannelModules.keys()],
  });
});

const displayNameSchema = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
});
/** Largest connect body accepted; tokens are at most ~1 KB. */
const MAX_CONNECT_BYTES = 16 * 1024;

channelMetaRoutes.post("/:channel", async (c) => {
  const { tenantDb, companyId, role, user } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const channel = c.req.param("channel");
  if (!isChannel(channel)) return notFound(c, "Channel");
  const raw = await c.req.text();
  if (raw.length > MAX_CONNECT_BYTES) {
    return c.json({ error: "Request body is too large" }, 413);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return c.json({ error: "Request body must be JSON" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return c.json({ error: "Request body must be a JSON object" }, 400);
  }
  const { displayName: rawName, ...fields } = body as Record<string, unknown>;
  const name = displayNameSchema.safeParse({
    displayName: rawName === "" ? undefined : rawName,
  });
  if (!name.success) {
    return c.json({ error: "The name must be 1 to 100 characters" }, 400);
  }
  try {
    const account = await connectMetaAccount(
      { tenantDb, companyId, userId: user.id },
      channel,
      fields,
      name.data.displayName,
    );
    return successData(c, account, 201);
  } catch (error) {
    return metaAccountError(c, error);
  }
});
