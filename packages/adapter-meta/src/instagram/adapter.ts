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
import { INSTAGRAM_MEDIA_LIMIT_BYTES } from "./api.js";
import {
  type InstagramNormalization,
  instagramReferenceEvents,
  normalizeInstagramDelivery,
  splitInstagramEntry,
} from "./normalize.js";
import {
  INSTAGRAM_ACCEPTED_CONTENT_TYPES,
  INSTAGRAM_REACTION_EMOJIS,
  INSTAGRAM_TEXT_LIMIT,
} from "./transport.js";
import {
  INSTAGRAM_WINDOW_CLOSED_CODE,
  type InstagramSendWindow,
  instagramSendWindow,
} from "./window.js";

export interface InstagramAdapterDependencies extends MetaAdapterDependencies {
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
  /**
   * Decide what a delivery's echoes and message references are, against
   * what the host has stored, and return every event to apply.
   *
   * Instagram reports each message of the account back, whoever sent it.
   * Only the host knows which of those it sent itself (and must not store
   * again) and which a person typed in the Instagram app (and must appear).
   * Likewise only the host knows whether a reaction, a read receipt or an
   * unsend names a message it holds. Without this, everything is turned
   * into events as it is: see {@link instagramUnresolvedEvents}.
   */
  resolveDelivery?: (
    context: MetaNormalizationContext,
    normalization: InstagramNormalization,
  ) => Promise<NormalizedChannelEvent[]>;
  /**
   * Called once a delivery's events are decided, with the people who wrote
   * in it, so the host can do what has to wait until the delivery is stored
   * (look people up by name, tell open screens). Best effort: must not
   * throw or block.
   */
  observeDelivery?: (
    context: MetaNormalizationContext,
    senders: readonly string[],
  ) => void;
}

export class InstagramAdapter extends MetaChannelAdapter {
  readonly channel = "instagram" as const;
  readonly webhookObject = "instagram" as const;

  readonly #resolveConversationWindow?: InstagramAdapterDependencies["resolveConversationWindow"];
  readonly #resolveDelivery?: InstagramAdapterDependencies["resolveDelivery"];
  readonly #observeDelivery?: InstagramAdapterDependencies["observeDelivery"];

  constructor(dependencies: InstagramAdapterDependencies) {
    super(dependencies);
    this.#resolveConversationWindow = dependencies.resolveConversationWindow;
    this.#resolveDelivery = dependencies.resolveDelivery;
    this.#observeDelivery = dependencies.observeDelivery;
  }

  splitEntry(entry: MetaWebhookEntry): MetaRoutedDelivery[] {
    return splitInstagramEntry(entry);
  }

  async normalizeDelivery(
    delivery: MetaRoutedDelivery,
    context: MetaNormalizationContext,
  ): Promise<NormalizedChannelEvent[]> {
    const normalization = normalizeInstagramDelivery(delivery, context);
    let events: NormalizedChannelEvent[];
    if (
      this.#resolveDelivery &&
      (normalization.echoes.length > 0 || normalization.references.length > 0)
    ) {
      try {
        events = await this.#resolveDelivery(context, normalization);
      } catch {
        // The host could not say what the echoes and references are. What
        // people wrote is kept; guessing at the rest could store one of the
        // account's own messages a second time.
        events = normalization.events;
      }
    } else if (this.#resolveDelivery) {
      events = normalization.events;
    } else {
      events = instagramUnresolvedEvents(normalization, context);
    }
    if (
      this.#observeDelivery &&
      (normalization.senders.length > 0 ||
        normalization.echoes.length > 0 ||
        normalization.references.length > 0)
    ) {
      try {
        this.#observeDelivery(context, normalization.senders);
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
      return instagramCapabilities({ mode: "standard", open: true });
    }
    const window = await this.#resolveConversationWindow?.({
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
      conversationId: context.conversationId,
    });
    return instagramCapabilities(
      instagramSendWindow(
        window?.lastInboundAt,
        context.now,
        window?.humanAgent === true,
      ),
      window?.humanAgent === true,
    );
  }
}

/**
 * Every event a delivery can produce, with nothing checked against storage:
 * each echo is taken for a message sent from the Instagram app, and each
 * reference for one about a message stored under the ID it names.
 *
 * This is what an adapter without a host does. A host that sends messages
 * must supply `resolveDelivery` instead, or its own sends come back as
 * second copies.
 */
