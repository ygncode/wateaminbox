import type { Message } from "@wateaminbox/shared";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

// Error code to translation key + English fallback mapping
const ERROR_MESSAGES: Record<string, [key: string, fallback: string]> = {
  delivery_timeout: [
    "chat.sendErrors.deliveryTimeout",
    "Message delivery timed out",
  ],
  network_error: ["chat.sendErrors.networkError", "Network error occurred"],
  rate_limit: [
    "chat.sendErrors.rateLimit",
    "Too many messages. Please try again later",
  ],
  // Channel-neutral sends report the adapter's own code. The ones an
  // operator can act on get wording; the rest fall back to "unknown".
  whatsapp_window_closed: [
    "chat.sendErrors.windowClosed",
    "The 24-hour reply window has closed. Send a template instead",
  ],
  whatsapp_recipient_unreachable: [
    "chat.sendErrors.recipientUnreachable",
    "This number cannot be reached on WhatsApp",
  ],
  whatsapp_phone_not_registered: [
    "chat.sendErrors.recipientUnreachable",
    "This number cannot be reached on WhatsApp",
  ],
  whatsapp_recipient_opted_out: [
    "chat.sendErrors.recipientOptedOut",
    "This customer has opted out of marketing messages",
  ],
  whatsapp_marketing_limit_reached: [
    "chat.sendErrors.marketingLimit",
    "WhatsApp is limiting marketing messages to this customer for now",
  ],
  whatsapp_token_invalid: [
    "chat.sendErrors.tokenInvalid",
    "The account's access token is no longer valid. Reconnect the account",
  ],
  whatsapp_rate_limited: [
    "chat.sendErrors.rateLimit",
    "Too many messages. Please try again later",
  ],
  whatsapp_media_rejected: [
    "chat.sendErrors.mediaRejected",
    "WhatsApp did not accept this file",
  ],
  whatsapp_media_too_large: [
    "chat.sendErrors.mediaTooLarge",
    "This file is too large for WhatsApp",
  ],
  whatsapp_payment_issue: [
    "chat.sendErrors.paymentIssue",
    "The WhatsApp Business account has a billing problem",
  ],
  whatsapp_template_paused: [
    "chat.sendErrors.templateUnavailable",
    "This template is paused or disabled by WhatsApp",
  ],
  whatsapp_template_disabled: [
    "chat.sendErrors.templateUnavailable",
    "This template is paused or disabled by WhatsApp",
  ],
  whatsapp_template_missing: [
    "chat.sendErrors.templateUnavailable",
    "This template is paused or disabled by WhatsApp",
  ],
  whatsapp_template_parameter_mismatch: [
    "chat.sendErrors.templateParameters",
    "The values did not match this template's variables",
  ],
  unknown: ["chat.sendErrors.unknown", "Failed to send message"],
};

export function getErrorMessage(
  t: TFunction,
  error?: string,
  customErrorMessage?: string,
): string {
  if (customErrorMessage) return customErrorMessage;
  const [key, fallback] = ERROR_MESSAGES[error || ""] || ERROR_MESSAGES.unknown;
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
