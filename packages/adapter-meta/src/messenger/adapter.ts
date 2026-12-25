import type {
  CapabilityContext,
  NormalizedChannelEvent,
  ResolvedCapabilities,
} from "@wateaminbox/shared";
import {
  type MetaAdapterDependencies,
  MetaChannelAdapter,
  type MetaNormalizationContext,
} from "../core/adapter.js";
import type { MetaRoutedDelivery, MetaWebhookEntry } from "../core/webhook.js";
import { MESSENGER_ATTACHMENT_LIMIT_BYTES } from "./api.js";
import {
  type MessengerOwnEcho,
  type MessengerReceipt,
  normalizeMessengerDelivery,
  splitMessengerEntry,
} from "./normalize.js";
import { MESSENGER_TEXT_LIMIT } from "./transport.js";
import {
  MESSENGER_WINDOW_CLOSED_CODE,
  type MessengerSendWindow,
  messengerSendWindow,
} from "./window.js";

/**
 * What a delivery told us that is not an event yet.
 *
 * Acting on any part needs the host: a receipt has to be matched against
 * the messages actually sent, a person's name comes from the profile API,
 * and the echo of our own send settles a send whose answer was lost. All
 * three are best effort and self-healing - the next receipt covers the same
 * messages again, a name can be fetched at any later time - so they are
 * handed over without holding the delivery up.
 */
export interface MessengerObservation {
  receipts: MessengerReceipt[];
  /** Page-scoped IDs of the people who wrote. */
  senders: string[];
  ownEchoes: MessengerOwnEcho[];
}

export interface MessengerAdapterDependencies extends MetaAdapterDependencies {
  /**
   * When the person of a conversation last wrote, and whether the account
   * may use the `HUMAN_AGENT` tag. Called only for a capability request that
   * names a conversation. Without it every conversation reads as closed.
   */
  resolveConversationWindow?: (context: {
    companyId: string;
    channelAccountId: string;
    conversationId: string;
  }) => Promise<{
    lastInboundAt: string | Date | null | undefined;
    humanAgent: boolean;
  }>;
  /** See {@link MessengerObservation}. Must not throw; must not block. */
  observe?: (
    context: MetaNormalizationContext,
    observation: MessengerObservation,
  ) => void;
}

export class MessengerAdapter extends MetaChannelAdapter {
  readonly channel = "messenger" as const;
  readonly webhookObject = "page" as const;

  readonly #resolveConversationWindow?: MessengerAdapterDependencies["resolveConversationWindow"];
  readonly #observe?: MessengerAdapterDependencies["observe"];

  constructor(dependencies: MessengerAdapterDependencies) {
    super(dependencies);
    this.#resolveConversationWindow = dependencies.resolveConversationWindow;
    this.#observe = dependencies.observe;
  }

  splitEntry(entry: MetaWebhookEntry): MetaRoutedDelivery[] {
    return splitMessengerEntry(entry);
  }

  normalizeDelivery(
    delivery: MetaRoutedDelivery,
    context: MetaNormalizationContext,
  ): NormalizedChannelEvent[] {
    const { events, ...observation } = normalizeMessengerDelivery(
      delivery,
      context,
    );
    if (
      this.#observe &&
      (observation.receipts.length > 0 ||
        observation.senders.length > 0 ||
        observation.ownEchoes.length > 0)
    ) {
      try {
        this.#observe(context, observation);
      } catch {
        // An observer's fault must never cost the delivery its events.
      }
    }
    return events;
  }

  async resolveCapabilities(
    context: CapabilityContext,
  ): Promise<ResolvedCapabilities> {
    // Asked about the account as a whole, the answer is what the account can
    // do in an open conversation. Asked about one conversation, it is what
    // can be sent there right now.
    if (!context.conversationId) {
      return messengerCapabilities({ mode: "standard", open: true });
    }
    const window = await this.#resolveConversationWindow?.({
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
      conversationId: context.conversationId,
    });
    return messengerCapabilities(
      messengerSendWindow(
        window?.lastInboundAt,
        context.now,
        window?.humanAgent === true,
      ),
      window?.humanAgent === true,
    );
  }
}

