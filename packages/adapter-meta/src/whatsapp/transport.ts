import type {
  ChannelActionIntent,
  OutboundMessageIntent,
  ProviderActionResult,
  ProviderSendResult,
} from "@wateaminbox/shared";
import type { MetaOutboundTransport } from "../core/adapter.js";
import {
  classifyMetaSendFailure,
  MetaLocalFailureError,
  toMetaActionFailure,
} from "../core/errors.js";
import { type MetaGraphClient, MetaGraphError } from "../core/graph.js";
import { isRecord } from "../core/webhook.js";
import { metaMessagingWindow } from "../core/window.js";
import {
  markWhatsAppMessageRead,
  sendWhatsAppMessage,
  uploadWhatsAppMedia,
} from "./api.js";
import {
  isWhatsAppBsuid,
  isWhatsAppId,
  WHATSAPP_CLOUD_MESSAGE_SCOPE,
  WHATSAPP_ERROR_CODES,
} from "./normalize.js";

/** Where one conversation's outbound traffic goes, resolved by the host. */
export interface WhatsAppOutboundContext {
  accessToken: string;
  phoneNumberId: string;
  /**
   * Who the message goes to: the customer's phone number (digits) when it is
   * known, otherwise their business-scoped user ID.
   */
  recipient: string;
  /** When the customer last wrote, or null when they never have. */
  lastInboundAt: string | null;
}

export interface WhatsAppOutboundTarget {
  companyId: string;
  channelAccountId: string;
  conversationId: string;
}

export interface WhatsAppOutboundFile {
  data: Uint8Array;
  contentType: string;
  fileName?: string;
}

/**
 * The host-owned half of outbound sending: credentials, the conversation
 * lookup and media storage stay with the application. Failures the host can
 * name are thrown as `MetaLocalFailureError`.
 */
export interface WhatsAppTransportPorts {
  resolveOutboundContext(
    target: WhatsAppOutboundTarget,
  ): Promise<WhatsAppOutboundContext>;
  readAttachment(
    companyId: string,
    attachment: Record<string, unknown> | undefined,
  ): Promise<WhatsAppOutboundFile>;
  /**
   * Told who WhatsApp says the recipient is, after a send it accepted. The
   * WhatsApp ID can differ from the number that was dialled; the host
   * records it so the reply lands in the conversation the message left
   * from. Best effort: a failure here must not fail the send.
   */
  recordRecipient?(
    target: WhatsAppOutboundTarget,
    recipient: { sentTo: string; waId?: string; userId?: string },
  ): Promise<void>;
  /**
   * Meta said the access token is dead. The host is given the token the
   * refused request carried, so it can check that it is still the account's
   * current one before it marks the account as needing a new token.
   */
  onTokenInvalid?(
    target: WhatsAppOutboundTarget,
    accessToken: string,
  ): Promise<void>;
}

export const WHATSAPP_TEXT_LIMIT = 4096;
export const WHATSAPP_CAPTION_LIMIT = 1024;

/**
 * MIME types the Cloud API documents for each media message type
 * ("Supported media types"). Nothing else is offered or uploaded: Meta
 * rejects an undocumented type at upload, and a message that was accepted
 * here only to fail there reads as the product losing it.
 *
 * `image/webp` is left out of `image` on purpose. Meta takes a static WebP
 * as an image and rejects an animated one, and the two cannot be told apart
 * without decoding the file.
 */
