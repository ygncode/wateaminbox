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
  type MetaGraphClient,
  MetaGraphError,
  metaRetryAfterMs,
} from "../core/graph.js";
import { isRecord } from "../core/webhook.js";
import {
  INSTAGRAM_IMAGE_LIMIT_BYTES,
  INSTAGRAM_MEDIA_LIMIT_BYTES,
  type InstagramAttachmentType,
  type InstagramMessagingType,
  type InstagramSendRequest,
  type InstagramSenderAction,
  sendInstagramMessage,
  sendInstagramSenderAction,
} from "./api.js";
import { INSTAGRAM_MESSAGE_SCOPE, isInstagramScopedId } from "./normalize.js";
import { INSTAGRAM_WINDOW_CLOSED_CODE, instagramSendWindow } from "./window.js";

/** Where one conversation's outbound traffic goes, resolved by the host. */
export interface InstagramOutboundContext {
  accessToken: string;
  /** The node messages are posted to: the linked Page's ID. */
  sendNodeId: string;
  /** The person's Instagram-scoped ID. */
  recipient: string;
  /** When the person last wrote, or null when they never have. */
  lastInboundAt: string | null;
  /**
   * The account opted into the `HUMAN_AGENT` tag, which needs the Human
   * Agent permission on the Meta app.
   */
  humanAgent: boolean;
}

export interface InstagramOutboundTarget {
  companyId: string;
  channelAccountId: string;
  conversationId: string;
}

/**
 * A stored file, as Instagram will fetch it.
 *
 * Instagram takes media by URL only, so the host hands over a short-lived
 * link to the object rather than its bytes. The link must be reachable from
 * the Internet.
 */
export interface InstagramOutboundMedia {
  url: string;
  contentType: string;
  byteSize: number;
}

/**
 * The host-owned half of outbound sending: credentials, the conversation
 * lookup and media storage stay with the application. Failures the host can
 * name are thrown as `MetaLocalFailureError`.
 */
export interface InstagramTransportPorts {
  resolveOutboundContext(
    target: InstagramOutboundTarget,
  ): Promise<InstagramOutboundContext>;
  resolveAttachment(
    companyId: string,
    attachment: Record<string, unknown> | undefined,
  ): Promise<InstagramOutboundMedia>;
  /**
   * Note an Instagram message that is part of this send but not the one the
   * stored message is named after: a caption sent ahead of its file, or the
   * earlier pieces of a long text. Without it the echo of that part would be
   * taken for a message somebody typed in the Instagram app. The host also
   * keeps it with the intent, in order, which is what lets a later Retry
   * skip the parts the customer already has (`META_DELIVERED_PARTS_KEY`).
   */
  recordPartMessageId?(
    intent: OutboundMessageIntent,
    messageId: string,
  ): Promise<void>;
  /**
   * Meta said the access token is dead. The host checks it is still the
   * account's current token before it marks the account as needing a new one.
   */
  onTokenInvalid?(
    target: InstagramOutboundTarget,
    accessToken: string,
  ): Promise<void>;
}

/**
 * Instagram refuses a text longer than 1000 bytes of UTF-8. The composer is
 * told this many characters; a text that is longer in bytes (most scripts
 * other than Latin) is delivered as several messages.
 */
export const INSTAGRAM_TEXT_LIMIT = 1000;
const INSTAGRAM_TEXT_LIMIT_BYTES = 1000;
/** A text is never cut into more messages than this. */
const MAX_TEXT_PARTS = 5;

/** The only reaction the Messenger Platform lets an account send. */
export const INSTAGRAM_REACTION_EMOJIS = ["\u2764\uFE0F"] as const;

/**
 * What Instagram plays for each attachment type, by content type. Anything
 * else is refused before Meta is contacted: Instagram has no generic "file"
 * for an account reached through its Page.
 */
const MEDIA_FORMATS: Readonly<
  Record<InstagramAttachmentType, readonly string[]>
> = {
  image: ["image/jpeg", "image/png"],
  video: [
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "video/ogg",
    "video/x-msvideo",
    "video/avi",
  ],
  audio: [
    "audio/aac",
    "audio/mp4",
    "audio/x-m4a",
    "audio/m4a",
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
  ],
};

/** Every content type the transport will send, for the composer. */
export const INSTAGRAM_ACCEPTED_CONTENT_TYPES: readonly string[] =
  Object.values(MEDIA_FORMATS).flat();

