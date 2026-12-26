import type {
  ChannelActionIntent,
  OutboundMessageIntent,
  ProviderActionResult,
  ProviderSendResult,
} from "@wateaminbox/shared";
import {
  type MetaOutboundTransport,
  metaDeliveredPartCount,
} from "../core/adapter.js";
import {
  classifyMetaSendFailure,
  MetaLocalFailureError,
  toMetaActionFailure,
} from "../core/errors.js";
import {
  isMetaObjectId,
  type MetaGraphClient,
  MetaGraphError,
  metaRetryAfterMs,
} from "../core/graph.js";
import { isRecord } from "../core/webhook.js";
import {
  MESSENGER_ATTACHMENT_LIMIT_BYTES,
  type MessengerAttachmentType,
  type MessengerMessagingType,
  type MessengerSenderAction,
  type MessengerSendRequest,
  sendMessengerAttachment,
  sendMessengerSenderAction,
  sendMessengerText,
} from "./api.js";
import {
  isMessengerPsid,
  MESSENGER_MESSAGE_SCOPE,
  MESSENGER_SEND_METADATA_PREFIX,
} from "./normalize.js";
import { MESSENGER_WINDOW_CLOSED_CODE, messengerSendWindow } from "./window.js";

/** Where one conversation's outbound traffic goes, resolved by the host. */
export interface MessengerOutboundContext {
  accessToken: string;
  pageId: string;
  /** The person's Page-scoped ID. */
  recipient: string;
  /** When the person last wrote, or null when they never have. */
  lastInboundAt: string | null;
  /**
   * The account opted into the `HUMAN_AGENT` tag, which needs the Human
   * Agent permission on the Meta app.
   */
  humanAgent: boolean;
}

export interface MessengerOutboundTarget {
  companyId: string;
  channelAccountId: string;
  conversationId: string;
}

export interface MessengerOutboundFile {
  data: Uint8Array;
  contentType: string;
  fileName?: string;
}

/**
 * The host-owned half of outbound sending: credentials, the conversation
 * lookup and media storage stay with the application. Failures the host can
 * name are thrown as `MetaLocalFailureError`.
 */
export interface MessengerTransportPorts {
  resolveOutboundContext(
    target: MessengerOutboundTarget,
  ): Promise<MessengerOutboundContext>;
  readAttachment(
    companyId: string,
    attachment: Record<string, unknown> | undefined,
  ): Promise<MessengerOutboundFile>;
  /**
   * Note a Messenger message that is part of this send but not the one the
   * stored message is named after: the caption sent ahead of a file. The
   * host keeps it with the intent, which is what lets a later Retry skip
   * the caption (see `META_DELIVERED_PARTS_KEY`), and with the message, so a
   * receipt naming the caption is understood.
   */
  recordPartMessageId?(
    intent: OutboundMessageIntent,
    messageId: string,
  ): Promise<void>;
  /** The host checks the token is still current before disabling the account. */
  onTokenInvalid?(
    target: MessengerOutboundTarget,
    accessToken: string,
  ): Promise<void>;
}

/** Messenger refuses a text longer than this (UTF-8 characters). */
export const MESSENGER_TEXT_LIMIT = 2000;

/**
 * Send API error codes worth a name of their own, because an operator can
 * act on each differently.
 */
export const MESSENGER_SEND_ERROR_CODES: Readonly<Record<number, string>> = {
  10: "messenger_permission_denied",
  200: "messenger_permission_denied",
  230: "messenger_permission_denied",
  // The person blocked the Page, deleted the conversation or left Messenger.
  551: "messenger_recipient_unavailable",
  100: "messenger_request_invalid",
  2022: "messenger_account_restricted",
};

/**
 * https://developers.facebook.com/docs/messenger-platform/error-codes/
 * Policy enforcement and recipient unavailability are not throughput errors.
 */
const MESSENGER_SEND_ERROR_SUBCODES: Readonly<Record<number, string>> = {
  2018278: MESSENGER_WINDOW_CLOSED_CODE,
  2018108: "messenger_recipient_unavailable",
  1893063: "messenger_account_restricted",
  1545041: "messenger_recipient_unavailable",
  2018001: "messenger_recipient_unavailable",
  2018109: "messenger_media_rejected",
  2018047: "messenger_media_rejected",
  2018008: "messenger_media_rejected",
};

const ATTACHMENT_TYPES: Readonly<Record<string, MessengerAttachmentType>> = {
  image: "image",
  video: "video",
  audio: "audio",
  voice: "audio",
  document: "file",
};

