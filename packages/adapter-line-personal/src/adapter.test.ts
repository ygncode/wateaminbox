import { describe, expect, test } from "bun:test";
import {
  CHANNEL_ACTION_OPERATIONS,
  type ChannelActionIntent,
  type ChannelCapabilities,
  isChannel,
  isChannelProvider,
  type OutboundMessageIntent,
  type ProviderActionResult,
  type ProviderSendResult,
} from "@wateaminbox/shared";
import { LinePersonalAdapter, linePersonalCapabilities } from "./adapter";
import { LINE_PERSONAL_CHANNEL, LINE_PERSONAL_PROVIDER } from "./normalize";
import type { LineOutboundTransport } from "./transport";

const CAPABILITY_FLAGS = [
  "typing",
  "readReceipts",
  "reactions",
  "messageEditing",
  "messageDeletion",
  "templates",
  "groups",
  "multipleRecipients",
  "outboundInitiation",
  "scheduledMessages",
] as const satisfies readonly (keyof ChannelCapabilities)[];

const context = {
  companyId: "company-1",
  channelAccountId: "account-1",
  now: "2026-12-01T10:00:00.000Z",
};

const intent: OutboundMessageIntent = {
  id: "intent-1",
  companyId: "company-1",
  channelAccountId: "account-1",
  conversationId: "conversation-1",
  operation: "send",
  idempotencyKey: "key-1",
  requestFingerprint: "fingerprint-1",
  normalizedPayload: { messageType: "text", textContent: "hi" },
  attemptKey: "intent-1:1",
};

function action(operation: string): ChannelActionIntent {
  return {
    companyId: "company-1",
    channelAccountId: "account-1",
    conversationId: "conversation-1",
    operation,
    idempotencyKey: "key-1",
    payload: {},
  };
}

function recordingTransport(
  results: { send?: ProviderSendResult; perform?: ProviderActionResult } = {},
) {
  const sends: OutboundMessageIntent[] = [];
  const actions: ChannelActionIntent[] = [];
  const transport: LineOutboundTransport = {
    send: async (sent) => {
      sends.push(sent);
      return (
        results.send ?? { outcome: "confirmed", externalMessageId: "9001" }
      );
    },
    perform: async (performed) => {
      actions.push(performed);
      return (
        results.perform ?? {
          outcome: "unsupported",
          errorCode: "line_action_unsupported",
        }
      );
    },
  };
  return { transport, sends, actions };
}

describe("LINE personal adapter identity", () => {
  test("is the line channel under its own provider", () => {
    const adapter = new LinePersonalAdapter();
    expect(adapter.channel).toBe("line");
    expect(adapter.provider).toBe("line_personal");
    expect(adapter.channel).toBe(LINE_PERSONAL_CHANNEL);
    expect(adapter.provider).toBe(LINE_PERSONAL_PROVIDER);
    // The registry refuses anything the shared lists do not name.
    expect(isChannel(adapter.channel)).toBe(true);
    expect(isChannelProvider(adapter.provider)).toBe(true);
  });

  test("has no HTTP ingress, and says so instead of answering empty", async () => {
    const adapter = new LinePersonalAdapter();
    await expect(
      adapter.verifyAndNormalizeIngress({
        rawBody: new TextEncoder().encode("{}"),
        headers: {},
        receivedAt: "2026-12-01T10:00:00.000Z",
        trustedContext: {
          companyId: "company-1",
          channelAccountId: "account-1",
        },
      }),
    ).rejects.toThrow("line_personal_has_no_http_ingress");
  });
});