/**
 * Send API error codes worth a name of their own, because an operator can
 * act on each differently.
 */
export const INSTAGRAM_SEND_ERROR_CODES: Readonly<Record<number, string>> = {
  10: "instagram_permission_denied",
  200: "instagram_permission_denied",
  230: "instagram_permission_denied",
  // The person blocked the account, or cannot be messaged any more.
  551: "instagram_recipient_unavailable",
  100: "instagram_request_invalid",
};

/**
 * Subcodes that say more than their code does. 2018278: outside the allowed
 * window after all (clocks differ, or the Human Agent permission is
 * missing). 2534022: the same, in Instagram's own numbering. 2018108 ("this
 * person can't receive your messages right now"), 2018001 and 2534014: the
 * person cannot be found or reached. 2534068: a feature Meta
 * has not switched on for this account.
 */
const INSTAGRAM_SEND_ERROR_SUBCODES: Readonly<Record<number, string>> = {
  2018278: INSTAGRAM_WINDOW_CLOSED_CODE,
  2018108: "instagram_recipient_unavailable",
  2534022: INSTAGRAM_WINDOW_CLOSED_CODE,
  2018001: "instagram_recipient_unavailable",
  2534014: "instagram_recipient_unavailable",
  1545041: "instagram_recipient_unavailable",
  2018109: "instagram_media_rejected",
  2018047: "instagram_media_rejected",
  2018008: "instagram_media_rejected",
  2534068: "instagram_feature_unavailable",
};

/** Operations `perform` carries out; each is a Send API sender action. */
const SENDER_ACTIONS: ReadonlySet<string> = new Set([
  "reaction",
  "mark_read",
  "typing",
]);

export class InstagramTransport implements MetaOutboundTransport {
  readonly #graph: MetaGraphClient;
  readonly #ports: InstagramTransportPorts;
  readonly #now: () => Date;