/** Operations `perform` carries out; each is a Send API sender action. */
const SENDER_ACTIONS: ReadonlySet<string> = new Set(["typing", "mark_read"]);

export class MessengerTransport implements MetaOutboundTransport {
  readonly #graph: MetaGraphClient;
  readonly #ports: MessengerTransportPorts;
  readonly #now: () => Date;

  constructor(
    graph: MetaGraphClient,
    ports: MessengerTransportPorts,
    now: () => Date = () => new Date(),
  ) {
    this.#graph = graph;
    this.#ports = ports;
    this.#now = now;
  }

  async send(intent: OutboundMessageIntent): Promise<ProviderSendResult> {
    // Everything before a request that delivers something is safe to retry;
    // after one, a blind retry could deliver it twice.
    let sendAttempted = false;
    // An earlier attempt may have delivered the caption already; the
    // customer must not get it twice.
    let captionDelivered = metaDeliveredPartCount(intent.normalizedPayload) > 0;
    let accessToken: string | undefined;
    try {
      const context = await this.#ports.resolveOutboundContext(intent);
      accessToken = context.accessToken;
      if (
        !isMessengerPsid(context.recipient) ||
        !isMetaObjectId(context.pageId)
      ) {
        throw new MetaLocalFailureError("messenger_conversation_invalid");
      }
      // Enforced here as well as where the message was composed: a scheduled
      // message or an automation reaches this by another road.
      const messaging = this.#messagingType(context);
      const payload = intent.normalizedPayload;
      const messageType = stringValue(payload.messageType) ?? "text";
      const text = stringValue(payload.textContent) ?? "";
      if (text.length > MESSENGER_TEXT_LIMIT) {
        throw new MetaLocalFailureError("messenger_text_too_long");
      }
      const request: MessengerSendRequest = {
        pageId: context.pageId,
        recipient: context.recipient,
        messaging,
        // Comes back on the echo, which is how the echo is known to be ours.
        metadata: `${MESSENGER_SEND_METADATA_PREFIX}${intent.id}`.slice(
          0,
          1000,
        ),
        replyToMessageId: replyTarget(payload.replyToExternalMessageId),
      };

      let messageId: string;
      if (messageType === "text") {
        if (!text.trim()) {
          throw new MetaLocalFailureError("messenger_message_empty");
        }
        sendAttempted = true;
        messageId = await sendMessengerText(
          this.#graph,
          context.accessToken,
          request,
          text,
        );
      } else {
        const type = Object.hasOwn(ATTACHMENT_TYPES, messageType)
          ? ATTACHMENT_TYPES[messageType]
          : undefined;
        if (!type) {
          throw new MetaLocalFailureError("messenger_message_type_unsupported");
        }
        const file = await this.#ports.readAttachment(
          intent.companyId,
          firstAttachment(payload.attachments),
        );
        if (file.data.byteLength > MESSENGER_ATTACHMENT_LIMIT_BYTES) {
          throw new MetaLocalFailureError("messenger_media_too_large");
        }
        const contentType = baseType(file.contentType);
        // A file whose bytes are not what its message type says (a PDF sent
        // as an image) is delivered as a file rather than refused.
        const kind =
          type !== "file" && contentType.startsWith(`${type}/`) ? type : "file";
        if (text.trim() && !captionDelivered) {
          // Messenger attachments carry no caption. It goes first, as a
          // message of its own, so it reads above the file it describes.
          sendAttempted = true;
          const captionId = await sendMessengerText(
            this.#graph,
            context.accessToken,
            // Marked apart: its echo proves the caption went out, not the
            // message it belongs to.
            { ...request, metadata: `${request.metadata}:caption` },
            text,
          );
          captionDelivered = true;
          try {
            await this.#ports.recordPartMessageId?.(intent, captionId);
          } catch {
            // Never fatal: the file still has to follow its caption.
          }
        }
        sendAttempted = true;
        messageId = await sendMessengerAttachment(
          this.#graph,
          context.accessToken,
          // The caption already answered the quoted message.
          captionDelivered
            ? { ...request, replyToMessageId: undefined }
            : request,
          {
            type: kind,
            data: file.data,
            contentType,
            fileName: file.fileName ?? "file",
          },
        );
      }
      return {
        // The Send API answers once Messenger has taken the message; there
        // is no later "sent" webhook to wait for. Delivery and read receipts
        // move it on from here.
        outcome: "confirmed",
        externalMessageId: messageId,
        externalIdentityScope: MESSENGER_MESSAGE_SCOPE,
      };
    } catch (error) {
      await this.#reportInvalidToken(error, intent, accessToken);
      const failure = classifyMessengerFailure(error, sendAttempted);
      if (captionDelivered && failure.outcome !== "uncertain") {
        // Whatever stopped the file, the customer has the caption, and the
        // sender is told exactly that. The message is failed rather than
        // retried by the queue; a person's Retry sends the file alone.
        return {
          outcome: "permanent_failure",
          errorCode: "messenger_attachment_failed_after_caption",
        };
      }
      return failure;
    }
  }

  async perform(action: ChannelActionIntent): Promise<ProviderActionResult> {
    if (!SENDER_ACTIONS.has(action.operation)) {
      // The Send API can neither edit nor delete a sent message, and gives
      // a Page no way to react to one.
      return {
        outcome: "unsupported",
        errorCode: "messenger_action_unsupported",
      };
    }
    let accessToken: string | undefined;
    try {
      const context = await this.#ports.resolveOutboundContext(action);
      accessToken = context.accessToken;
      if (
        !isMessengerPsid(context.recipient) ||
        !isMetaObjectId(context.pageId)
      ) {
        throw new MetaLocalFailureError("messenger_conversation_invalid");
      }
      // Sender actions are allowed only inside the standard window; the
      // HUMAN_AGENT tag applies to messages, not to them.
      if (this.#messagingType(context).messagingType !== "RESPONSE") {
        throw new MetaLocalFailureError(MESSENGER_WINDOW_CLOSED_CODE);
      }
      const senderAction: MessengerSenderAction =
        action.operation === "mark_read"
          ? "mark_seen"
          : action.payload.isTyping === false
            ? "typing_off"
            : "typing_on";
      await sendMessengerSenderAction(
        this.#graph,
        context.accessToken,
        context.pageId,
        context.recipient,
        senderAction,
      );
      return { outcome: "confirmed" };
    } catch (error) {
      await this.#reportInvalidToken(error, action, accessToken);
      return toMetaActionFailure(
        // Showing "typing" or "seen" twice changes nothing, so an unanswered
        // request is simply retried.
        classifyMessengerFailure(error, false),
      );
    }
  }

  async #reportInvalidToken(
    error: unknown,
    target: MessengerOutboundTarget,
    accessToken: string | undefined,
  ): Promise<void> {
    if (accessToken && error instanceof MetaGraphError && error.tokenInvalid) {
      await this.#ports
        .onTokenInvalid?.(target, accessToken)
        .catch(() => undefined);
    }
  }

  #messagingType(context: MessengerOutboundContext): MessengerMessagingType {
    const window = messengerSendWindow(
      context.lastInboundAt,
      this.#now(),
      context.humanAgent,
    );
    if (window.mode === "standard") return { messagingType: "RESPONSE" };
    if (window.mode === "human_agent") {
      return { messagingType: "MESSAGE_TAG", tag: "HUMAN_AGENT" };
    }
    throw new MetaLocalFailureError(MESSENGER_WINDOW_CLOSED_CODE);
  }
}

