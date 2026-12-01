import type {
  CapabilityContext,
  ChannelActionIntent,
  ChannelAdapter,
  OutboundMessageIntent,
  ProviderActionResult,
  ProviderIngress,
  ProviderSendResult,
  ResolvedCapabilities,
} from "@wateaminbox/shared";
import type { LineOutboundTransport } from "./transport.js";

/**
 * A personal LINE account, as one provider of the channel-neutral spine.
 *
 * There is no HTTP ingress: LINE is reached over its client protocol by a
 * session this process holds, so `verifyAndNormalizeIngress` has nothing to
 * verify. Events are produced by that session instead, already normalized.
 */
export interface LinePersonalAdapterDependencies {
  outboundTransport?: LineOutboundTransport;
}

/**
 * Actions the protocol has and this adapter does not send yet.
 *
 * Deleting for everyone (`unsendMessage`), editing and reactions all exist in
 * the client API, but none has been exercised against LINE, and an unverified
 * mutation on a personal account is not something to guess at.
 */
const LINE_UNSUPPORTED_ACTIONS: ReadonlySet<string> = new Set([
  "delete",
  "edit",
  "reaction",
]);

export class LinePersonalAdapter implements ChannelAdapter {
  readonly channel = "line" as const;
  readonly provider = "line_personal" as const;

  readonly #outboundTransport?: LineOutboundTransport;

  constructor(dependencies: LinePersonalAdapterDependencies = {}) {
    this.#outboundTransport = dependencies.outboundTransport;
  }

  async verifyAndNormalizeIngress(_input: ProviderIngress): Promise<never> {
    // A line_personal account has no webhook and no route key: nothing can
    // POST here, and there is no body to authenticate. Saying so loudly beats
    // returning an empty list, which would read as "the update was empty".
    // `never` satisfies the contract's return type while making it obvious at
    // every call site that nothing can arrive this way.
    throw new Error("line_personal_has_no_http_ingress");
  }

  async resolveCapabilities(
    _context: CapabilityContext,
  ): Promise<ResolvedCapabilities> {
    return linePersonalCapabilities();
  }

  async send(intent: OutboundMessageIntent): Promise<ProviderSendResult> {
    if (!this.#outboundTransport) {
      return { outcome: "permanent_failure", errorCode: "adapter_not_wired" };
    }
    return this.#outboundTransport.send(intent);
  }

  async perform(action: ChannelActionIntent): Promise<ProviderActionResult> {
    if (
      action.operation === "endpoint.block" ||
      action.operation === "endpoint.unblock"
    ) {
      // A personal LINE account can block someone in the app, but nothing in
      // the client protocol exposes that to another device. The workspace's
      // own suppression is the only lever, and the application always applies
      // it, so this answers "not from here" rather than pretending.
      return {
        outcome: "unsupported",
        errorCode: "line_block_unsupported",
      };
    }
    if (LINE_UNSUPPORTED_ACTIONS.has(action.operation)) {
      // Answering "not supported" is a statement about this adapter, and it
      // stays true whether or not a transport is wired. Reporting
      // "adapter_not_wired" here would blame the deployment for a feature
      // that does not exist.
      return {
        outcome: "unsupported",
        errorCode: "line_action_unsupported",
      };
    }
    if (!this.#outboundTransport) {
      return { outcome: "permanent_failure", errorCode: "adapter_not_wired" };
    }
    return this.#outboundTransport.perform(action);
  }
}

/**
 * What v1 actually does: text and images, both directions, in 1:1 chats and
 * groups, plus the account's existing history.
 *
 * Every flag set to false is a feature the protocol has and this adapter has
 * not implemented (or not verified), not a feature LINE lacks.
 */
export function linePersonalCapabilities(): ResolvedCapabilities {
  return {
    typing: false,
    readReceipts: false,
    reactions: false,
    messageEditing: false,
    messageDeletion: false,
    templates: false,
    groups: true,
    multipleRecipients: false,
    outboundInitiation: true,
    scheduledMessages: false,
    messageTypes: [
      { type: "text", enabled: true, maxTextLength: 5_000 },
      {
        type: "image",
        enabled: true,
        attachment: {
          maxBytes: 10 * 1024 * 1024,
          maxCount: 1,
          acceptedContentTypes: [
            "image/jpeg",
            "image/png",
            "image/gif",
            "image/webp",
          ],
        },
      },
    ],
    actions: {
      reply: true,
      quote: true,
      forward: false,
      retry: true,
      starLocally: true,
      deleteLocally: true,
      deleteForEveryone: false,
      groupMentions: false,
      remoteHistory: true,
    },
    attachment: {
      enabled: true,
      maxBytes: 10 * 1024 * 1024,
      maxCount: 1,
      acceptedContentTypes: [
        "image/jpeg",
        "image/png",
        "image/gif",
        "image/webp",
      ],
    },
    blocking: {
      provider: false,
      providerStopsInbound: false,
      reportsRemoteBlock: false,
    },
    inboundVolumeClass: "chat",
    constraints: {
      // The account is one device among the phone's own; the session lives in
      // exactly one API replica and is claimed with a lease.
      singleSessionOwner: true,
      unofficialClientProtocol: true,
      historyImport: "last-50-per-chat",
      // Nothing in the client protocol reports a delivery receipt back to
      // this device, so a send is "accepted", never "delivered".
      deliveryReceipts: false,
    },
    unavailableReasons: {
      typing: {
        code: "line_typing_not_implemented",
        message: "Typing indicators are not sent by this adapter yet",
      },
      readReceipts: {
        code: "line_read_receipts_not_implemented",
        message: "Read receipts are not reported by this adapter yet",
      },
      reactions: {
        code: "line_reactions_not_implemented",
        message: "Reactions are not supported by this adapter yet",
      },
      messageEditing: {
        code: "line_editing_not_implemented",
        message: "Editing is not supported by this adapter yet",
      },
      messageDeletion: {
        code: "line_deletion_not_implemented",
        message: "Deleting a message is not supported by this adapter yet",
      },
      templates: {
        code: "line_templates_unsupported",
        message: "Personal LINE accounts do not use message templates",
      },
      multipleRecipients: {
        code: "one_chat_per_send",
        message: "Each LINE send targets one chat",
      },
      scheduledMessages: {
        code: "line_scheduling_not_implemented",
        message: "Scheduling is not supported by this adapter yet",
      },
    },
    version: "line-personal:v1",
  };
}