  constructor(
    graph: MetaGraphClient,
    ports: InstagramTransportPorts,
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
    // Parts an earlier attempt delivered. They are not sent again.
    const alreadyDelivered = metaDeliveredPartCount(intent.normalizedPayload);
    let partsDelivered = alreadyDelivered;
    let accessToken: string | undefined;
    try {
      const context = await this.#ports.resolveOutboundContext(intent);
      accessToken = context.accessToken;
      if (!isInstagramScopedId(context.recipient)) {
        throw new MetaLocalFailureError("instagram_conversation_invalid");
      }
      // Enforced here as well as where the message was composed: a scheduled
      // message or an automation reaches this by another road.
      const request: InstagramSendRequest = {
        sendNodeId: context.sendNodeId,
        recipient: context.recipient,
        messaging: this.#messagingType(context),
      };
      const payload = intent.normalizedPayload;
      const messageType = stringValue(payload.messageType) ?? "text";
      const text = stringValue(payload.textContent) ?? "";
      const pieces = text.trim() ? splitInstagramText(text) : [];
      if (pieces.length > MAX_TEXT_PARTS) {
        throw new MetaLocalFailureError("instagram_text_too_long");
      }
      const sendText = async (piece: string): Promise<string> => {
        sendAttempted = true;
        return sendInstagramMessage(this.#graph, context.accessToken, request, {
          text: piece,
        });
      };
      /** A part that is not the message's own ID: noted, never fatal. */
      const delivered = async (messageId: string) => {
        partsDelivered += 1;
        try {
          await this.#ports.recordPartMessageId?.(intent, messageId);
        } catch {
          // Only costs the echo its shortcut; the host has another way.
        }
      };

      let messageId: string;
      if (messageType === "text") {
        if (pieces.length === 0) {
          throw new MetaLocalFailureError("instagram_message_empty");
        }
        for (const piece of pieces.slice(0, -1).slice(alreadyDelivered)) {
          await delivered(await sendText(piece));
        }
        messageId = await sendText(pieces[pieces.length - 1]!);
      } else if (["image", "video", "audio", "voice"].includes(messageType)) {
        const media = await this.#ports.resolveAttachment(
          intent.companyId,
          firstAttachment(payload.attachments),
        );
        const contentType = baseType(media.contentType);
        // The file's own type decides, not the button it was attached with:
        // a video picked as a "photo" is still sent as a video.
        const kind = (
          Object.keys(MEDIA_FORMATS) as InstagramAttachmentType[]
        ).find((candidate) => MEDIA_FORMATS[candidate].includes(contentType));
        if (!kind) {
          throw new MetaLocalFailureError("instagram_media_format_unsupported");
        }
        if (
          media.byteSize >
          (kind === "image"
            ? INSTAGRAM_IMAGE_LIMIT_BYTES
            : INSTAGRAM_MEDIA_LIMIT_BYTES)
        ) {
          throw new MetaLocalFailureError("instagram_media_too_large");
        }
        // Instagram attachments carry no caption. It goes first, as a
        // message of its own, so it reads above the file it describes.
        for (const piece of pieces.slice(alreadyDelivered)) {
          await delivered(await sendText(piece));
        }
        sendAttempted = true;
        messageId = await sendInstagramMessage(
          this.#graph,
          context.accessToken,
          request,
          { attachment: { type: kind, url: media.url } },
        );
      } else {
        throw new MetaLocalFailureError("instagram_message_type_unsupported");
      }
      return {
        // The Send API answers once Instagram has taken the message; there
        // is no later "sent" webhook to wait for. A read receipt moves it on
        // from here.
        outcome: "confirmed",
        externalMessageId: messageId,
        externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
      };
    } catch (error) {
      await this.#reportInvalidToken(error, intent, accessToken);
      const failure = classifyInstagramFailure(error, sendAttempted);
      // An "uncertain" outcome is not looked into here. There is no
      // idempotency key to retry with; the echo Instagram delivers for a
      // message that did go out is what settles it, and the host holds that
      // echo until this send has an outcome.
      if (partsDelivered > 0 && failure.outcome !== "uncertain") {
        // Whatever stopped the rest, the customer has the first part, and
        // the sender is told exactly that. The message is failed rather
        // than retried by the queue; a person's Retry sends only what is
        // still missing.
        return {
          outcome: "permanent_failure",
          errorCode: "instagram_partially_sent",
        };
      }
      return failure;
    }
  }

  async perform(action: ChannelActionIntent): Promise<ProviderActionResult> {
    if (!SENDER_ACTIONS.has(action.operation)) {
      // The Send API can neither edit nor delete a sent message.
      return {
        outcome: "unsupported",
        errorCode: "instagram_action_unsupported",
      };
    }
    let accessToken: string | undefined;
    try {
      let senderAction: InstagramSenderAction;
      if (action.operation === "reaction") {
        const target = reactionTarget(action.payload.externalMessageId);
        if (!target) {
          return {
            outcome: "permanent_failure",
            errorCode: "instagram_message_id_missing",
          };
        }
        const emoji = stringValue(action.payload.emoji);
        if (!emoji) {
          senderAction = { action: "unreact", messageId: target };
        } else if (stripVariation(emoji) === "\u2764") {
          senderAction = {
            action: "react",
            messageId: target,
            reaction: "love",
          };
        } else {
          return {
            outcome: "permanent_failure",
            errorCode: "instagram_reaction_unsupported",
          };
        }
      } else if (action.operation === "mark_read") {
        senderAction = { action: "mark_seen" };
      } else {
        senderAction = {
          action:
            action.payload.isTyping === false ? "typing_off" : "typing_on",
        };
      }
      const context = await this.#ports.resolveOutboundContext(action);
      accessToken = context.accessToken;
      if (!isInstagramScopedId(context.recipient)) {
        throw new MetaLocalFailureError("instagram_conversation_invalid");
      }
      // Sender actions are allowed only inside the standard window; the
      // HUMAN_AGENT tag applies to messages, not to them.
      if (this.#messagingType(context).messagingType !== "RESPONSE") {
        throw new MetaLocalFailureError(INSTAGRAM_WINDOW_CLOSED_CODE);
      }
      await sendInstagramSenderAction(
        this.#graph,
        context.accessToken,
        context.sendNodeId,
        context.recipient,
        senderAction,
      );
      return { outcome: "confirmed" };
    } catch (error) {
      await this.#reportInvalidToken(error, action, accessToken);
      const failure = toMetaActionFailure(
        // Reacting, or showing "typing" or "seen", twice changes nothing, so
        // an unanswered request may simply be repeated.
        classifyInstagramFailure(error, false),
      );
      // A "seen" mark or a typing signal is a courtesy of the moment. One
      // that could not be given is dropped, never queued to be given late.
      return action.operation !== "reaction" &&
        failure.outcome === "transient_failure"
        ? { outcome: "permanent_failure", errorCode: failure.errorCode }
        : failure;
    }
  }

  async #reportInvalidToken(
    error: unknown,
    target: InstagramOutboundTarget,
    accessToken: string | undefined,
  ): Promise<void> {
    if (accessToken && error instanceof MetaGraphError && error.tokenInvalid) {
      await this.#ports
        .onTokenInvalid?.(target, accessToken)
        .catch(() => undefined);
    }
  }

  #messagingType(context: InstagramOutboundContext): InstagramMessagingType {
    const window = instagramSendWindow(
      context.lastInboundAt,
      this.#now(),
      context.humanAgent,
    );
    if (window.mode === "standard") return { messagingType: "RESPONSE" };
    if (window.mode === "human_agent") {
      return { messagingType: "MESSAGE_TAG", tag: "HUMAN_AGENT" };
    }
    throw new MetaLocalFailureError(INSTAGRAM_WINDOW_CLOSED_CODE);
  }
}

