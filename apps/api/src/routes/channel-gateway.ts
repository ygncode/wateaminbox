import { isChannel } from "@wateaminbox/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { forbidden, notFound } from "../lib/errors.js";
import { successData } from "../lib/response.js";
import { zValidator } from "../lib/validator.js";
import { authMiddleware } from "../middleware/auth.js";
import { getRouteContext } from "../middleware/context.js";
import { tenantMiddleware } from "../middleware/tenant.js";
import {
  ChannelGatewayError,
  cancelGatewayPairing,
  pollGatewayPairing,
  startGatewayPairing,
  submitGatewayPairingInput,
} from "../services/channel-gateway.service.js";

/**
 * Pairing an account on a channel served by a gateway.
 *
 * A gateway channel is linked the way a phone is: the operator is shown a
 * code, scans it (or types one), and the account connects. The screen starts
 * a pairing and then polls it; the poll that first sees the pairing complete
 * is the one that creates the account.
 */
export const channelGatewayRoutes = new Hono();
channelGatewayRoutes.use("/*", authMiddleware);
channelGatewayRoutes.use("/*", tenantMiddleware());

const PAIRING_ID = /^[a-f0-9]{32}$/;

function gatewayError(c: Context, error: unknown): Response {
  if (error instanceof ChannelGatewayError) {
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

const startPairingSchema = z.object({
  // Set to link an existing account again after its session ended.
  accountId: z.string().uuid().optional(),
});

channelGatewayRoutes.post(
  "/:channel/pairings",
  zValidator("json", startPairingSchema),
  async (c) => {
    const { tenantDb, companyId, role, user } = getRouteContext(c);
    if (role === "member") return forbidden(c);
    const channel = c.req.param("channel");
    if (!isChannel(channel)) return notFound(c, "Channel");
    try {
      const pairing = await startGatewayPairing(
        { tenantDb, companyId, userId: user.id },
        channel,
        c.req.valid("json").accountId,
      );
      return successData(c, pairing, 201);
    } catch (error) {
      return gatewayError(c, error);
    }
  },
);

channelGatewayRoutes.get("/:channel/pairings/:pairingId", async (c) => {
  const { tenantDb, companyId, role, user } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const channel = c.req.param("channel");
  const pairingId = c.req.param("pairingId");
  if (!isChannel(channel) || !PAIRING_ID.test(pairingId)) {
    return notFound(c, "Pairing");
  }
  try {
    const view = await pollGatewayPairing(
      { tenantDb, companyId, userId: user.id },
      channel,
      pairingId,
    );
    // A pairing code is a login secret for the account being linked.
    c.header("Cache-Control", "no-store");
    return successData(c, view);
  } catch (error) {
    return gatewayError(c, error);
  }
});

const pairingInputSchema = z.object({
  // A password of the account being linked. Bounded, never logged.
  value: z.string().min(1).max(1024),
});

channelGatewayRoutes.post(
  "/:channel/pairings/:pairingId/input",
  zValidator("json", pairingInputSchema),
  async (c) => {
    const { tenantDb, companyId, role, user } = getRouteContext(c);
    if (role === "member") return forbidden(c);
    const channel = c.req.param("channel");
    const pairingId = c.req.param("pairingId");
    if (!isChannel(channel) || !PAIRING_ID.test(pairingId)) {
      return notFound(c, "Pairing");
    }
    c.header("Cache-Control", "no-store");
    try {
      await submitGatewayPairingInput(
        { tenantDb, companyId, userId: user.id },
        channel,
        pairingId,
        c.req.valid("json").value,
      );
      return c.json({ success: true });
    } catch (error) {
      return gatewayError(c, error);
    }
  },
);

channelGatewayRoutes.delete("/:channel/pairings/:pairingId", async (c) => {
  const { tenantDb, companyId, role, user } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const channel = c.req.param("channel");
  const pairingId = c.req.param("pairingId");
  if (!isChannel(channel) || !PAIRING_ID.test(pairingId)) {
    return notFound(c, "Pairing");
  }
  try {
    await cancelGatewayPairing(
      { tenantDb, companyId, userId: user.id },
      channel,
      pairingId,
    );
    return c.json({ success: true });
  } catch (error) {
    return gatewayError(c, error);
  }
});