describe("LINE personal capabilities", () => {
  test("the adapter resolves the declared set", async () => {
    const adapter = new LinePersonalAdapter();
    expect(await adapter.resolveCapabilities(context)).toEqual(
      linePersonalCapabilities(),
    );
  });

  test("v1 composes text and images, and nothing else", () => {
    const capabilities = linePersonalCapabilities();
    expect(
      capabilities.messageTypes
        .filter((descriptor) => descriptor.enabled)
        .map((descriptor) => descriptor.type),
    ).toEqual(["text", "image"]);
    expect(capabilities.attachment.enabled).toBe(true);
    expect(capabilities.attachment.maxCount).toBe(1);
    for (const contentType of capabilities.attachment.acceptedContentTypes ??
      []) {
      expect(contentType).toStartWith("image/");
    }
    expect(capabilities.groups).toBe(true);
  });

  test("older history can be requested from the provider", () => {
    // The web loads older messages only when this is set.
    expect(linePersonalCapabilities().actions.remoteHistory).toBe(true);
  });

  test("what perform cannot do is not offered", () => {
    const capabilities = linePersonalCapabilities();
    expect(capabilities.messageEditing).toBe(false);
    expect(capabilities.messageDeletion).toBe(false);
    expect(capabilities.reactions).toBe(false);
    expect(capabilities.actions.deleteForEveryone).toBe(false);
    expect(capabilities.blocking).toEqual({
      provider: false,
      providerStopsInbound: false,
      reportsRemoteBlock: false,
    });
  });

  test("every capability that is off explains why", () => {
    const capabilities = linePersonalCapabilities();
    expect(capabilities.version).toBe("line-personal:v1");
    expect(capabilities.inboundVolumeClass).toBe("chat");
    for (const flag of CAPABILITY_FLAGS) {
      expect(typeof capabilities[flag]).toBe("boolean");
      if (capabilities[flag]) continue;
      const reason = capabilities.unavailableReasons[flag];
      expect(reason?.code, flag).toBeTruthy();
      expect(reason?.message, flag).toBeTruthy();
    }
  });

  test("each call answers a fresh object", () => {
    const first = linePersonalCapabilities();
    first.messageTypes.length = 0;
    first.actions.remoteHistory = false;
    const second = linePersonalCapabilities();
    expect(second.messageTypes).toHaveLength(2);
    expect(second.actions.remoteHistory).toBe(true);
  });
});

describe("LINE personal adapter sending", () => {
  test("without a transport a send fails for good", async () => {
    expect(await new LinePersonalAdapter().send(intent)).toEqual({
      outcome: "permanent_failure",
      errorCode: "adapter_not_wired",
    });
  });

  test("a send is the transport's to decide", async () => {
    const { transport, sends } = recordingTransport({
      send: {
        outcome: "uncertain",
        errorCode: "line_send_outcome_unknown",
      },
    });
    const adapter = new LinePersonalAdapter({ outboundTransport: transport });
    expect(await adapter.send(intent)).toEqual({
      outcome: "uncertain",
      errorCode: "line_send_outcome_unknown",
    });
    expect(sends).toEqual([intent]);
  });
});

describe("LINE personal adapter actions", () => {
  test("blocking is unsupported, wired or not, and never reaches the transport", async () => {
    const { transport, actions } = recordingTransport();
    for (const adapter of [
      new LinePersonalAdapter(),
      new LinePersonalAdapter({ outboundTransport: transport }),
    ]) {
      for (const operation of ["endpoint.block", "endpoint.unblock"]) {
        expect(await adapter.perform(action(operation))).toEqual({
          outcome: "unsupported",
          errorCode: "line_block_unsupported",
        });
      }
    }
    expect(actions).toEqual([]);
  });

  test("deleting, editing and reacting are unsupported, wired or not", async () => {
    // "Not supported" is a statement about this adapter. It must not turn
    // into "adapter_not_wired", which would blame the deployment for a
    // feature that does not exist.
    const { transport, actions } = recordingTransport({
      perform: { outcome: "confirmed" },
    });
    for (const adapter of [
      new LinePersonalAdapter(),
      new LinePersonalAdapter({ outboundTransport: transport }),
    ]) {
      for (const operation of ["delete", "edit", "reaction"]) {
        expect(await adapter.perform(action(operation))).toEqual({
          outcome: "unsupported",
          errorCode: "line_action_unsupported",
        });
      }
    }
    expect(actions).toEqual([]);
  });

  test("no known operation is ever confirmed in v1", async () => {
    const { transport } = recordingTransport();
    const adapter = new LinePersonalAdapter({ outboundTransport: transport });
    for (const operation of CHANNEL_ACTION_OPERATIONS) {
      const result = await adapter.perform(action(operation));
      expect(result.outcome, operation).toBe("unsupported");
    }
  });

  test("an operation this adapter does not name is the transport's to answer", async () => {
    const { transport, actions } = recordingTransport();
    const wired = new LinePersonalAdapter({ outboundTransport: transport });
    expect(await wired.perform(action("pin"))).toEqual({
      outcome: "unsupported",
      errorCode: "line_action_unsupported",
    });
    expect(actions.map((performed) => performed.operation)).toEqual(["pin"]);
    expect(await new LinePersonalAdapter().perform(action("pin"))).toEqual({
      outcome: "permanent_failure",
      errorCode: "adapter_not_wired",
    });
  });
});
