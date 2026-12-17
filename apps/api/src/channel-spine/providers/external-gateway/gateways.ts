import type { Channel } from "@wateaminbox/shared";
import { env } from "../../../lib/env.js";
import { ExternalGatewayAdapter } from "./adapter.js";
import { ChannelGatewayClient } from "./client.js";
import {
  type ChannelGatewayConfig,
  MIN_GATEWAY_SECRET_LENGTH,
  parseChannelGateways,
} from "./config.js";
import { externalGatewayPorts } from "./ports.js";

/** One configured gateway, ready to use. */
export interface ChannelGateway {
  config: ChannelGatewayConfig;
  client: ChannelGatewayClient;
  adapter: ExternalGatewayAdapter;
}

/**
 * The gateways this deployment is configured with, by channel.
 *
 * Built once at startup. A deployment that configures none (the default, and
 * every self-hosted install that has not opted in) gets an empty map and no
 * behaviour change anywhere.
 */
export const channelGateways: ReadonlyMap<Channel, ChannelGateway> =
  buildChannelGateways();

function buildChannelGateways(): Map<Channel, ChannelGateway> {
  const gateways = new Map<Channel, ChannelGateway>();
  const configs = parseChannelGateways(env.CHANNEL_GATEWAYS);
  if (configs.size === 0) return gateways;
  // Refused at startup rather than at first use: with a missing or short
  // secret every request to the gateway would be rejected, and every event
  // from it could be forged by anyone who can reach this API.
  if (env.CHANNEL_GATEWAY_SECRET.length < MIN_GATEWAY_SECRET_LENGTH) {
    throw new Error(
      `CHANNEL_GATEWAY_SECRET must be at least ${MIN_GATEWAY_SECRET_LENGTH} characters when CHANNEL_GATEWAYS is set`,
    );
  }
  for (const config of configs.values()) {
    const client = new ChannelGatewayClient(
      config.baseUrl,
      env.CHANNEL_GATEWAY_SECRET,
    );
    gateways.set(config.channel, {
      config,
      client,
      adapter: new ExternalGatewayAdapter(
        config.channel,
        client,
        externalGatewayPorts,
      ),
    });
  }
  return gateways;
}

export function channelGatewayFor(channel: string): ChannelGateway | undefined {
  return channelGateways.get(channel as Channel);
}
