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
  instagram_window_closed: [
    "chat.sendErrors.instagramWindowClosed",
    "The Instagram reply window has closed. Wait for the customer to write again.",
  ],
  instagram_recipient_unavailable: [
    "chat.sendErrors.instagramRecipientUnavailable",
    "This person can’t receive your Instagram messages right now.",
  ],
  instagram_token_invalid: [
    "chat.sendErrors.instagramTokenInvalid",
    "The access token is no longer valid. Connect the same Instagram account with a new token in Settings → Connections.",
  ],
  instagram_credential_unavailable: [
    "chat.sendErrors.instagramTokenInvalid",
    "The access token is no longer valid. Connect the same Instagram account with a new token in Settings → Connections.",
  ],
  instagram_credential_key_unavailable: [
    "chat.sendErrors.instagramTokenInvalid",
    "The access token is no longer valid. Connect the same Instagram account with a new token in Settings → Connections.",
  ],
  instagram_sending_restricted: [
    "chat.sendErrors.instagramSendingRestricted",
    "Meta has restricted sending from this Instagram account. Check the account’s status before trying again.",
  ],
  instagram_permission_denied: [
    "chat.sendErrors.instagramPermissionDenied",
    "Meta denied this action. Check the app’s permissions and the access token.",
  ],
  instagram_media_rejected: [
    "chat.sendErrors.instagramMediaRejected",
    "Instagram did not accept this file. Send a JPEG or PNG image, or an MP4 video.",
  ],
  instagram_media_format_unsupported: [
    "chat.sendErrors.instagramMediaRejected",
    "Instagram did not accept this file. Send a JPEG or PNG image, or an MP4 video.",
  ],
  instagram_message_type_unsupported: [
    "chat.sendErrors.instagramMediaRejected",
    "Instagram did not accept this file. Send a JPEG or PNG image, or an MP4 video.",
  ],
  instagram_media_too_large: [
    "chat.sendErrors.instagramMediaTooLarge",
    "This file is too large for Instagram: images up to 8 MB, video and audio up to 25 MB.",
  ],
  instagram_attachment_missing: [
    "chat.sendErrors.instagramAttachmentMissing",
    "The file is no longer available. Attach it again.",
  ],
  instagram_attachment_unavailable: [
    "chat.sendErrors.instagramAttachmentMissing",
    "The file is no longer available. Attach it again.",
  ],
  instagram_partially_sent: [
    "chat.sendErrors.instagramPartiallySent",
    "Only part of this message was sent. Check the conversation, then send the rest again.",
  ],
  instagram_conversation_invalid: [
    "chat.sendErrors.instagramConversationUnavailable",
    "This Instagram conversation is unavailable. Check the connection and try again.",
  ],
  instagram_conversation_unavailable: [
    "chat.sendErrors.instagramConversationUnavailable",
    "This Instagram conversation is unavailable. Check the connection and try again.",
  ],
  instagram_text_too_long: [
    "chat.sendErrors.instagramTextTooLong",
    "This message is too long for Instagram. Shorten it or send it in several messages.",
  ],
  instagram_request_invalid: [
    "chat.sendErrors.instagramRequestRejected",
    "Instagram rejected this message. Check its contents before trying again.",
  ],
  instagram_message_empty: [
    "chat.sendErrors.instagramRequestRejected",
    "Instagram rejected this message. Check its contents before trying again.",
  ],
  instagram_error: [
    "chat.sendErrors.instagramRequestRejected",
    "Instagram rejected this message. Check its contents before trying again.",
  ],
  instagram_feature_unavailable: [
    "chat.sendErrors.instagramFeatureUnavailable",
    "Meta has not enabled this feature for the Instagram account.",
  ],
  instagram_reaction_unsupported: [
    "chat.sendErrors.instagramReactionUnsupported",
    "Instagram accepts only the heart reaction, and only within 24 hours of the customer’s last message.",
  ],
  instagram_rate_limited: [
    "chat.sendErrors.rateLimit",
    "Too many messages. Please try again later",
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
  // About the business's own number, not the customer's.
  whatsapp_phone_not_registered: [
    "chat.sendErrors.businessNumberNotRegistered",
    "Your WhatsApp Business number is not fully registered. Finish its setup in WhatsApp Manager",
  ],
  whatsapp_spam_rate_limited: [
    "chat.sendErrors.accountRestricted",
    "WhatsApp has restricted this number from sending for now. Check its quality in WhatsApp Manager",
  ],
  whatsapp_account_locked: [
    "chat.sendErrors.accountRestricted",
    "WhatsApp has restricted this number from sending for now. Check its quality in WhatsApp Manager",
  ],
  whatsapp_recipient_needs_phone_number: [
    "chat.sendErrors.recipientNeedsPhoneNumber",
    "This message type needs the customer's phone number, which WhatsApp has not shared",
  ],
  whatsapp_media_type_unsupported: [
    "chat.sendErrors.mediaTypeUnsupported",
    "This channel cannot send this type of file. Convert it to PDF, JPEG, PNG or MP4",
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

/**
 * What to tell someone whose send the server refused before storing it.
 *
 * The server's sentence is English; the refusals a person meets while
 * writing (a closed reply window, a file the channel cannot carry) have a
 * code, and the code is what gets translated. Anything else falls back to
 * the server's own message.
 */
export function getSendRefusalMessage(
  t: TFunction,
  error: unknown,
  options: { templates?: boolean } = {},
): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code: unknown }).code)
      : "";
  if (code === "MESSAGING_WINDOW_CLOSED") {
    return options.templates
      ? t("chat.sendErrors.windowClosed")
      : t("chat.sendErrors.windowClosedNoTemplate");
  }
  if (code === "ATTACHMENT_TYPE_UNSUPPORTED") {
    return t("chat.sendErrors.mediaTypeUnsupported");
  }
  if (code === "ATTACHMENT_TOO_LARGE") {
    return t("chat.sendErrors.attachmentTooLarge");
  }
  return error instanceof Error && error.message
    ? error.message
    : t("chat.sendErrors.unknown");
}

export function getErrorMessage(
  t: TFunction,
  error?: string,
  customErrorMessage?: string,
): string {
  if (customErrorMessage) return customErrorMessage;
  // `<channel>_error_<n>`: a Meta error code this application has no name for.
  const code = error?.replace(/^(messenger|instagram)_error_\d+$/, "$1_error");
  const wording =
    code && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code)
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
