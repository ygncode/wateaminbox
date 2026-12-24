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
import type { MetaGraphClient } from "../core/graph.js";
import { isRecord } from "../core/webhook.js";
import { metaMessagingWindow } from "../core/window.js";
import {
  markWhatsAppMessageRead,
  sendWhatsAppMessage,
  uploadWhatsAppMedia,
} from "./api.js";
import {
  isWhatsAppId,
  WHATSAPP_CLOUD_MESSAGE_SCOPE,
  WHATSAPP_ERROR_CODES,
} from "./normalize.js";

/** Where one conversation's outbound traffic goes, resolved by the host. */
export interface WhatsAppOutboundContext {
  accessToken: string;
  phoneNumberId: string;
  /** The customer's WhatsApp ID (digits). */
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
}

export const WHATSAPP_TEXT_LIMIT = 4096;
export const WHATSAPP_CAPTION_LIMIT = 1024;

/** MIME types the Cloud API accepts for each media message type. */
const SUPPORTED_MEDIA: Readonly<Record<string, readonly string[]>> = {
  image: ["image/jpeg", "image/png"],
  video: ["video/mp4", "video/3gpp"],
  audio: ["audio/aac", "audio/amr", "audio/mpeg", "audio/mp4", "audio/ogg"],
  sticker: ["image/webp"],
};
const MEDIA_LIMIT_BYTES: Readonly<Record<string, number>> = {
  image: 5 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  sticker: 500 * 1024,
  document: 100 * 1024 * 1024,
};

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
    try {
      const context = await this.#ports.resolveOutboundContext(intent);
      if (!isWhatsAppId(context.recipient)) {
        throw new MetaLocalFailureError("whatsapp_conversation_invalid");
      }
      const payload = intent.normalizedPayload;
      const messageType = stringValue(payload.messageType) ?? "text";
      const text = stringValue(payload.textContent) ?? "";
      const replyTo = stringValue(payload.replyToExternalMessageId);
      const message: Record<string, unknown> = {
        recipient_type: "individual",
        to: context.recipient,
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
          const wanted = messageType === "voice" ? "audio" : messageType;
          // WhatsApp takes a narrow set of formats as playable media and
          // anything at all as a document. A file outside the set (a WebM
          // voice note, a GIF) is delivered as a document rather than lost.
          const kind =
            wanted === "document" ||
            SUPPORTED_MEDIA[wanted]?.includes(contentType)
              ? wanted
              : "document";
          if (file.data.byteLength > (MEDIA_LIMIT_BYTES[kind] ?? 0)) {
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
      const messageId = await sendWhatsAppMessage(
        this.#graph,
        context.accessToken,
        context.phoneNumberId,
        message,
      );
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
      return classifyMetaSendFailure(error, {
        prefix: "whatsapp",
        knownCodes: WHATSAPP_ERROR_CODES,
        sendAttempted,
      });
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
    try {
      const context = await this.#ports.resolveOutboundContext(action);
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
      if (!isWhatsAppId(context.recipient)) {
        throw new MetaLocalFailureError("whatsapp_conversation_invalid");
      }
      if (!metaMessagingWindow(context.lastInboundAt, this.#now()).open) {
        throw new MetaLocalFailureError("whatsapp_window_closed");
      }
      await sendWhatsAppMessage(
        this.#graph,
        context.accessToken,
        context.phoneNumberId,
        {
          recipient_type: "individual",
          to: context.recipient,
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
