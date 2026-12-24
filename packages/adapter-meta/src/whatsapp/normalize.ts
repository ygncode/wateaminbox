import {
  assertNormalizedChannelEvent,
  type ExternalConversationReference,
  type ExternalEndpointReference,
  type MessageUpsertEventPayload,
  type NormalizedAttachment,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import type { MetaNormalizationContext } from "../core/adapter.js";
import {
  isRecord,
  type MetaRoutedDelivery,
  type MetaWebhookEntry,
  metaId,
  metaTimestampToIso,
  optionalString,
} from "../core/webhook.js";

/**
 * The scope WhatsApp Cloud message IDs are unique in.
 *
 * A `wamid` is unique on its own, and a status update names its message by
 * that ID alone, so the scope cannot depend on the thread: a status must be
 * able to find its message without knowing the conversation.
 */
export const WHATSAPP_CLOUD_MESSAGE_SCOPE = "whatsapp-cloud-message";
/** The scope a customer's WhatsApp ID (`wa_id`) is unique in. */
export const WHATSAPP_CLOUD_USER_SCOPE = "whatsapp-cloud-user";

/**
 * Cloud API error codes worth a name of their own, because an operator can
 * act on each differently. The same code arrives two ways - as the answer to
 * a send, or later in a `failed` status - and reads the same either way.
 */
export const WHATSAPP_ERROR_CODES: Readonly<Record<number, string>> = {
  // Sent outside the customer-service window after all (clocks differ).
  131047: "whatsapp_window_closed",
  131026: "whatsapp_recipient_unreachable",
  131030: "whatsapp_recipient_not_allowed",
  131031: "whatsapp_account_locked",
  131042: "whatsapp_payment_issue",
  131045: "whatsapp_phone_not_registered",
  131049: "whatsapp_marketing_limit_reached",
  131050: "whatsapp_recipient_opted_out",
  131051: "whatsapp_message_type_unsupported",
  131052: "whatsapp_media_rejected",
  131053: "whatsapp_media_rejected",
  132000: "whatsapp_template_parameter_mismatch",
  132001: "whatsapp_template_missing",
  132005: "whatsapp_template_text_too_long",
  132007: "whatsapp_template_policy_violation",
  132012: "whatsapp_template_parameter_mismatch",
  132015: "whatsapp_template_paused",
  132016: "whatsapp_template_disabled",
  133010: "whatsapp_phone_not_registered",
  10: "whatsapp_permission_denied",
  200: "whatsapp_permission_denied",
  100: "whatsapp_request_invalid",
};

const MEDIA_TYPES = ["image", "video", "audio", "document", "sticker"] as const;
type MediaType = (typeof MEDIA_TYPES)[number];
const MAX_TEXT = 8192;

/** A WhatsApp ID: the phone number in international format, digits only. */
export function isWhatsAppId(value: unknown): value is string {
  return typeof value === "string" && /^\d{5,20}$/.test(value);
}

/** The thread key of a direct conversation with one WhatsApp ID. */
export function whatsAppCloudThreadKey(waId: string): string {
  return `whatsapp-cloud:${waId}`;
}

/** The customer endpoint for a WhatsApp ID. */
export function whatsAppCloudEndpoint(
  waId: string,
  displayName?: string,
): ExternalEndpointReference {
  return {
    externalId: waId,
    identityScope: WHATSAPP_CLOUD_USER_SCOPE,
    endpointKind: "person",
    displayName,
    addressDisplay: `+${waId}`,
    // Digits only, the same form a linked-device contact's phone number is
    // stored in. It is what lets the workspace see that a customer of the
    // Business Platform number and a customer of a linked phone are the same
    // WhatsApp user.
    normalizedAddress: waId,
  };
}

export function whatsAppCloudConversation(
  waId: string,
): ExternalConversationReference {
  return {
    externalThreadId: waId,
    clientThreadKey: whatsAppCloudThreadKey(waId),
    kind: "direct",
  };
}

/**
 * One delivery per phone number an entry mentions.
 *
 * A WhatsApp entry is keyed by the business account, which can hold several
 * numbers; the number an update is for is in each change's metadata.
 */
export function splitWhatsAppEntry(
  entry: MetaWebhookEntry,
): MetaRoutedDelivery[] {
  const changes = entry.raw.changes;
  if (!Array.isArray(changes)) return [];
  const deliveries: MetaRoutedDelivery[] = [];
  for (const change of changes) {
    if (!isRecord(change) || change.field !== "messages") continue;
    const value = change.value;
    if (!isRecord(value) || value.messaging_product !== "whatsapp") continue;
    const metadata = value.metadata;
    const phoneNumberId = isRecord(metadata)
      ? metaId(metadata.phone_number_id)
      : undefined;
    if (!phoneNumberId) continue;
    deliveries.push({ externalAccountId: phoneNumberId, payload: value });
  }
  return deliveries;
}

/**
 * Normalize one `messages` change without retaining the webhook payload.
 *
 * A malformed message or status is skipped rather than thrown: the delivery
 * is authentic and may carry other updates, and refusing all of them for one
 * bad item would lose messages Meta will not send again once acknowledged.
 */
export function normalizeWhatsAppDelivery(
  delivery: MetaRoutedDelivery,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const value = delivery.payload;
  if (!isRecord(value)) return [];
  const names = profileNames(value.contacts);
  const events: NormalizedChannelEvent[] = [];
  if (Array.isArray(value.messages)) {
    for (const message of value.messages) {
      events.push(...normalizeMessage(message, names, context));
    }
  }
  if (Array.isArray(value.statuses)) {
    for (const status of value.statuses) {
      const event = normalizeStatus(status, context);
      if (event) events.push(event);
    }
  }
  for (const event of events) assertNormalizedChannelEvent(event);
  return events;
}

function envelope(context: MetaNormalizationContext, occurredAt?: string) {
  return {
    contractVersion: 1 as const,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: "whatsapp" as const,
    provider: "meta_cloud" as const,
    providerOccurredAt: occurredAt,
    receivedAt: context.receivedAt,
  };
}

function normalizeMessage(
  message: unknown,
  names: ReadonlyMap<string, string>,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  if (!isRecord(message)) return [];
  const id = optionalString(message.id, 512);
  const from = message.from;
  const type = optionalString(message.type, 64);
  if (!id || !isWhatsAppId(from) || !type) return [];
  const occurredAt = metaTimestampToIso(message.timestamp);
  const base = envelope(context, occurredAt);
  const sender = whatsAppCloudEndpoint(from, names.get(from));
  // A message sent in a group names the group; it must not be filed under
  // the sender's direct conversation.
  const groupId = optionalString(message.group_id, 256);
  const conversation: ExternalConversationReference = groupId
    ? {
        externalThreadId: groupId,
        clientThreadKey: `whatsapp-cloud-group:${groupId}`,
        kind: "group",
      }
    : whatsAppCloudConversation(from);
  const references: NormalizedChannelEvent[] = [
    {
      ...base,
      eventId: `whatsapp:${id}:endpoint.upsert`,
      kind: "endpoint.upsert",
      payload: { endpoint: sender, verificationState: "provider_verified" },
    },
    {
      ...base,
      eventId: `whatsapp:${id}:conversation.upsert`,
      kind: "conversation.upsert",
      payload: { conversation },
    },
  ];

  if (type === "reaction") {
    const reaction = message.reaction;
    const target = isRecord(reaction)
      ? optionalString(reaction.message_id, 512)
      : undefined;
    if (!isRecord(reaction) || !target) return [];
    const emoji = optionalString(reaction.emoji, 64);
    return [
      ...references,
      {
        ...base,
        eventId: `whatsapp:${id}:reaction`,
        // WhatsApp sends a reaction with no emoji when it is taken back.
        kind: emoji ? "reaction.upsert" : "reaction.delete",
        payload: {
          conversation,
          messageExternalId: target,
          messageIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
          // One reaction per person per message: a changed reaction replaces
          // the earlier one and a removal finds it.
          externalReactionId: `${from}:${target}`,
          externalEventScope: "whatsapp-cloud-reaction",
          reactor: sender,
          emoji: emoji ?? "",
        },
      },
    ];
  }

  const content = messageContent(type, message);
  const replyTo = isRecord(message.context)
    ? optionalString(message.context.id, 512)
    : undefined;
  const payload: MessageUpsertEventPayload = {
    conversation,
    externalMessageId: id,
    externalIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
    direction: "inbound",
    sender,
    normalizedType: content.normalizedType,
    textContent: content.text,
    replyToExternalMessageId: replyTo,
    attachments: content.attachments,
    providerMetadata: content.metadata,
  };
  return [
    ...references,
    {
      ...base,
      eventId: `whatsapp:${id}:message.upsert`,
      kind: "message.upsert",
      payload,
    },
  ];
}

interface NormalizedContent {
  normalizedType: string;
  text?: string;
  attachments?: NormalizedAttachment[];
  metadata?: Record<string, unknown>;
}

function messageContent(
  type: string,
  message: Record<string, unknown>,
): NormalizedContent {
  if (type === "text") {
    const body = isRecord(message.text)
      ? optionalString(message.text.body, MAX_TEXT)
      : undefined;
    return { normalizedType: "text", text: body ?? "" };
  }
  if ((MEDIA_TYPES as readonly string[]).includes(type)) {
    return mediaContent(type as MediaType, message[type]);
  }
  if (type === "location") return locationContent(message.location);
  if (type === "contacts") return contactsContent(message.contacts);
  if (type === "interactive") {
    const interactive = isRecord(message.interactive)
      ? message.interactive
      : {};
    const reply = isRecord(interactive.button_reply)
      ? interactive.button_reply
      : isRecord(interactive.list_reply)
        ? interactive.list_reply
        : undefined;
    const title = reply ? optionalString(reply.title, MAX_TEXT) : undefined;
    const description = reply
      ? optionalString(reply.description, MAX_TEXT)
      : undefined;
    if (title) {
      return {
        normalizedType: "text",
        text: description ? `${title}\n${description}` : title,
        metadata: {
          interactiveReply: {
            kind: optionalString(interactive.type, 64) ?? "reply",
            id: reply ? optionalString(reply.id, 256) : undefined,
          },
        },
      };
    }
    return unsupported("interactive");
  }
  if (type === "button") {
    // The reply to a template's quick-reply button.
    const text = isRecord(message.button)
      ? optionalString(message.button.text, MAX_TEXT)
      : undefined;
    return text
      ? {
          normalizedType: "text",
          text,
          metadata: { templateButtonReply: true },
        }
      : unsupported("button");
  }
  if (type === "system") {
    const body = isRecord(message.system)
      ? optionalString(message.system.body, MAX_TEXT)
      : undefined;
    return { normalizedType: "system", text: body ?? "WhatsApp system update" };
  }
  if (type === "order") {
    return {
      normalizedType: "text",
      text: "[Order received. Open WhatsApp Manager to see its details.]",
      metadata: { unsupportedType: "order" },
    };
  }
  // `unsupported` is WhatsApp's own type for what the Cloud API cannot
  // deliver (polls, view-once media, ...); `errors` says why.
  return unsupported(type, firstErrorTitle(message.errors));
}

function unsupported(type: string, reason?: string): NormalizedContent {
  const label =
    type === "unsupported" || type === "unknown" ? "" : ` (${type})`;
  return {
    normalizedType: "text",
    text: `[Unsupported WhatsApp message${label}${reason ? `: ${reason}` : ""}. Ask the customer to send it another way.]`,
    metadata: { unsupportedType: type },
  };
}

function mediaContent(type: MediaType, value: unknown): NormalizedContent {
  if (!isRecord(value)) return unsupported(type);
  const mediaId = optionalString(value.id, 512);
  if (!mediaId) return unsupported(type);
  const mimeType = optionalString(value.mime_type, 255)
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  const voice = type === "audio" && value.voice === true;
  return {
    normalizedType: type,
    text: optionalString(value.caption, MAX_TEXT),
    attachments: [
      {
        ordinal: 0,
        kind: type,
        providerAttachmentId: mediaId,
        fileName: optionalString(value.filename, 255),
        contentType: mimeType,
        status: "pending",
      },
    ],
    metadata: {
      ...(voice ? { voice: true } : {}),
      ...(type === "sticker" && value.animated === true
        ? { animated: true }
        : {}),
    },
  };
}

function locationContent(value: unknown): NormalizedContent {
  if (!isRecord(value)) return unsupported("location");
  const latitude = finiteNumber(value.latitude);
  const longitude = finiteNumber(value.longitude);
  if (latitude === undefined || longitude === undefined) {
    return unsupported("location");
  }
  const lines = [
    optionalString(value.name, 512),
    optionalString(value.address, 1024),
    `https://maps.google.com/?q=${latitude},${longitude}`,
  ].filter(Boolean);
  return {
    normalizedType: "location",
    text: lines.join("\n"),
    metadata: { latitude, longitude },
  };
}

function contactsContent(value: unknown): NormalizedContent {
  if (!Array.isArray(value) || value.length === 0) {
    return unsupported("contacts");
  }
  const cards: { displayName: string; phoneNumbers: { value: string }[] }[] =
    [];
  for (const contact of value.slice(0, 20)) {
    if (!isRecord(contact)) continue;
    const name = isRecord(contact.name)
      ? (optionalString(contact.name.formatted_name, 200) ??
        optionalString(contact.name.first_name, 200))
      : undefined;
    const phones = Array.isArray(contact.phones)
      ? contact.phones
          .slice(0, 10)
          .map((phone) =>
            isRecord(phone)
              ? (optionalString(phone.phone, 40) ??
                optionalString(phone.wa_id, 40))
              : undefined,
          )
          .filter((phone): phone is string => Boolean(phone))
      : [];
    if (!name && phones.length === 0) continue;
    cards.push({
      displayName: name ?? phones[0]!,
      phoneNumbers: phones.map((phone) => ({ value: phone })),
    });
  }
  if (cards.length === 0) return unsupported("contacts");
  return {
    normalizedType: "contact",
    text: cards
      .map((card) =>
        [card.displayName, ...card.phoneNumbers.map((phone) => phone.value)]
          .filter((part, index, parts) => parts.indexOf(part) === index)
          .join(" "),
      )
      .join("\n"),
    metadata: { contactCards: cards },
  };
}

function normalizeStatus(
  status: unknown,
  context: MetaNormalizationContext,
): NormalizedChannelEvent | null {
  if (!isRecord(status)) return null;
  const id = optionalString(status.id, 512);
  const state = optionalString(status.status, 32);
  if (!id || !state) return null;
  if (!["sent", "delivered", "read", "failed"].includes(state)) return null;
  const error = Array.isArray(status.errors)
    ? status.errors.find(isRecord)
    : undefined;
  const errorCode =
    error && typeof error.code === "number" ? error.code : undefined;
  const errorData = error && isRecord(error.error_data) ? error.error_data : {};
  const errorDetail = error
    ? [optionalString(error.title, 300), optionalString(errorData.details, 500)]
        .filter(Boolean)
        .join(" - ") || optionalString(error.message, 500)
    : undefined;
  return {
    ...envelope(context, metaTimestampToIso(status.timestamp)),
    // One event per message and state: Meta redelivers, and a message passes
    // through each state once.
    eventId: `whatsapp:${id}:status:${state}`,
    kind: "delivery.update",
    payload: {
      messageExternalId: id,
      messageIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
      externalEventId: `${id}:${state}`,
      externalEventScope: "whatsapp-cloud-status",
      status: state,
      ...(state === "failed"
        ? {
            errorCode:
              errorCode !== undefined
                ? (WHATSAPP_ERROR_CODES[errorCode] ??
                  `whatsapp_error_${errorCode}`)
                : "whatsapp_delivery_failed",
            errorDetail,
          }
        : {}),
    },
  };
}

function profileNames(contacts: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (!Array.isArray(contacts)) return names;
  for (const contact of contacts) {
    if (!isRecord(contact) || !isWhatsAppId(contact.wa_id)) continue;
    const name = isRecord(contact.profile)
      ? optionalString(contact.profile.name, 200)
      : undefined;
    if (name) names.set(contact.wa_id, name);
  }
  return names;
}

function firstErrorTitle(errors: unknown): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  const error = errors.find(isRecord);
  return error ? optionalString(error.title, 200) : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
