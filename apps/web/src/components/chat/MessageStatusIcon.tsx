import type { Message } from "@wateaminbox/shared";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

// Error code to translation key + English fallback mapping
const ERROR_MESSAGES: Record<string, [key: string, fallback: string]> = {
  messenger_window_closed: [
    "chat.sendErrors.messengerWindowClosed",
    "The Messenger reply window has closed. Wait for the customer to write again.",
  ],
  messenger_recipient_unavailable: [
    "chat.sendErrors.messengerRecipientUnavailable",
    "This person can’t receive your Messenger messages right now.",
  ],
  messenger_token_invalid: [
    "chat.sendErrors.messengerTokenInvalid",
    "The Page token is no longer valid. Connect the same Page with a new token in Settings → Connections.",
  ],
  messenger_credential_unavailable: [
    "chat.sendErrors.messengerTokenInvalid",
    "The Page token is no longer valid. Connect the same Page with a new token in Settings → Connections.",
  ],
  messenger_credential_key_unavailable: [
    "chat.sendErrors.messengerTokenInvalid",
    "The Page token is no longer valid. Connect the same Page with a new token in Settings → Connections.",
  ],
  messenger_sending_restricted: [
    "chat.sendErrors.messengerSendingRestricted",
    "Meta has restricted sending on Messenger. Check the Page’s status before trying again.",
  ],
  messenger_account_restricted: [
    "chat.sendErrors.messengerSendingRestricted",
    "Meta has restricted sending on Messenger. Check the Page’s status before trying again.",
  ],
  messenger_permission_denied: [
    "chat.sendErrors.messengerPermissionDenied",
    "Meta denied this action. Check the app’s permissions and the Page token.",
  ],
  messenger_media_rejected: [
    "chat.sendErrors.messengerMediaRejected",
    "Messenger did not accept this file. Try a different format.",
  ],
  messenger_media_too_large: [
    "chat.sendErrors.messengerMediaTooLarge",
    "This file exceeds Messenger’s 25 MB limit.",
  ],
  messenger_attachment_missing: [
    "chat.sendErrors.messengerAttachmentMissing",
    "The file is no longer available. Attach it again.",
  ],
  messenger_attachment_unavailable: [
    "chat.sendErrors.messengerAttachmentMissing",
    "The file is no longer available. Attach it again.",
  ],
  messenger_attachment_failed_after_caption: [
    "chat.sendErrors.messengerAttachmentFailedAfterCaption",
    "The caption was sent, but the file wasn’t. Send the file without the caption.",
  ],
  messenger_conversation_invalid: [
    "chat.sendErrors.messengerConversationUnavailable",
    "This Messenger conversation is unavailable. Check the connection and try again.",
  ],
  messenger_conversation_unavailable: [
    "chat.sendErrors.messengerConversationUnavailable",
    "This Messenger conversation is unavailable. Check the connection and try again.",
  ],
  messenger_text_too_long: [
    "chat.sendErrors.messengerTextTooLong",
    "Messenger messages can contain up to 2,000 characters.",
  ],
  messenger_request_invalid: [
    "chat.sendErrors.messengerRequestRejected",
    "Messenger rejected this message. Check its contents before trying again.",
  ],
  messenger_request_rejected: [
    "chat.sendErrors.messengerRequestRejected",
    "Messenger rejected this message. Check its contents before trying again.",
  ],
  messenger_message_empty: [
    "chat.sendErrors.messengerRequestRejected",
    "Messenger rejected this message. Check its contents before trying again.",
  ],
  messenger_message_type_unsupported: [
    "chat.sendErrors.messengerRequestRejected",
    "Messenger rejected this message. Check its contents before trying again.",
  ],
  messenger_rate_limited: [
    "chat.sendErrors.rateLimit",
    "Too many messages. Please try again later",
  ],
  messenger_error: [
    "chat.sendErrors.messengerRequestRejected",
    "Messenger rejected this message. Check its contents before trying again.",
  ],
  delivery_timeout: [
    "chat.sendErrors.deliveryTimeout",
    "Message delivery timed out",
  ],
  network_error: ["chat.sendErrors.networkError", "Network error occurred"],
  rate_limit: [
    "chat.sendErrors.rateLimit",
    "Too many messages. Please try again later",
  ],
  unknown: ["chat.sendErrors.unknown", "Failed to send message"],
};

