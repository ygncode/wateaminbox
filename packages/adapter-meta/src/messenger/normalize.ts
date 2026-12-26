import {
  assertNormalizedChannelEvent,
  type ExternalConversationReference,
  type ExternalEndpointReference,
  type MessageUpsertEventPayload,
  type NormalizedAttachment,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import type { MetaNormalizationContext } from "../core/adapter.js";
import { isMetaMediaUrl } from "../core/media.js";
import { cleanMetaText, sanitizeMetaText } from "../core/text.js";
import {
  isRecord,
  MAX_META_WEBHOOK_ITEMS,
  type MetaRoutedDelivery,
  type MetaWebhookEntry,
  metaId,
  metaTimestampToIso,
  optionalString,
} from "../core/webhook.js";

/**
 * The scope Messenger message IDs (`mid`) are unique in.
 *
 * A `mid` is unique on its own, and reactions, replies and delivery receipts
 * name a message by it alone.
 */
export const MESSENGER_MESSAGE_SCOPE = "messenger-message";
/** The scope a person's Page-scoped ID (PSID) is unique in. */
export const MESSENGER_USER_SCOPE = "messenger-user";
const MESSENGER_REACTION_SCOPE = "messenger-reaction";

/**
 * Prefix of the `metadata` string put on every message this application
 * sends. Messenger hands it back on the message's echo, which is how an echo
 * of our own send is told apart from a message a person sent from the Page's
 * own inbox.
 */
export const MESSENGER_SEND_METADATA_PREFIX = "wateaminbox:";

const MAX_TEXT = 8192;
const MAX_ATTACHMENTS_PER_MESSAGE = 30;
const MAX_RECEIPT_MESSAGE_IDS = 200;
/**
 * A media URL is kept as the attachment's provider ID, which is indexed. One
 * longer than this is recorded as a failed attachment rather than stored.
 */
const MAX_ATTACHMENT_URL_LENGTH = 2000;

/** A Page-scoped user ID: a decimal number, as a string. */
export function isMessengerPsid(value: unknown): value is string {
  return typeof value === "string" && /^\d{5,32}$/.test(value);
}

/** The thread key of the conversation with one person. */
export function messengerThreadKey(psid: string): string {
  return `messenger:${psid}`;
}

export function messengerEndpoint(psid: string): ExternalEndpointReference {
  // No name: the webhook carries none, and one fetched later must not change
  // what a redelivered event looks like. The host fills it in from the
  // profile API.
  return {
    externalId: psid,
    identityScope: MESSENGER_USER_SCOPE,
    endpointKind: "person",
  };
}

export function messengerConversation(
  psid: string,
): ExternalConversationReference {
  return {
    externalThreadId: psid,
    clientThreadKey: messengerThreadKey(psid),
    kind: "direct",
  };
}

/**
 * A Page entry's messaging events, addressed to the Page.
 *
 * `standby` holds the same events when another app is the conversation's
 * primary receiver under the handover protocol; they are read too, so the
 * inbox does not go quiet because a bot holds the thread.
 */
export function splitMessengerEntry(
  entry: MetaWebhookEntry,
): MetaRoutedDelivery[] {
  const messaging = Array.isArray(entry.raw.messaging)
    ? entry.raw.messaging
    : [];
  const standby = Array.isArray(entry.raw.standby) ? entry.raw.standby : [];
  if (messaging.length === 0 && standby.length === 0) return [];
  return [
    {
      externalAccountId: entry.id,
      payload: { messaging, standby },
    },
  ];
}

/**
 * A delivery or read receipt, not yet matched to messages.
 *
 * Messenger reports reads as a watermark ("everything sent before this
 * moment was read"), and deliveries as a watermark with an optional list of
 * message IDs. Which stored messages a receipt covers is something only the
 * host can answer, so the normalizer hands the question back instead of
 * emitting events for messages that may not exist.
 */
export interface MessengerReceipt {
  psid: string;
  status: "delivered" | "read";
  /** ISO time; messages sent at or before it are covered. */
  watermark?: string;
  /** Messages named one by one. */
  messageIds: string[];
}

export interface MessengerNormalization {
  events: NormalizedChannelEvent[];
  receipts: MessengerReceipt[];
  ownEchoes: MessengerOwnEcho[];
}

/**
 * The echo of a message this application sent.
 *
 * Not an event: the message is already stored. It is handed to the host,
 * because for a send whose answer was lost it is the only proof that the
 * message went out.
 */
export interface MessengerOwnEcho {
  psid: string;
  /** The `mid` Messenger assigned. */
  messageId: string;
  /** What followed the prefix in the send's `metadata`. */
  reference: string;
  occurredAt?: string;
}

/**
 * Normalize one Page's share of a delivery without retaining the payload.
 *
 * A malformed item is skipped rather than thrown: the delivery is authentic
 * and may carry other events, and Meta does not send again what was
 * acknowledged.
 */
export function normalizeMessengerDelivery(
  delivery: MetaRoutedDelivery,
  context: MetaNormalizationContext,
  options: { followUpOnly?: boolean; appId?: string } = {},
): MessengerNormalization {
  const result: MessengerNormalization = {
    events: [],
    receipts: [],
    ownEchoes: [],
  };
  const payload = delivery.payload;
  if (!isRecord(payload) || !isMessengerPsid(delivery.externalAccountId)) {
    return result;
  }
  const messaging = Array.isArray(payload.messaging) ? payload.messaging : [];
  const standby = Array.isArray(payload.standby) ? payload.standby : [];
  if (messaging.length + standby.length > MAX_META_WEBHOOK_ITEMS) {
    context.onSkip?.({ item: "messaging", reason: "over_delivery_limit" });
  }
  const primary = messaging.slice(0, MAX_META_WEBHOOK_ITEMS);
  const items = [
    ...primary,
    ...standby.slice(0, MAX_META_WEBHOOK_ITEMS - primary.length),
  ];
  const seen = new Set<string>();
  for (const item of items) {
    for (const event of normalizeItem(
      item,
      delivery.externalAccountId,
      context,
      result,
      options,
    )) {
      // The same event can sit in both lists, and Meta batches redeliveries.
      if (seen.has(event.eventId)) continue;
      seen.add(event.eventId);
      assertNormalizedChannelEvent(event);
      result.events.push(event);
    }
  }
  return result;
}

function envelope(context: MetaNormalizationContext, occurredAt?: string) {
  return {
    contractVersion: 1 as const,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: "messenger" as const,
    provider: "meta_cloud" as const,
    providerOccurredAt: occurredAt,
    receivedAt: context.receivedAt,
  };
}

function normalizeItem(
  item: unknown,
  pageId: string,
  context: MetaNormalizationContext,
  result: MessengerNormalization,
  options: { followUpOnly?: boolean; appId?: string },
): NormalizedChannelEvent[] {
  // The follow-up pass reads the same delivery a second time; only the
  // first reading reports, so nothing is counted twice.
  const skip = (reason: string): NormalizedChannelEvent[] => {
    if (!options.followUpOnly) {
      context.onSkip?.({ item: "messaging", reason });
    }
    return [];
  };
  if (!isRecord(item)) return skip("not_an_object");
  const senderId = isRecord(item.sender) ? metaId(item.sender.id) : undefined;
  const recipientId = isRecord(item.recipient)
    ? metaId(item.recipient.id)
    : undefined;
  const occurredAt = metaTimestampToIso(item.timestamp);

  if (isRecord(item.message)) {
    const echo = item.message.is_echo === true;
    // An echo is the Page's own message: the person is the recipient.
    const psid = echo ? recipientId : senderId;
    if (
      !isMessengerPsid(psid) ||
      psid === pageId ||
      (echo ? senderId : recipientId) !== pageId
    )
      return skip("participant_missing");
    if (!optionalString(item.message.mid, 512)) {
      return skip("message_id_missing");
    }
    return normalizeMessage(
      item.message,
      psid,
      echo,
      occurredAt,
      context,
      result,
      options,
    );
  }
  // Everything else is something the person did.
  if (
    !isMessengerPsid(senderId) ||
    senderId === pageId ||
    recipientId !== pageId
  )
    return skip("sender_missing");
  const psid = senderId;

  if (isRecord(item.postback)) {
    return options.followUpOnly
      ? []
      : normalizePostback(item.postback, psid, item, occurredAt, context);
  }
  if (isRecord(item.reaction)) {
    return options.followUpOnly
      ? []
      : normalizeReaction(item.reaction, psid, item, occurredAt, context);
  }
  if (isRecord(item.referral)) {
    return options.followUpOnly
      ? []
      : normalizeReferral(item.referral, psid, item, occurredAt, context);
  }
  if (isRecord(item.delivery)) {
    const messageIds = Array.isArray(item.delivery.mids)
      ? item.delivery.mids
          .slice(0, MAX_RECEIPT_MESSAGE_IDS)
          .flatMap((mid) => optionalString(mid, 512) ?? [])
      : [];
    const watermark = metaTimestampToIso(item.delivery.watermark);
    if (watermark || messageIds.length > 0) {
      result.receipts.push({
        psid,
        status: "delivered",
        watermark,
        messageIds,
      });
    }
    return [];
  }
  if (isRecord(item.read)) {
    const watermark = metaTimestampToIso(item.read.watermark);
    if (watermark) {
      result.receipts.push({ psid, status: "read", watermark, messageIds: [] });
    }
    return [];
  }
  // Opt-ins, account linking, handover and policy notices are not messages.
  // Counted, so a kind of event this version does not read shows in the log.
  return skip("kind_not_read");
}

function references(
  key: string,
  psid: string,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
  /** The person did not write: record them as the thread's other party. */
  withParticipant = false,
): NormalizedChannelEvent[] {
  const base = envelope(context, occurredAt);
  const endpoint = messengerEndpoint(psid);
  const conversation = messengerConversation(psid);
  const events: NormalizedChannelEvent[] = [
    {
      ...base,
      eventId: `messenger:${key}:endpoint.upsert`,
      kind: "endpoint.upsert",
      payload: { endpoint, verificationState: "provider_verified" },
    },
    {
      ...base,
      eventId: `messenger:${key}:conversation.upsert`,
      kind: "conversation.upsert",
      payload: { conversation },
    },
  ];
  if (withParticipant) {
    events.push({
      ...base,
      eventId: `messenger:${key}:participant.upsert`,
      kind: "participant.upsert",
      payload: {
        conversation,
        endpoint,
        participantKind: "external",
        role: "person",
        isSelf: false,
      },
    });
  }
  return events;
}

function normalizeMessage(
  message: Record<string, unknown>,
  psid: string,
  echo: boolean,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
  result: MessengerNormalization,
  options: { followUpOnly?: boolean; appId?: string },
): NormalizedChannelEvent[] {
  const mid = optionalString(message.mid, 512);
  if (!mid) return [];
  const base = envelope(context, occurredAt);
  const conversation = messengerConversation(psid);

  if (echo) {
    // Our own send, coming back. The message is already stored, with the
    // ID the Send API returned; storing the echo as well would show it
    // twice, and could beat the send's own result to the database. Told by
    // metadata: a deployment may share its Meta app with a bot, and what
    // the bot says belongs in the conversation. When Meta provides app_id,
    // it must agree, so another app cannot claim our intent reference.
    const metadata = optionalString(message.metadata, 1000);
    const senderAppId = metaId(message.app_id);
    if (
      metadata?.startsWith(MESSENGER_SEND_METADATA_PREFIX) &&
      (!options.appId || !senderAppId || senderAppId === options.appId)
    ) {
      result.ownEchoes.push({
        psid,
        messageId: mid,
        reference: metadata.slice(MESSENGER_SEND_METADATA_PREFIX.length),
        occurredAt,
      });
      return [];
    }
  }

  if (options.followUpOnly) return [];
  const parts = messageParts(message);
  const replyTo = isRecord(message.reply_to)
    ? optionalString(message.reply_to.mid, 512)
    : undefined;
  const events = references(mid, psid, occurredAt, context, echo);
  parts.forEach((part, index) => {
    // Messenger allows several attachments on one message; the inbox shows
    // one file per message. Each further attachment becomes a message of its
    // own, keyed off the real ID, so none is lost.
    const externalMessageId = index === 0 ? mid : `${mid}:a${index}`;
    const payload: MessageUpsertEventPayload = {
      conversation,
      externalMessageId,
      externalIdentityScope: MESSENGER_MESSAGE_SCOPE,
      // A message somebody sent from the Page's own inbox (or another app)
      // is the business speaking.
      direction: echo ? "outbound" : "inbound",
      sender: echo ? undefined : messengerEndpoint(psid),
      normalizedType: part.normalizedType,
      textContent: part.text,
      replyToExternalMessageId: index === 0 ? replyTo : undefined,
      attachments: part.attachments,
      providerMetadata: {
        ...part.metadata,
        ...(echo ? echoMetadata(message) : {}),
        ...(index > 0 ? { partOf: mid } : {}),
      },
    };
    events.push({
      ...base,
      eventId: `messenger:${externalMessageId}:message.upsert`,
      kind: "message.upsert",
      payload,
    });
  });
  return events;
}

function echoMetadata(
  message: Record<string, unknown>,
): Record<string, unknown> {
  const appId = metaId(message.app_id);
  return { echo: true, ...(appId ? { sentByAppId: appId } : {}) };
}

interface MessagePart {
  normalizedType: string;
  text?: string;
  attachments?: NormalizedAttachment[];
  metadata?: Record<string, unknown>;
}

function unsupported(kind?: string): MessagePart {
  return {
    normalizedType: "text",
    text: `[Unsupported Messenger message${kind ? ` (${kind})` : ""}. Open the Page inbox to see it.]`,
    metadata: { unsupportedType: kind ?? "unknown" },
  };
}

function messageParts(message: Record<string, unknown>): MessagePart[] {
  const text = optionalString(message.text, MAX_TEXT);
  const quickReply = isRecord(message.quick_reply)
    ? optionalString(message.quick_reply.payload, 1000)
    : undefined;
  const referral = isRecord(message.referral)
    ? referralSummary(message.referral)
    : undefined;
  const baseMetadata: Record<string, unknown> = {
    ...(quickReply ? { quickReplyPayload: quickReply } : {}),
    ...(referral ? { referral: referral.metadata } : {}),
  };
  const rawAttachments = Array.isArray(message.attachments)
    ? message.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
    : [];
  const parts: MessagePart[] = [];
  const lines: string[] = text ? [text] : [];
  for (const raw of rawAttachments) {
    const part = attachmentPart(raw);
    if (!part) continue;
    // Links and places are text; files are parts of their own.
    if (part.attachments) parts.push(part);
    else if (part.text) {
      lines.push(part.text);
      Object.assign(baseMetadata, part.metadata);
    }
  }
  if (referral) lines.push(referral.text);
  const body = optionalString(lines.join("\n"), MAX_TEXT);
  if (parts.length === 0) {
    if (!body) {
      const placeholder = unsupported();
      return [
        {
          ...placeholder,
          metadata: { ...baseMetadata, ...placeholder.metadata },
        },
      ];
    }
    const location = baseMetadata.latitude !== undefined && !text;
    return [
      {
        normalizedType: location ? "location" : "text",
        text: body,
        metadata: baseMetadata,
      },
    ];
  }
  // The text rides on the first file, the way a caption does.
  parts[0] = {
    ...parts[0]!,
    text: body,
    metadata: { ...parts[0]!.metadata, ...baseMetadata },
  };
  return parts;
}

const MEDIA_KINDS: Readonly<Record<string, string>> = {
  image: "image",
  video: "video",
  audio: "audio",
  file: "document",
  // Reels shared into the thread are delivered as a video file.
  reel: "video",
  ig_reel: "video",
};

function attachmentPart(raw: unknown): MessagePart | null {
  if (!isRecord(raw)) return null;
  const type = optionalString(raw.type, 64) ?? "unknown";
  const payload = isRecord(raw.payload) ? raw.payload : {};
  const url = optionalString(payload.url, 8192);

  if (type === "location") {
    const coordinates = isRecord(payload.coordinates)
      ? payload.coordinates
      : {};
    const latitude = finiteNumber(coordinates.lat);
    const longitude = finiteNumber(coordinates.long);
    if (latitude === undefined || longitude === undefined) {
      return unsupported("location");
    }
    return {
      normalizedType: "location",
      text: [
        optionalString(raw.title, 512),
        `https://maps.google.com/?q=${latitude},${longitude}`,
      ]
        .filter(Boolean)
        .join("\n"),
      metadata: { latitude, longitude },
    };
  }
  if (type === "fallback" || type === "share") {
    // A shared link or post: a title and a URL, no file to fetch.
    const title = optionalString(raw.title, 512);
    const link = optionalString(raw.url, 2048) ?? url;
    const lines = [title, link].filter(
      (line, index, all): line is string =>
        Boolean(line) && all.indexOf(line) === index,
    );
    return lines.length
      ? {
          normalizedType: "text",
          text: lines.join("\n"),
          metadata: { sharedLink: true },
        }
      : unsupported(type);
  }
  const kind = Object.hasOwn(MEDIA_KINDS, type) ? MEDIA_KINDS[type] : undefined;
  if (!kind) return unsupported(type);
  if (!url) return unsupported(type);
  const stickerId = metaId(payload.sticker_id);
  // Fetched later by this server, so it must be a URL the fetcher will
  // follow: HTTPS, on one of Meta's own hosts.
  const fetchable =
    isMetaMediaUrl(url) && url.length <= MAX_ATTACHMENT_URL_LENGTH;
  const sticker = kind === "image" && Boolean(stickerId);
  return {
    normalizedType: sticker ? "sticker" : kind,
    attachments: [
      {
        ordinal: 0,
        kind: sticker ? "sticker" : kind,
        ...(fetchable
          ? { providerAttachmentId: url, status: "pending" as const }
          : {
              status: "failed" as const,
              errorCode: "attachment_reference_rejected",
            }),
        fileName: kind === "document" ? fileNameFromUrl(url) : undefined,
      },
    ],
    metadata: stickerId ? { stickerId } : undefined,
  };
}

/** The last path segment of a URL, when it looks like a file name. */
export function fileNameFromUrl(value: string): string | undefined {
  try {
    const segment = decodeURIComponent(
      new URL(value).pathname.split("/").pop() ?? "",
    );
    // Decoding %00 can introduce a NUL even when the webhook URL was clean.
    const clean = cleanMetaText(
      sanitizeMetaText(segment).replace(/[^\p{L}\p{N} ._()-]/gu, "_"),
      200,
    );
    return /\.[A-Za-z0-9]{1,8}$/.test(clean) ? clean : undefined;
  } catch {
    return undefined;
  }
}

function normalizePostback(
  postback: Record<string, unknown>,
  psid: string,
  item: Record<string, unknown>,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const title = optionalString(postback.title, MAX_TEXT);
  const data = optionalString(postback.payload, 1000);
  // A postback from a button tap has a message ID; "Get started" may not.
  const id =
    optionalString(postback.mid, 512) ??
    syntheticId("postback", psid, item.timestamp);
  if (!id) return [];
  const referral = isRecord(postback.referral)
    ? referralSummary(postback.referral)
    : undefined;
  const text = [title ?? (data ? `[Button: ${data}]` : "[Button tapped]")];
  if (referral) text.push(referral.text);
  return [
    ...references(id, psid, occurredAt, context),
    {
      ...envelope(context, occurredAt),
      eventId: `messenger:${id}:message.upsert`,
      kind: "message.upsert",
      payload: {
        conversation: messengerConversation(psid),
        externalMessageId: id,
        externalIdentityScope: MESSENGER_MESSAGE_SCOPE,
        // Tapping a button is the person speaking: it opens the reply window.
        direction: "inbound",
        sender: messengerEndpoint(psid),
        normalizedType: "text",
        textContent: text.join("\n"),
        providerMetadata: {
          postback: true,
          ...(data ? { postbackPayload: data } : {}),
          ...(referral ? { referral: referral.metadata } : {}),
        },
      },
    },
  ];
}

function normalizeReferral(
  referral: Record<string, unknown>,
  psid: string,
  item: Record<string, unknown>,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const id = syntheticId("referral", psid, item.timestamp);
  if (!id) return [];
  const summary = referralSummary(referral);
  return [
    ...references(id, psid, occurredAt, context, true),
    {
      ...envelope(context, occurredAt),
      eventId: `messenger:${id}:message.upsert`,
      kind: "message.upsert",
      payload: {
        conversation: messengerConversation(psid),
        externalMessageId: id,
        externalIdentityScope: MESSENGER_MESSAGE_SCOPE,
        // Context, not a message: the person followed a link and has not
        // written anything yet.
        direction: "system",
        normalizedType: "system",
        textContent: summary.text,
        providerMetadata: { referral: summary.metadata },
      },
    },
  ];
}

function referralSummary(referral: Record<string, unknown>): {
  text: string;
  metadata: Record<string, unknown>;
} {
  const source = optionalString(referral.source, 64);
  const type = optionalString(referral.type, 64);
  const ref = optionalString(referral.ref, 500);
  const adId = metaId(referral.ad_id);
  const refererUri = optionalString(referral.referer_uri, 1000);
  const adsContext = isRecord(referral.ads_context_data)
    ? referral.ads_context_data
    : {};
  const adTitle = optionalString(adsContext.ad_title, 300);
  const origin =
    source === "ADS"
      ? `an ad${adTitle ? ` ("${adTitle}")` : adId ? ` (${adId})` : ""}`
      : source === "SHORTLINK"
        ? "an m.me link"
        : source === "CUSTOMER_CHAT_PLUGIN"
          ? "the website chat plugin"
          : source
            ? source.toLowerCase().replace(/_/g, " ")
            : "a link";
  const details = [ref ? `ref: ${ref}` : undefined, refererUri].filter(Boolean);
  return {
    text: `[Came from ${origin}${details.length ? ` - ${details.join(", ")}` : ""}]`,
    metadata: {
      ...(source ? { source } : {}),
      ...(type ? { type } : {}),
      ...(ref ? { ref } : {}),
      ...(adId ? { adId } : {}),
      ...(refererUri ? { refererUri } : {}),
    },
  };
}

function normalizeReaction(
  reaction: Record<string, unknown>,
  psid: string,
  item: Record<string, unknown>,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const target = optionalString(reaction.mid, 512);
  const action = optionalString(reaction.action, 32);
  const incomplete = (): NormalizedChannelEvent[] => {
    context.onSkip?.({ item: "messaging", reason: "reaction_incomplete" });
    return [];
  };
  if (!target || (action !== "react" && action !== "unreact")) {
    return incomplete();
  }
  const stamp = timestampKey(item.timestamp);
  if (!stamp) return incomplete();
  const emoji =
    optionalString(reaction.emoji, 64) ?? optionalString(reaction.reaction, 64);
  const removing = action === "unreact";
  if (!removing && !emoji) return incomplete();
  const key = `${target}:reaction:${psid}:${stamp}`;
  return [
    ...references(key, psid, occurredAt, context),
    {
      ...envelope(context, occurredAt),
      eventId: `messenger:${key}:${action}`,
      kind: removing ? "reaction.delete" : "reaction.upsert",
      payload: {
        conversation: messengerConversation(psid),
        messageExternalId: target,
        messageIdentityScope: MESSENGER_MESSAGE_SCOPE,
        // One reaction per person per message: a change replaces the earlier
        // one and a removal finds it.
        externalReactionId: `${psid}:${target}`,
        externalEventScope: MESSENGER_REACTION_SCOPE,
        reactor: messengerEndpoint(psid),
        emoji: removing ? "" : (emoji ?? ""),
      },
    },
  ];
}

function timestampKey(value: unknown): string | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === "string" && /^\d{1,16}$/.test(value)
      ? value
      : undefined;
}

/** An identity for an event Messenger gives no ID: who and exactly when. */
function syntheticId(
  kind: string,
  psid: string,
  timestamp: unknown,
): string | undefined {
  const stamp = timestampKey(timestamp);
  return stamp ? `${kind}:${psid}:${stamp}` : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
