import {
  isChannel,
  isChannelProvider,
  type ResolvedCapabilities,
} from "@wateaminbox/shared";
import { resolveAdapterCapabilities } from "../channel-spine/application/adapter-registry.js";
import { channelAdapterRegistry } from "../channel-spine/registry.js";
import { getMediaObjectReference } from "../lib/storage.js";

/**
 * A send refused before anything is stored, with a code the caller can act
 * on (and a client can translate).
 */
export interface ChannelSendRefusal {
  status: 400 | 409;
  body: {
    error: string;
    code:
      | "MESSAGING_WINDOW_CLOSED"
      | "MESSAGE_TYPE_UNSUPPORTED"
      | "ATTACHMENT_TYPE_UNSUPPORTED"
      | "ATTACHMENT_TOO_LARGE";
    reason?: string | null;
    /** Whether a template can be sent instead (WhatsApp: yes). */
    templatesAvailable?: boolean;
    acceptedContentTypes?: string[];
    maxBytes?: number;
  };
}

/**
 * Whether the channel's messaging window stops this message.
 *
 * One rule for every road a message can take - the conversation route, the
 * contact route, an MCP tool - so none of them can answer "queued" for a
 * message the adapter is going to refuse. The adapter still enforces the
 * window at dispatch, for a send that was queued while it was open.
 *
 * Channel-neutral on purpose: the wording does not mention templates unless
 * the channel has them.
 */
export function messagingWindowRefusal(
  capabilities: ResolvedCapabilities,
  messageType: string,
): ChannelSendRefusal | null {
  if (messageType === "template") return null;
  const descriptor = capabilities.messageTypes.find(
    ({ type }) => type === messageType,
  );
  const closed =
    descriptor?.templateRequired === true ||
    (capabilities.constraints.messagingWindowOpen === false &&
      (!descriptor || !descriptor.enabled));
  if (!closed) return null;
  const templatesAvailable = capabilities.templates === true;
  return {
    status: 409,
    body: {
      error: templatesAvailable
        ? "This customer has not written recently enough for a free-form message. Send a template instead."
        : "This customer has not written recently enough to be sent a message. You can reply once they write again.",
      code: "MESSAGING_WINDOW_CLOSED",
      reason: descriptor?.unavailableReasonCode ?? null,
      templatesAvailable,
    },
  };
}

/**
 * Whether the channel sends this kind of message at all.
 *
 * A type the adapter does not list, or lists as disabled, is refused before
 * anything is stored, as the conversation route does. The linked WhatsApp
 * device is left out: its contact route predates the capability contract
 * and accepts types the adapter does not enumerate.
 */
export function messageTypeRefusal(
  capabilities: ResolvedCapabilities,
  provider: string,
  messageType: string,
): ChannelSendRefusal | null {
  if (provider === "whatsapp_linked_device") return null;
  const descriptor = capabilities.messageTypes.find(
    ({ type }) => type === messageType,
  );
  if (descriptor?.enabled) return null;
  return {
    status: 400,
    body: {
      error: "Message type is not supported by this channel",
      code: "MESSAGE_TYPE_UNSUPPORTED",
      reason: descriptor?.unavailableReasonCode ?? null,
    },
  };
}

function baseContentType(value: string): string {
  return (
    value.split(";")[0]?.trim().toLowerCase() || "application/octet-stream"
  );
}

/**
 * Whether the channel can carry this file, when the channel says which
 * files it takes.
 *
 * A channel that lists `acceptedContentTypes` for a message type accepts
 * exactly those, plus - sent as a document - whatever its `document` type
 * lists (a PDF attached as an "image" still goes out). A channel that lists
 * nothing is not checked here; its adapter decides.
 */
export async function attachmentRefusal(
  capabilities: ResolvedCapabilities,
  messageType: string,
  mediaUrl: string | null | undefined,
  companyId: string,
): Promise<ChannelSendRefusal | null> {
  if (!mediaUrl) return null;
  const find = (type: string) =>
    capabilities.messageTypes.find(
      (descriptor) => descriptor.type === type && descriptor.enabled,
    );
  const own = find(messageType === "voice" ? "audio" : messageType);
  const document = find("document");
  if (!own?.attachment?.acceptedContentTypes) return null;
  let reference: Awaited<ReturnType<typeof getMediaObjectReference>>;
  try {
    reference = await getMediaObjectReference(mediaUrl, companyId);
  } catch {
    // Not this check's business: the send path reports a missing or
    // foreign object in its own words.
    return null;
  }
  const contentType = baseContentType(reference.mimeType);
  const carrier = own.attachment.acceptedContentTypes.includes(contentType)
    ? own
    : document?.attachment?.acceptedContentTypes?.includes(contentType)
      ? document
      : null;
  if (!carrier) {
    return {
      status: 400,
      body: {
        error:
          "This channel cannot send this type of file. Convert it to a supported format (for example PDF, JPEG, PNG or MP4) and try again.",
        code: "ATTACHMENT_TYPE_UNSUPPORTED",
        reason: contentType,
        acceptedContentTypes: [
          ...new Set([
            ...own.attachment.acceptedContentTypes,
            ...(document?.attachment?.acceptedContentTypes ?? []),
          ]),
        ],
      },
    };
  }
  const maxBytes = carrier.attachment?.maxBytes;
  if (maxBytes !== undefined && reference.size > maxBytes) {
    return {
      status: 400,
      body: {
        error: "This file is too large for this channel.",
        code: "ATTACHMENT_TOO_LARGE",
        maxBytes,
      },
    };
  }
  return null;
}

/**
 * Both rules for a send that names a conversation, for a caller that has
 * not resolved the adapter's capabilities itself.
 *
 * Returns null when there is nothing to refuse - including when the
 * conversation's adapter is not registered here, which the send path
 * reports in its own way.
 */
export async function channelSendRefusal(
  companyId: string,
  send: {
    conversationId: string;
    channelAccountId: string;
    channel: string;
    provider: string;
    messageType: string;
    mediaUrl?: string | null;
  },
): Promise<ChannelSendRefusal | null> {
  if (
    !isChannel(send.channel) ||
    !isChannelProvider(send.provider) ||
    !channelAdapterRegistry.has(send.channel, send.provider)
  ) {
    return null;
  }
  let capabilities: ResolvedCapabilities;
  try {
    capabilities = await resolveAdapterCapabilities(
      channelAdapterRegistry,
      send.channel,
      send.provider,
      {
        companyId,
        channelAccountId: send.channelAccountId,
        conversationId: send.conversationId,
        now: new Date().toISOString(),
      },
    );
  } catch {
    // Capabilities that cannot be read (a gateway that is not answering)
    // refuse nothing here. The dispatcher resolves them again and fails
    // closed, as it did before this check existed.
    return null;
  }
  return (
    messagingWindowRefusal(capabilities, send.messageType) ??
    messageTypeRefusal(capabilities, send.provider, send.messageType) ??
    (await attachmentRefusal(
      capabilities,
      send.messageType,
      send.mediaUrl,
      companyId,
    ))
  );
}
