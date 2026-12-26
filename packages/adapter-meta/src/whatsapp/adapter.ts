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
import type {
  MetaRoutedDelivery,
  MetaSkipReporter,
  MetaWebhookEntry,
} from "../core/webhook.js";
import { metaMessagingWindow } from "../core/window.js";
import { normalizeWhatsAppDelivery, splitWhatsAppEntry } from "./normalize.js";
import {
  WHATSAPP_CAPTION_LIMIT,
  WHATSAPP_MEDIA_LIMIT_BYTES,
  WHATSAPP_MEDIA_TYPES,
  WHATSAPP_TEXT_LIMIT,
} from "./transport.js";

export interface WhatsAppCloudAdapterDependencies
  extends MetaAdapterDependencies {
  /**
   * When the customer of a conversation last wrote, or null. Called only for
   * a capability request that names a conversation. Without it every
   * conversation's window reads as closed.
   */
  resolveLastInboundAt?: (context: {
    companyId: string;
    channelAccountId: string;
    conversationId: string;
  }) => Promise<string | Date | null | undefined>;
}

export const WHATSAPP_WINDOW_CLOSED_CODE = "whatsapp_window_closed";
/** Bumped when what the adapter advertises changes. */
export const WHATSAPP_CAPABILITIES_VERSION = "whatsapp-cloud:v2";

/** Only what Meta documents for the type; see `WHATSAPP_MEDIA_TYPES`. */
function media(type: string) {
  return {
    maxCount: 1,
    maxBytes: WHATSAPP_MEDIA_LIMIT_BYTES[type],
    acceptedContentTypes: [...(WHATSAPP_MEDIA_TYPES[type] ?? [])],
  };
}
const ALL_MEDIA_TYPES = [
  ...new Set(Object.values(WHATSAPP_MEDIA_TYPES).flat()),
];

export class WhatsAppCloudAdapter extends MetaChannelAdapter {
  readonly channel = "whatsapp" as const;
  readonly webhookObject = "whatsapp_business_account" as const;

  readonly #resolveLastInboundAt?: WhatsAppCloudAdapterDependencies["resolveLastInboundAt"];

  constructor(dependencies: WhatsAppCloudAdapterDependencies) {
    super(dependencies);
    this.#resolveLastInboundAt = dependencies.resolveLastInboundAt;
  }

  splitEntry(
    entry: MetaWebhookEntry,
    report?: MetaSkipReporter,
  ): MetaRoutedDelivery[] {
    return splitWhatsAppEntry(entry, report);
  }

  normalizeDelivery(
    delivery: MetaRoutedDelivery,
    context: MetaNormalizationContext,
  ): NormalizedChannelEvent[] {
    return normalizeWhatsAppDelivery(delivery, context);
  }

  async resolveCapabilities(
    context: CapabilityContext,
  ): Promise<ResolvedCapabilities> {
    // Asked about the account as a whole, the answer is what the account can
    // do in an open conversation. Asked about one conversation, it is what
    // can be sent there right now.
    if (!context.conversationId) return whatsAppCloudCapabilities(true);
    const lastInboundAt = await this.#resolveLastInboundAt?.({
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
      conversationId: context.conversationId,
    });
    return whatsAppCloudCapabilities(
      metaMessagingWindow(lastInboundAt, context.now).open,
    );
  }
}

/**
 * What the Cloud API can do for one conversation.
 *
 * `windowOpen` is whether the customer wrote in the last 24 hours. Outside
 * that customer-service window WhatsApp accepts only an approved template,
 * so every free-form type is switched off and text is marked as needing one.
 */
export function whatsAppCloudCapabilities(
  windowOpen: boolean,
): ResolvedCapabilities {
  const closed = windowOpen
    ? {}
    : { enabled: false, unavailableReasonCode: WHATSAPP_WINDOW_CLOSED_CODE };
  return {
    // The Cloud API can show a typing indicator only as part of marking a
    // message read; there is no standalone typing signal to send.
    typing: false,
    readReceipts: true,
    reactions: windowOpen,
    messageEditing: false,
    messageDeletion: false,
    templates: true,
    // Group messaging on the Cloud API is a separate, gated product.
    groups: false,
    multipleRecipients: false,
    // A template may open a conversation with any WhatsApp number.
    outboundInitiation: true,
    scheduledMessages: true,
    messageTypes: [
      {
        type: "text",
        // Stays listed as the composer's text type; what is required instead
        // is a template.
        enabled: true,
        maxTextLength: WHATSAPP_TEXT_LIMIT,
        ...(windowOpen
          ? {}
          : {
              templateRequired: true,
              unavailableReasonCode: WHATSAPP_WINDOW_CLOSED_CODE,
            }),
      },
      {
        type: "image",
        enabled: true,
        caption: { enabled: true, maxLength: WHATSAPP_CAPTION_LIMIT },
        attachment: media("image"),
        ...closed,
      },
      {
        type: "video",
        enabled: true,
        caption: { enabled: true, maxLength: WHATSAPP_CAPTION_LIMIT },
        attachment: media("video"),
        ...closed,
      },
      {
        type: "audio",
        enabled: true,
        attachment: media("audio"),
        ...closed,
      },
      {
        type: "document",
        enabled: true,
        caption: { enabled: true, maxLength: WHATSAPP_CAPTION_LIMIT },
        attachment: media("document"),
        ...closed,
      },
      {
        type: "sticker",
        enabled: true,
        attachment: media("sticker"),
        ...closed,
      },
      { type: "template", enabled: true },
    ],
    actions: {
      reply: windowOpen,
      quote: windowOpen,
      forward: windowOpen,
      retry: true,
      starLocally: true,
      deleteLocally: true,
      deleteForEveryone: false,
      groupMentions: false,
      remoteHistory: false,
    },
    attachment: {
      enabled: windowOpen,
      maxCount: 1,
      acceptedContentTypes: ALL_MEDIA_TYPES,
    },
    // Blocking exists on the Cloud API but is not wired; the workspace's own
    // suppression is the only defence, and a customer blocking the business
    // is not reported.
    blocking: {
      provider: false,
      providerStopsInbound: false,
      reportsRemoteBlock: false,
    },
    inboundVolumeClass: "chat",
    constraints: {
      webhookAuthentication: "app_secret_signature",
      messagingWindowHours: 24,
      messagingWindowOpen: windowOpen,
      contactLookup: ["phone"],
      // Opening a conversation tells the customer their messages were read.
      readReceiptAction: "mark_read",
      providerSideScheduling: false,
    },
    unavailableReasons: {
      typing: {
        code: "whatsapp_cloud_typing_unsupported",
        message: "The WhatsApp Cloud API has no standalone typing indicator",
      },
      ...(windowOpen
        ? {}
        : {
            reactions: {
              code: WHATSAPP_WINDOW_CLOSED_CODE,
              message:
                "The customer has not written in the last 24 hours; only a template can be sent",
            },
          }),
      messageEditing: {
        code: "whatsapp_cloud_edit_unsupported",
        message: "The WhatsApp Cloud API cannot edit a sent message",
      },
      messageDeletion: {
        code: "whatsapp_cloud_delete_unsupported",
        message: "The WhatsApp Cloud API cannot delete a sent message",
      },
      groups: {
        code: "whatsapp_cloud_groups_unsupported",
        message: "Group conversations are not available on this connection",
      },
      multipleRecipients: {
        code: "one_recipient_per_send",
        message: "Each Cloud API send targets one WhatsApp number",
      },
    },
    version: WHATSAPP_CAPABILITIES_VERSION,
  };
}
