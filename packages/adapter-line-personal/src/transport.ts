import type {
  ChannelActionIntent,
  OutboundMessageIntent,
  ProviderActionResult,
  ProviderSendResult,
} from "@wateaminbox/shared";
import type { LineMediaInput } from "./session.js";

/**
 * Outcomes this adapter can call final without hearing from LINE.
 *
 * Everything else is `uncertain`: LINE has no send idempotency key, so a
 * request that died on the wire may still have been delivered, and retrying
 * it would post the same message twice.
 */
export const LINE_LOCAL_FAILURE_CODES = [
  /** The account's stored session could not be decrypted at all. */
  "line_credential_unavailable",
  /** The keyring this process was started with cannot open the session. */
  "line_credential_key_unavailable",
  /** No stored session: the account has never signed in here. */
  "line_session_missing",
  /** The conversation is gone, archived, or not a LINE thread. */
  "line_conversation_unavailable",
  /** The stored thread id is not a LINE chat id. */
  "line_conversation_invalid",
  /** The message carries no media, though its type requires some. */
  "line_attachment_missing",
  /** LINE refused the request outright, so nothing was delivered. */
  "line_request_rejected",
  /** The account is paused, signed out or archived: nothing can be sent. */
  "line_account_not_connected",
] as const;

export type LineLocalFailureCode = (typeof LINE_LOCAL_FAILURE_CODES)[number];

export class LineLocalFailureError extends Error {
  constructor(readonly code: LineLocalFailureCode) {
    super(code);
    this.name = "LineLocalFailureError";
  }
}

export interface LineOutboundTarget {
  companyId: string;
  channelAccountId: string;
  conversationId: string;
}

export interface LineOutboundContext {
  /** The LINE chat mid the conversation mirrors. */
  chatMid: string;
  /**
   * The account's status, so a send can tell "no session on this replica"
   * (retry) from "this account is not connected at all" (final).
   */
  accountStatus?: string;
}

/** The part of a live session an outbound send needs. */
export interface LineSessionSender {
  sendText(chatMid: string, text: string): Promise<{ messageId: string }>;
  sendImage(
    chatMid: string,
    image: LineMediaInput,
  ): Promise<{ messageId: string }>;
}

/**
 * The host-owned half of sending.
 *
 * Credential decryption, tenant database access, media storage and the set of
 * live sessions all live with the application; this package keeps only what
 * LINE itself demands of a send.
 */
export interface LineTransportPorts {
  resolveOutboundContext(
    target: LineOutboundTarget,
  ): Promise<LineOutboundContext>;
  /** The stored bytes of one attachment, for an upload. */
  readAttachment(
    companyId: string,
    attachment: Record<string, unknown> | undefined,
  ): Promise<LineMediaInput & { contentType: string }>;
  /**
   * The live session for this account on this replica, when it holds one.
   *
   * A personal LINE account can only be signed in once, so exactly one
   * replica listens to it; a send that lands anywhere else has to be retried
   * there rather than reported as a provider failure.
   */
  getSession(target: LineOutboundTarget): LineSessionSender | null;
}

export interface LineOutboundTransport {
  send(intent: OutboundMessageIntent): Promise<ProviderSendResult>;
  perform(action: ChannelActionIntent): Promise<ProviderActionResult>;
}

export class LineSessionTransport implements LineOutboundTransport {
  readonly #ports: LineTransportPorts;

  constructor(ports: LineTransportPorts) {
    this.#ports = ports;
  }

  async send(intent: OutboundMessageIntent): Promise<ProviderSendResult> {
    try {
      const context = await this.#ports.resolveOutboundContext(intent);
      const session = this.#ports.getSession(intent);
      if (!session) {
        if (context.accountStatus && context.accountStatus !== "connected") {
          // A paused or signed-out account will never gain a session by
          // waiting: retrying forever leaves the message pending in the inbox
          // with no error to show for it.
          return {
            outcome: "permanent_failure",
            errorCode: "line_account_not_connected",
          };
        }
        // Connected but no session here: the session lives on one replica, so
        // this queue entry belongs to another one.
        return {
          outcome: "transient_failure",
          errorCode: "line_session_not_ready",
          retryAfterMs: 5_000,
        };
      }
      const payload = intent.normalizedPayload;
      const messageType = stringValue(payload.messageType) ?? "text";
      if (messageType === "text") {
        const sent = await session.sendText(
          context.chatMid,
          stringValue(payload.textContent) ?? "",
        );
        return confirmed(context.chatMid, sent.messageId);
      }
      if (messageType === "image") {
        const media = await this.#ports.readAttachment(
          intent.companyId,
          firstAttachment(payload.attachments),
        );
        const sent = await session.sendImage(context.chatMid, {
          data: media.data,
          mimeType: media.contentType || media.mimeType,
          ...(media.fileName ? { fileName: media.fileName } : {}),
        });
        return confirmed(context.chatMid, sent.messageId);
      }
      return {
        outcome: "permanent_failure",
        errorCode: "line_message_type_unsupported",
      };
    } catch (error) {
      return classifyLineSendFailure(error);
    }
  }

  async perform(action: ChannelActionIntent): Promise<ProviderActionResult> {
    // v1 sends text and images. Editing, deleting for everyone and reactions
    // all exist in the protocol, but none of them has been exercised against
    // LINE, and answering "unsupported" is the only honest option until they
    // have been.
    void action;
    return { outcome: "unsupported", errorCode: "line_action_unsupported" };
  }
}

function confirmed(
  chatMid: string,
  messageId: string,
): Extract<ProviderSendResult, { outcome: "accepted" | "confirmed" }> {
  return {
    outcome: "confirmed",
    externalMessageId: messageId,
    // The same scope inbound messages use, so an echo of this send updates
    // the message that was queued instead of adding a second one.
    externalIdentityScope: `line-chat:${chatMid}`,
  };
}

/**
 * Decide what a failed send means.
 *
 * The order matters. A local code is ours and final. A server rejection is
 * LINE's and also final, because LINE answered - it did not deliver. Anything
 * else may have been accepted before the request broke, and LINE cannot be
 * asked whether it was.
 */
export function classifyLineSendFailure(
  error: unknown,
): Extract<
  ProviderSendResult,
  { outcome: "transient_failure" | "permanent_failure" | "uncertain" }
> {
  const code =
    error instanceof LineLocalFailureError
      ? error.code
      : error instanceof Error
        ? error.message
        : "";
  if (code === "line_session_not_ready") {
    return {
      outcome: "transient_failure",
      errorCode: "line_session_not_ready",
      retryAfterMs: 5_000,
    };
  }
  if ((LINE_LOCAL_FAILURE_CODES as readonly string[]).includes(code)) {
    return {
      outcome: "permanent_failure",
      errorCode: code,
    };
  }
  // linejs wraps a refused talk request in an InternalError whose data holds
  // LINE's own error code. An answer that carries one is a rejection.
  const data = (error as { data?: { code?: unknown } } | null)?.data;
  if (typeof data?.code === "string" && data.code.length > 0) {
    return {
      outcome: "permanent_failure",
      errorCode: "line_request_rejected",
    };
  }
  return {
    outcome: "uncertain",
    errorCode: "line_send_outcome_unknown",
  };
}

function firstAttachment(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) && value[0] && typeof value[0] === "object"
    ? (value[0] as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