export function getErrorMessage(
  t: TFunction,
  error?: string,
  customErrorMessage?: string,
): string {
  if (customErrorMessage) return customErrorMessage;
  const code =
    error && /^messenger_error_\d+$/.test(error) ? "messenger_error" : error;
  const wording =
    code && Object.hasOwn(ERROR_MESSAGES, code)
      ? ERROR_MESSAGES[code]
      : undefined;
  const [key, fallback] = wording ?? ERROR_MESSAGES.unknown;
  return t(key, fallback);
}

interface MessageStatusIconProps {
  message: Message;
  isOwn: boolean;
}

/**
 * Renders the appropriate status icon for a message
 * (pending, sent, delivered, read, failed)
 */
export function MessageStatusIcon({ message, isOwn }: MessageStatusIconProps) {
  const { t } = useTranslation();

  if (!isOwn) return null;

  if (
    message.status === "pending" &&
    message.metadata?.error === "send_outcome_unknown"
  ) {
    const label = t(
      "chat.statusLabels.unconfirmed",
      "Delivery unconfirmed. Check the conversation before sending again.",
    );
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        className="inline-flex text-warning"
      >
        ?
      </span>
    );
  }

  switch (message.status) {
    case "pending":
      return (
        <span
          className="inline-flex"
          role="img"
          aria-label={t("chat.statusLabels.sending", "Sending")}
        >
          <svg
            className="h-4 w-4 text-current opacity-65"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6" stroke="currentColor" fill="none" />
          </svg>
        </span>
      );
    case "sent":
      return (
        <span
          className="inline-flex"
          role="img"
          aria-label={t("chat.statusLabels.sent", "Sent")}
        >
          <svg
            className="h-4 w-4 text-current opacity-65"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M5.5 11.5L2 8l1-1 2.5 2.5L11 4l1 1-6.5 6.5z" />
          </svg>
        </span>
      );
    case "delivered":
      return (
        <span
          className="inline-flex"
          role="img"
          aria-label={t("chat.statusLabels.delivered", "Delivered")}
        >
          <svg
            className="h-4 w-4 text-current opacity-65"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M5.5 11.5L2 8l1-1 2.5 2.5L11 4l1 1-6.5 6.5z" />
            <path d="M8.5 11.5L5 8l1-1 2.5 2.5L14 4l1 1-6.5 6.5z" />
          </svg>
        </span>
      );
    case "read":
      return (
        <span
          className="inline-flex"
          role="img"
          aria-label={t("chat.statusLabels.read", "Read")}
        >
          <svg
            className="h-4 w-4 text-info"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M5.5 11.5L2 8l1-1 2.5 2.5L11 4l1 1-6.5 6.5z" />
            <path d="M8.5 11.5L5 8l1-1 2.5 2.5L14 4l1 1-6.5 6.5z" />
          </svg>
        </span>
      );
    case "failed": {
      const errorMsg = getErrorMessage(
        t,
        message.metadata?.error,
        message.metadata?.errorMessage,
      );
      return (
        <div
          className="group/tooltip relative flex items-center"
          role="img"
          aria-label={t("chat.statusLabels.failedWithReason", {
            defaultValue: "Failed: {{reason}}",
            reason: errorMsg,
          })}
        >
          <svg
            className="h-4 w-4 text-danger"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6" stroke="currentColor" fill="none" />
            <path d="M8 4v5M8 11v1" />
          </svg>
          {/* Tooltip for failed messages */}
          <div
            className="absolute bottom-full end-0 mb-2 px-2 py-1 bg-muted text-white text-xs rounded whitespace-nowrap opacity-0 group-hover/tooltip:opacity-100 transition-opacity pointer-events-none z-10"
            aria-hidden="true"
          >
            {errorMsg}
          </div>
        </div>
      );
    }
    default:
      return null;
  }
}
