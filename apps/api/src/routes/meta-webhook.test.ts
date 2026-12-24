import { describe, expect, test } from "bun:test";
import { app } from "../app.js";

/**
 * With no Meta app configured (the default) the feature is off: the webhook
 * does not exist, the connect routes need a session like any other, and no
 * Meta channel is registered.
 */
describe("Meta channels without a configured app", () => {
  test("the webhook answers 404 to both the handshake and a delivery", async () => {
    if (process.env.META_APP_ID) return;
    const handshake = await app.request(
      "/api/channel-ingress/meta?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1",
    );
    expect(handshake.status).toBe(404);
    const delivery = await app.request("/api/channel-ingress/meta", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
      },
      body: JSON.stringify({ object: "whatsapp_business_account", entry: [] }),
    });
    expect(delivery.status).toBe(404);
  });

  test("the connect routes are not public", async () => {
    for (const [method, path] of [
      ["GET", "/api/channel-accounts/meta/setup"],
      ["POST", "/api/channel-accounts/meta/whatsapp"],
    ] as const) {
      const response = await app.request(path, {
        method,
        body: method === "POST" ? "{}" : undefined,
      });
      expect(response.status).toBe(401);
    }
  });

  test("no Meta adapter is registered", async () => {
    if (process.env.META_APP_ID) return;
    const { channelAdapterRegistry } = await import(
      "../channel-spine/registry.js"
    );
    const { metaChannelModules } = await import(
      "../channel-spine/providers/meta/modules.js"
    );
    expect(metaChannelModules.size).toBe(0);
    for (const channel of ["whatsapp", "messenger", "instagram"] as const) {
      expect(channelAdapterRegistry.has(channel, "meta_cloud")).toBe(false);
    }
  });
});