export const WHATSAPP_MEDIA_TYPES: Readonly<Record<string, readonly string[]>> =
  {
    image: ["image/jpeg", "image/png"],
    video: ["video/mp4", "video/3gpp"],
    audio: ["audio/aac", "audio/amr", "audio/mpeg", "audio/mp4", "audio/ogg"],
    sticker: ["image/webp"],
    document: [
      "text/plain",
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-powerpoint",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ],
  };
export const WHATSAPP_MEDIA_LIMIT_BYTES: Readonly<Record<string, number>> = {
  image: 5 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  // Meta allows 500 KB for an animated sticker and 100 KB for a static one;
  // which one a file is cannot be told without decoding it.
  sticker: 500 * 1024,
  document: 100 * 1024 * 1024,
};

/**
 * The media message type a file is sent as, or null when WhatsApp documents
 * no way to send it. A file of the asked-for type is sent as that type; one
 * that is a documented document type is sent as a document whatever was
 * asked for (a PDF attached as an "image").
 */
export function whatsAppMediaKind(
  wanted: string,
  contentType: string,
): string | null {
  const asked = wanted === "voice" ? "audio" : wanted;
  if (WHATSAPP_MEDIA_TYPES[asked]?.includes(contentType)) return asked;
  if (WHATSAPP_MEDIA_TYPES.document!.includes(contentType)) return "document";
  return null;
}

const MESSAGE_ACTIONS: ReadonlySet<string> = new Set(["reaction", "mark_read"]);

export class WhatsAppCloudTransport implements MetaOutboundTransport {
  readonly #graph: MetaGraphClient;
  readonly #ports: WhatsAppTransportPorts;
  readonly #now: () => Date;

  constructor(
    graph: MetaGraphClient,
    ports: WhatsAppTransportPorts,
    now: () => Date = () => new Date(),
  ) {
    this.#graph = graph;
    this.#ports = ports;
    this.#now = now;
  }

  async send(intent: OutboundMessageIntent): Promise<ProviderSendResult> {
    // Everything before the send request leaves is safe to retry; only a
    // failure of the send itself can leave the outcome unknown.
    let sendAttempted = false;
    let accessToken: string | undefined;
    try {
      const context = await this.#ports.resolveOutboundContext(intent);
      accessToken = context.accessToken;
      const address = recipientAddress(context.recipient);
      const payload = intent.normalizedPayload;
      const messageType = stringValue(payload.messageType) ?? "text";
      const text = stringValue(payload.textContent) ?? "";
      const replyTo = stringValue(payload.replyToExternalMessageId);
      const message: Record<string, unknown> = {
        recipient_type: "individual",
        ...address,
        ...(replyTo ? { context: { message_id: replyTo } } : {}),
      };

      if (messageType === "template") {
        // The one message type allowed outside the window.
        if (!isRecord(payload.template)) {
          throw new MetaLocalFailureError("whatsapp_template_missing");
        }
        message.type = "template";
        message.template = payload.template;
      } else {
        // Enforced here as well as where the message was composed: a
        // scheduled message or an automation reaches this by another road.
        if (!metaMessagingWindow(context.lastInboundAt, this.#now()).open) {
          throw new MetaLocalFailureError("whatsapp_window_closed");
        }
        if (messageType === "text") {
          if (!text.trim()) {
            throw new MetaLocalFailureError("whatsapp_message_empty");
          }
          if (text.length > WHATSAPP_TEXT_LIMIT) {
            throw new MetaLocalFailureError("whatsapp_text_too_long");
          }
          message.type = "text";
          message.text = { body: text, preview_url: /https?:\/\//i.test(text) };
        } else if (
          ["image", "video", "audio", "voice", "document", "sticker"].includes(
            messageType,
          )
        ) {
          if (text.length > WHATSAPP_CAPTION_LIMIT) {
            throw new MetaLocalFailureError("whatsapp_text_too_long");
          }
          const file = await this.#ports.readAttachment(
            intent.companyId,
            firstAttachment(payload.attachments),
          );
          const contentType = baseType(file.contentType);
          // Checked where the message was composed as well; this is the
          // gate for a send that arrived by another road.
          const kind = whatsAppMediaKind(messageType, contentType);
          if (!kind) {
            throw new MetaLocalFailureError("whatsapp_media_type_unsupported");
          }
          if (file.data.byteLength > (WHATSAPP_MEDIA_LIMIT_BYTES[kind] ?? 0)) {
            throw new MetaLocalFailureError("whatsapp_media_too_large");
          }
          const mediaId = await uploadWhatsAppMedia(
            this.#graph,
            context.accessToken,
            context.phoneNumberId,
            { ...file, contentType },
          );
          message.type = kind;
          message[kind] = {
            id: mediaId,
            // Audio and stickers carry no caption.
            ...(text && ["image", "video", "document"].includes(kind)
              ? { caption: text }
              : {}),
            ...(kind === "document" && file.fileName
              ? { filename: file.fileName }
              : {}),
          };
        } else {
          throw new MetaLocalFailureError("whatsapp_message_type_unsupported");
        }
      }

      sendAttempted = true;
      const receipt = await sendWhatsAppMessage(
        this.#graph,
        context.accessToken,
        context.phoneNumberId,
        message,
      );
      const messageId = receipt.messageId;
      if (this.#ports.recordRecipient && (receipt.waId || receipt.userId)) {
        // The message is sent whatever happens here.
        await this.#ports
          .recordRecipient(intent, {
            sentTo: context.recipient,
            waId: receipt.waId,
            userId: receipt.userId,
          })
          .catch(() => undefined);
      }
      return {
        // WhatsApp has taken the message. `delivered` and `read` follow as
        // status webhooks, and so does `failed` when the number turns out
        // not to be on WhatsApp or the template is paused; the host lets a
        // `failed` status overrule a message that was only ever "sent".
        outcome: "confirmed",
        externalMessageId: messageId,
        externalIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
      };
    } catch (error) {
      await this.#reportInvalidToken(error, intent, accessToken);
      return classifyMetaSendFailure(error, {
        prefix: "whatsapp",
        knownCodes: WHATSAPP_ERROR_CODES,
        sendAttempted,
      });
    }
  }

  async #reportInvalidToken(
    error: unknown,
    target: WhatsAppOutboundTarget,
    accessToken: string | undefined,
  ): Promise<void> {
    if (accessToken && error instanceof MetaGraphError && error.tokenInvalid) {
      await this.#ports
        .onTokenInvalid?.(target, accessToken)
        .catch(() => undefined);
    }
  }

  async perform(action: ChannelActionIntent): Promise<ProviderActionResult> {
    if (!MESSAGE_ACTIONS.has(action.operation)) {
      // The Cloud API can neither edit nor delete a sent message.
      return {
        outcome: "unsupported",
        errorCode: "whatsapp_action_unsupported",
      };
    }
    let accessToken: string | undefined;
    try {
      const context = await this.#ports.resolveOutboundContext(action);
      accessToken = context.accessToken;
      const messageId = stringValue(action.payload.externalMessageId);
      if (!messageId) {
        return {
          outcome: "permanent_failure",
          errorCode: "whatsapp_message_id_missing",
        };
      }
      if (action.operation === "mark_read") {
        await markWhatsAppMessageRead(
          this.#graph,
          context.accessToken,
          context.phoneNumberId,
          messageId,
        );
        return { outcome: "confirmed" };
      }
      const address = recipientAddress(context.recipient);
      if (!metaMessagingWindow(context.lastInboundAt, this.#now()).open) {
        throw new MetaLocalFailureError("whatsapp_window_closed");
      }
      await sendWhatsAppMessage(
        this.#graph,
        context.accessToken,
        context.phoneNumberId,
        {
          recipient_type: "individual",
          ...address,
          type: "reaction",
          reaction: {
            message_id: messageId,
            // An empty emoji takes the reaction back.
            emoji: stringValue(action.payload.emoji) ?? "",
          },
        },
      );
      return { outcome: "confirmed" };
    } catch (error) {
      await this.#reportInvalidToken(error, action, accessToken);
      return toMetaActionFailure(
        classifyMetaSendFailure(error, {
          prefix: "whatsapp",
          knownCodes: WHATSAPP_ERROR_CODES,
          // Setting a reaction or a read mark twice changes nothing, so an
          // unanswered request is simply retried.
          sendAttempted: false,
        }),
      );
    }
  }
}

/**
 * How a recipient is named in a send request: `to` for a phone number,
 * `recipient` for a business-scoped user ID (Meta: "Business-scoped user
 * IDs", send message request).
 */
function recipientAddress(
  recipient: string,
): { to: string } | { recipient: string } {
  if (isWhatsAppId(recipient)) return { to: recipient };
  if (isWhatsAppBsuid(recipient)) return { recipient };
  throw new MetaLocalFailureError("whatsapp_conversation_invalid");
}

function baseType(value: string): string {
  return (
    value.split(";")[0]?.trim().toLowerCase() || "application/octet-stream"
  );
}

function firstAttachment(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) && isRecord(value[0]) ? value[0] : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
