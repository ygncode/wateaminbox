import type { ResolvedCapabilities } from "@wateaminbox/shared";
import { ExternalGatewayAdapter } from "./adapter";
import { ChannelGatewayClient } from "./client";

/**
 * A capability document as a gateway would serve it.
 *
 * It claims it can block customers, which no gateway is allowed to: the
 * adapter must strip that, and the tests check that it does.
 */
export const gatewayCapabilitiesFixture = {
  typing: false,
  readReceipts: false,
  reactions: false,
  messageEditing: false,
  messageDeletion: false,
  templates: false,
  groups: true,
  multipleRecipients: false,
  outboundInitiation: false,
  scheduledMessages: false,
  messageTypes: [{ type: "text", enabled: true, maxTextLength: 10_000 }],
  actions: {
    reply: true,
    quote: true,
    forward: false,
    retry: true,
    starLocally: true,
    deleteLocally: true,
    deleteForEveryone: false,
    groupMentions: false,
    remoteHistory: false,
  },
  attachment: { enabled: true, maxCount: 1 },
  // A gateway claiming it can block must not be believed.
  blocking: {
    provider: true,
    providerStopsInbound: true,
    reportsRemoteBlock: false,
  },
  inboundVolumeClass: "chat",
  constraints: {},
  unavailableReasons: Object.fromEntries(
    [
      "typing",
      "readReceipts",
      "reactions",
      "messageEditing",
      "messageDeletion",
      "templates",
      "multipleRecipients",
      "outboundInitiation",
      "scheduledMessages",
    ].map((flag) => [flag, { code: `${flag}_off`, message: "off" }]),
  ),
  version: "test-gateway:v1",
} as unknown as ResolvedCapabilities;

/**
 * A gateway adapter with nothing behind it, for the conformance suite: its
 * gateway serves capabilities and nothing else, and no conversation resolves.
 */
export function unwiredGatewayAdapter(): ExternalGatewayAdapter {
  const client = new ChannelGatewayClient(
    "http://gateway.test",
    "an-api-secret-that-is-long-enough-000",
    async (input) =>
      new URL(input).pathname === "/v1/capabilities"
        ? Response.json(gatewayCapabilitiesFixture)
        : new Response("not wired", { status: 404 }),
  );
  return new ExternalGatewayAdapter("line", client, {
    resolveIngressSecret: async () => null,
    isCredentialUnavailable: () => false,
    resolveSendTarget: async () => null,
    resolveAttachment: async () => {
      throw new Error("not wired");
    },
  });
}