/** The one subcode of error 613 that means "slow down and try again". */
const THROTTLED_SUBCODE = 2534040;

function classifyInstagramFailure(error: unknown, sendAttempted: boolean) {
  if (
    error instanceof MetaGraphError &&
    error.kind === "http" &&
    error.code === 613
  ) {
    // 613 covers both a passing throttle and a restriction Meta placed on
    // the account. Only the first is worth repeating; a restricted account
    // retried every minute sends nothing, and delivers stale replies the day
    // the restriction lifts.
    return error.subcode === THROTTLED_SUBCODE
      ? {
          outcome: "transient_failure" as const,
          errorCode: "instagram_rate_limited",
          retryAfterMs: metaRetryAfterMs(error),
        }
      : {
          outcome: "permanent_failure" as const,
          errorCode: "instagram_sending_restricted",
        };
  }
  if (
    error instanceof MetaGraphError &&
    error.kind === "http" &&
    error.subcode !== undefined &&
    !error.rateLimited &&
    !error.tokenInvalid
  ) {
    const named = INSTAGRAM_SEND_ERROR_SUBCODES[error.subcode];
    if (named) {
      return { outcome: "permanent_failure" as const, errorCode: named };
    }
  }
  return classifyMetaSendFailure(error, {
    prefix: "instagram",
    knownCodes: INSTAGRAM_SEND_ERROR_CODES,
    sendAttempted,
  });
}

const encoder = new TextEncoder();

function graphemes(value: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    return Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value),
      (part) => part.segment,
    );
  }
  // By code point at least, so a surrogate pair is never cut in half.
  return Array.from(value);
}

/**
 * Cut a text into messages Instagram will take.
 *
 * Instagram's limit is in bytes, so a text within the character limit can
 * still be too long in a script that needs several bytes per character.
 * Cuts fall on whitespace where there is some, and never inside a character.
 */
export function splitInstagramText(
  text: string,
  limitBytes: number = INSTAGRAM_TEXT_LIMIT_BYTES,
): string[] {
  const size = (value: string) => encoder.encode(value).byteLength;
  const whole = text.trim();
  if (!whole) return [];
  if (size(whole) <= limitBytes) return [whole];
  const pieces: string[] = [];
  let current = "";
  const flush = () => {
    const piece = current.trim();
    if (piece) pieces.push(piece);
    current = "";
  };
  // Words with the whitespace that follows them, so nothing is lost.
  for (const token of whole.match(/\S+\s*/g) ?? []) {
    if (size(current + token.trimEnd()) <= limitBytes) {
      current += token;
      continue;
    }
    flush();
    if (size(token.trimEnd()) <= limitBytes) {
      current = token;
      continue;
    }
    // One unbroken run longer than a message: cut between characters.
    for (const character of graphemes(token)) {
      if (size(current + character) > limitBytes) flush();
      current += character;
    }
  }
  flush();
  return pieces;
}

/**
 * The message a reaction points at, as Instagram knows it.
 *
 * Some stored IDs are this application's own: a further attachment of one
 * message (`<mid>:a1`) answers to its message, and a button tap or a link
 * visit without a message ID cannot be reacted to at all.
 */
function reactionTarget(value: unknown): string | undefined {
  const id = stringValue(value);
  if (!id) return undefined;
  if (id.startsWith("postback:") || id.startsWith("referral:")) {
    return undefined;
  }
  return id.replace(/:a\d+$/, "");
}

function stripVariation(value: string): string {
  return value.replace(/\uFE0F/g, "");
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
