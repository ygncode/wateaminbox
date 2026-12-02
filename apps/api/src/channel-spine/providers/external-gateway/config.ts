import { type Channel, isChannel } from "@wateaminbox/shared";

/** One out-of-process gateway and the channel it serves. */
export interface ChannelGatewayConfig {
  channel: Channel;
  baseUrl: string;
}

/** The shortest shared secret a gateway may be signed with. */
export const MIN_GATEWAY_SECRET_LENGTH = 32;

/**
 * Parse `CHANNEL_GATEWAYS`: comma-separated `channel=baseUrl` pairs.
 *
 * A malformed entry throws rather than being skipped. A gateway that silently
 * fails to register looks, from the product, exactly like a channel that was
 * never offered, and that is a much harder fault to find than a process that
 * refuses to start and says why.
 */
export function parseChannelGateways(
  serialized: string,
): Map<Channel, ChannelGatewayConfig> {
  const gateways = new Map<Channel, ChannelGatewayConfig>();
  for (const entry of serialized.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf("=");
    const channel = separator > 0 ? trimmed.slice(0, separator).trim() : "";
    const rawUrl = separator > 0 ? trimmed.slice(separator + 1).trim() : "";
    if (!isChannel(channel)) {
      throw new Error(`CHANNEL_GATEWAYS names an unknown channel: ${channel}`);
    }
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error(`CHANNEL_GATEWAYS has an invalid URL for ${channel}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`CHANNEL_GATEWAYS URL for ${channel} must be http(s)`);
    }
    if (gateways.has(channel)) {
      throw new Error(`CHANNEL_GATEWAYS configures ${channel} twice`);
    }
    gateways.set(channel, {
      channel,
      baseUrl: url.toString().replace(/\/$/, ""),
    });
  }
  return gateways;
}

/** The `external_scope_id` every account on a channel's gateway carries. */
export function gatewayAccountScope(channel: Channel): string {
  return `gateway:${channel}`;
}