export function instagramUnresolvedEvents(
  normalization: InstagramNormalization,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  return [
    ...normalization.events,
    ...normalization.echoes.flatMap((echo) => echo.events),
    ...normalization.references.flatMap((reference) =>
      instagramReferenceEvents(reference, reference.messageId, context),
    ),
  ];
}

const WINDOW_CLOSED_MESSAGE =
  "The person has not written recently enough; Instagram only accepts a reply inside its messaging window";

/** What Instagram messaging can do for one conversation right now. */
export function instagramCapabilities(
  window: InstagramSendWindow,
  humanAgent = false,
): ResolvedCapabilities {
  const open = window.open;
  // Reactions are a sender action, and those exist only inside the standard
  // 24 hours: the HUMAN_AGENT tag applies to messages alone.
  const canReact = window.mode === "standard";
  const closed = open
    ? {}
    : { enabled: false, unavailableReasonCode: INSTAGRAM_WINDOW_CLOSED_CODE };
  const media = (type: string) => ({
    type,
    enabled: true,
    // Instagram files carry no caption; one typed with a file is delivered
    // as a text message just before it.
    caption: { enabled: true, maxLength: INSTAGRAM_TEXT_LIMIT },
    attachment: {
      maxCount: 1,
      maxBytes: INSTAGRAM_MEDIA_LIMIT_BYTES,
      acceptedContentTypes: INSTAGRAM_ACCEPTED_CONTENT_TYPES.filter(
        (contentType) => contentType.startsWith(`${type}/`),
      ),
    },
    ...closed,
  });
  return {
    // The Send API has a typing indicator and the transport can send it,
    // but the inbox does not forward a teammate's typing to a channel yet.
    // Reported as it behaves today, not as the API could.
    typing: false,
    readReceipts: true,
    reactions: canReact,
    messageEditing: false,
    messageDeletion: false,
    templates: false,
    groups: false,
    multipleRecipients: false,
    // An account cannot write first: the person has to open the
    // conversation.
    outboundInitiation: false,
    scheduledMessages: true,
    messageTypes: [
      {
        type: "text",
        enabled: true,
        maxTextLength: INSTAGRAM_TEXT_LIMIT,
        ...closed,
      },
      media("image"),
      media("video"),
      media("audio"),
      // No "document": an account reached through its Page cannot send an
      // arbitrary file.
    ],
    actions: {
      // The Send API has no way to quote the message being answered.
      reply: false,
      quote: false,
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
      maxBytes: INSTAGRAM_MEDIA_LIMIT_BYTES,
      acceptedContentTypes: [...INSTAGRAM_ACCEPTED_CONTENT_TYPES],
    },
    // People react with any emoji, and all of them are shown. The account
    // itself can only send a heart.
    reactionEmojis: INSTAGRAM_REACTION_EMOJIS,
    // Instagram has no call to block a person here, and does not report it
    // when a person blocks the account; a send to them simply fails.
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
      // Media is handed to Instagram as a link it downloads, so the media
      // store has to be reachable from the Internet.
      outboundMediaByUrl: true,
      providerSideScheduling: false,
    },
    unavailableReasons: {
      typing: {
        code: "instagram_typing_not_forwarded",
        message: "Typing is not shown to the person on Instagram yet",
      },
      ...(canReact
        ? {}
        : {
            reactions: {
              code: INSTAGRAM_WINDOW_CLOSED_CODE,
              message:
                "Instagram only accepts a reaction within 24 hours of the person's last message",
            },
          }),
      messageEditing: {
        code: "instagram_edit_unsupported",
        message: "The Instagram API cannot edit a sent message",
      },
      messageDeletion: {
        code: "instagram_delete_unsupported",
        message: "The Instagram API cannot unsend a message",
      },
      templates: {
        code: "instagram_templates_unsupported",
        message: "Instagram message templates are not available here",
      },
      groups: {
        code: "instagram_groups_unsupported",
        message: "The Instagram API does not deliver group conversations",
      },
      multipleRecipients: {
        code: "one_recipient_per_send",
        message: "Each Instagram send targets one person",
      },
      outboundInitiation: {
        code: "instagram_person_must_write_first",
        message: open
          ? "An Instagram account cannot start a conversation; the person has to write first"
          : WINDOW_CLOSED_MESSAGE,
      },
    },
    version: "instagram:v1",
  };
}