const WINDOW_CLOSED_MESSAGE =
  "The person has not written recently enough; Messenger only accepts a reply inside its messaging window";

/** What the Messenger Platform can do for one conversation right now. */
export function messengerCapabilities(
  window: MessengerSendWindow,
  humanAgent = false,
): ResolvedCapabilities {
  const open = window.open;
  const closed = open
    ? {}
    : { enabled: false, unavailableReasonCode: MESSENGER_WINDOW_CLOSED_CODE };
  const media = (type: string) => ({
    type,
    enabled: true,
    // Messenger files carry no caption; one typed with a file is delivered
    // as a text message just before it.
    caption: { enabled: true, maxLength: MESSENGER_TEXT_LIMIT },
    attachment: { maxCount: 1, maxBytes: MESSENGER_ATTACHMENT_LIMIT_BYTES },
    ...closed,
  });
  return {
    // The Send API has a typing indicator and the transport can send it,
    // but the inbox does not forward a teammate's typing to a channel yet.
    // Reported as it behaves today, not as the API could.
    typing: false,
    readReceipts: true,
    // People can react to a Page's messages, and those reactions are shown.
    // The Send API gives a Page no way to react back.
    reactions: false,
    messageEditing: false,
    messageDeletion: false,
    templates: false,
    groups: false,
    multipleRecipients: false,
    // A Page cannot write first: the person has to open the conversation.
    outboundInitiation: false,
    scheduledMessages: true,
    messageTypes: [
      {
        type: "text",
        enabled: true,
        maxTextLength: MESSENGER_TEXT_LIMIT,
        ...closed,
      },
      media("image"),
      media("video"),
      media("audio"),
      media("voice"),
      media("document"),
    ],
    actions: {
      reply: open,
      quote: open,
      forward: open,
      retry: true,
      starLocally: true,
      deleteLocally: true,
      deleteForEveryone: false,
      groupMentions: false,
      remoteHistory: false,
    },
    attachment: {
      enabled: open,
      maxCount: 1,
      maxBytes: MESSENGER_ATTACHMENT_LIMIT_BYTES,
    },
    // The Messenger Platform has no call to block a person, and does not
    // report it when a person blocks the Page; a send to them simply fails.
    blocking: {
      provider: false,
      providerStopsInbound: false,
      reportsRemoteBlock: false,
    },
    inboundVolumeClass: "chat",
    constraints: {
      webhookAuthentication: "app_secret_signature",
      messagingWindowHours: 24,
      messagingWindowOpen: open,
      /** `standard`, `human_agent` (24 hours to 7 days) or `closed`. */
      messagingWindowMode: window.mode,
      ...(window.closesAt ? { messagingWindowClosesAt: window.closesAt } : {}),
      humanAgentTag: humanAgent,
      contactLookup: [],
      // Opening a conversation shows the person their messages were seen.
      readReceiptAction: "mark_read",
      outboundRequiresInboundFirst: true,
      providerSideScheduling: false,
    },
    unavailableReasons: {
      typing: {
        code: "messenger_typing_not_forwarded",
        message: "Typing is not shown to the person on Messenger yet",
      },
      reactions: {
        code: "messenger_reactions_unsupported",
        message: "A Page cannot react to a message through the Messenger API",
      },
      messageEditing: {
        code: "messenger_edit_unsupported",
        message: "The Messenger API cannot edit a sent message",
      },
      messageDeletion: {
        code: "messenger_delete_unsupported",
        message: "The Messenger API cannot delete a sent message",
      },
      templates: {
        code: "messenger_templates_unsupported",
        message: "Messenger message templates are not available here",
      },
      groups: {
        code: "messenger_groups_unsupported",
        message: "A Page talks to one person at a time",
      },
      multipleRecipients: {
        code: "one_recipient_per_send",
        message: "Each Messenger send targets one person",
      },
      outboundInitiation: {
        code: "messenger_person_must_write_first",
        message: open
          ? "A Page cannot start a conversation; the person has to write first"
          : WINDOW_CLOSED_MESSAGE,
      },
    },
    version: "messenger:v1",
  };
}