function classifyMessengerFailure(error: unknown, sendAttempted: boolean) {
  if (
    error instanceof MetaGraphError &&
    error.kind === "http" &&
    error.code === 613
  ) {
    // Only 2534040 explicitly means throttle and retry. Bare 613 and unknown
    // subcodes are ambiguous; fail closed rather than resending indefinitely.
    return error.subcode === 2534040
      ? {
          outcome: "transient_failure" as const,
          errorCode: "messenger_rate_limited",
          retryAfterMs: metaRetryAfterMs(error),
        }
      : {
          outcome: "permanent_failure" as const,
          errorCode: "messenger_sending_restricted",
        };
  }
  if (
    error instanceof MetaGraphError &&
    error.kind === "http" &&
    error.subcode !== undefined &&
    !error.tokenInvalid
  ) {
    const named = MESSENGER_SEND_ERROR_SUBCODES[error.subcode];
    if (named) {
      return { outcome: "permanent_failure" as const, errorCode: named };
    }
  }
  return classifyMetaSendFailure(error, {
    prefix: "messenger",
    knownCodes: MESSENGER_SEND_ERROR_CODES,
    sendAttempted,
  });
}

/**
 * The message a reply points at, as Messenger knows it.
 *
 * Some stored IDs are this application's own: a further attachment of one
 * message (`<mid>:a1`) answers to its message, and a postback or referral
 * without a message ID cannot be replied to at all.
 */
function replyTarget(value: unknown): string | undefined {
  const id = stringValue(value);
  if (!id) return undefined;
  if (id.startsWith("postback:") || id.startsWith("referral:")) {
    return undefined;
  }
  return id.replace(/:a\d+$/, "");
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
