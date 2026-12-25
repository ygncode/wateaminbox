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
import { fileNameFromUrl } from "../messenger/normalize.js";
import {
  isRecord,
  type MetaRoutedDelivery,
  type MetaWebhookEntry,
  metaId,
  metaTimestampToIso,
  optionalString,
} from "../core/webhook.js";

/**
 * The scope Instagram message IDs (`mid`) are unique in.
 *
 * A `mid` is unique on its own, and reactions, replies, read receipts and
 * unsends name a message by it alone.
 */
export const INSTAGRAM_MESSAGE_SCOPE = "instagram-message";
/** The scope a person's Instagram-scoped ID (IGSID) is unique in. */
export const INSTAGRAM_USER_SCOPE = "instagram-user";
const INSTAGRAM_REACTION_SCOPE = "instagram-reaction";
const INSTAGRAM_STATUS_SCOPE = "instagram-status";

const MAX_TEXT = 8192;
/** Meta batches events; nothing legitimate comes near this. */
const MAX_ITEMS_PER_DELIVERY = 1000;
const MAX_ATTACHMENTS_PER_MESSAGE = 30;
/**
 * A media URL is kept as the attachment's provider ID, which is indexed. One
 * longer than this is recorded as a failed attachment rather than stored.
 */
const MAX_ATTACHMENT_URL_LENGTH = 2000;
/** A link shown in a message's text; longer ones are left out. */
const MAX_LINK_LENGTH = 2000;

/** An Instagram-scoped user ID: a decimal number, as a string. */
export function isInstagramScopedId(value: unknown): value is string {
  return typeof value === "string" && /^\d{5,32}$/.test(value);
}

/** The thread key of the conversation with one person. */
export function instagramThreadKey(igsid: string): string {
  return `instagram:${igsid}`;
}

export function instagramEndpoint(igsid: string): ExternalEndpointReference {
  // No name: the webhook carries none, and one fetched later must not change
  // what a redelivered event looks like. The host fills it in from the
  // profile API.
  return {
    externalId: igsid,
    identityScope: INSTAGRAM_USER_SCOPE,
    endpointKind: "person",
  };
}

export function instagramConversation(
  igsid: string,
): ExternalConversationReference {
  return {
    externalThreadId: igsid,
    clientThreadKey: instagramThreadKey(igsid),
    kind: "direct",
  };
}

/**
 * An Instagram entry's messaging events, addressed to the professional
 * account the entry names.
 *
 * `standby` holds the same events when another app is the conversation's
 * primary receiver under the handover protocol; they are read too, so the
 * inbox does not go quiet because a bot holds the thread. Comment and
 * mention notifications (`changes`) are not messages and are not read.
 */
export function splitInstagramEntry(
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
 * A message the account itself sent, reported back by Instagram.
 *
 * Not an event yet, because only the host can tell what it is. Instagram
 * echoes every message of the account: the ones this application sent
 * (already stored, and possibly still on their way into the database) and
 * the ones a person typed in the Instagram app. The first kind must not be
 * stored twice; the second kind must appear as an outbound message. `events`
 * is what to apply when it turns out to be the second kind.
 */
export interface InstagramEcho {
  igsid: string;
  /** The `mid` Instagram assigned. */
  messageId: string;
  occurredAt?: string;
  text?: string;
  hasAttachments: boolean;
  events: NormalizedChannelEvent[];
}

/**
 * Something that happened to a message Instagram names by `mid`.
 *
 * Whether that message is stored here - and under which ID, since one
 * message of this application can be several of Instagram's - is the host's
 * to answer. It builds the events with {@link instagramReferenceEvents} once
 * it has, and drops the reference when the message is not here at all,
 * instead of leaving an event waiting for a message that will never come.
 */
export interface InstagramMessageReference {
  kind: "read" | "delete" | "edit" | "react" | "unreact";
  igsid: string;
  /** The `mid` the event names. */
  messageId: string;
  occurredAt?: string;
  /** Distinguishes two events of one kind on one message. */
  stamp: string;
  /** `edit`: the new text. */
  text?: string;
  /** `react`: the emoji. */
  emoji?: string;
}

export interface InstagramNormalization {
  /** New messages from people; applied as they are. */
  events: NormalizedChannelEvent[];
  echoes: InstagramEcho[];
  references: InstagramMessageReference[];
  /** People who wrote in this delivery, for the host to look up by name. */
  senders: string[];
}

/**
 * Normalize one account's share of a delivery without retaining the payload.
 *
 * A malformed item is skipped rather than thrown: the delivery is authentic
 * and may carry other events, and Meta does not send again what was
 * acknowledged.
 */
export function normalizeInstagramDelivery(
  delivery: MetaRoutedDelivery,
  context: MetaNormalizationContext,
): InstagramNormalization {
  const result: InstagramNormalization = {
    events: [],
    echoes: [],
    references: [],
    senders: [],
  };
  const payload = delivery.payload;
  if (!isRecord(payload) || !isInstagramScopedId(delivery.externalAccountId)) {
    return result;
  }
  // Bounded before anything is copied: one delivery's work stays finite.
  const messaging: unknown[] = Array.isArray(payload.messaging)
    ? payload.messaging.slice(0, MAX_ITEMS_PER_DELIVERY)
    : [];
  const standby: unknown[] = Array.isArray(payload.standby)
    ? payload.standby.slice(0, MAX_ITEMS_PER_DELIVERY - messaging.length)
    : [];
  const items = [...messaging, ...standby];
  const offered =
    (Array.isArray(payload.messaging) ? payload.messaging.length : 0) +
    (Array.isArray(payload.standby) ? payload.standby.length : 0);
  for (let extra = items.length; extra < offered; extra += 1) {
    context.onSkip?.({ item: "messaging", reason: "too_many_items" });
  }
  const seenEvents = new Set<string>();
  const seenEchoes = new Set<string>();
  const seenReferences = new Set<string>();
  for (const item of items) {
    const partial: InstagramNormalization = {
      events: [],
      echoes: [],
      references: [],
      senders: [],
    };
    try {
      normalizeItem(item, delivery.externalAccountId, context, partial);
      for (const event of [
        ...partial.events,
        ...partial.echoes.flatMap((echo) => echo.events),
      ]) {
        assertNormalizedChannelEvent(event);
      }
    } catch {
      // One unreadable item must not cost the others their delivery.
      context.onSkip?.({ item: "messaging", reason: "unreadable" });
      continue;
    }
    // The same event can sit in both lists, and Meta batches redeliveries.
    for (const event of partial.events) {
      if (seenEvents.has(event.eventId)) continue;
      seenEvents.add(event.eventId);
      result.events.push(event);
    }
    for (const echo of partial.echoes) {
      if (seenEchoes.has(echo.messageId)) continue;
      seenEchoes.add(echo.messageId);
      result.echoes.push(echo);
    }
    for (const reference of partial.references) {
      const key = `${reference.kind}:${reference.messageId}:${reference.igsid}:${reference.stamp}`;
      if (seenReferences.has(key)) continue;
      seenReferences.add(key);
      result.references.push(reference);
    }
    for (const sender of partial.senders) {
      if (!result.senders.includes(sender)) result.senders.push(sender);
    }
  }
  return result;
}

function envelope(context: MetaNormalizationContext, occurredAt?: string) {
  return {
    contractVersion: 1 as const,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: "instagram" as const,
    provider: "meta_cloud" as const,
    providerOccurredAt: occurredAt,
    receivedAt: context.receivedAt,
  };
}

/**
 * The events for a reference, once the host knows which stored message it is
 * about. `externalMessageId` is that message's own ID, which differs from
 * `reference.messageId` when Instagram named one part of it.
 */
export function instagramReferenceEvents(
  reference: InstagramMessageReference,
  externalMessageId: string,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const conversation = instagramConversation(reference.igsid);
  switch (reference.kind) {
    case "read":
      return [
        {
          // No provider time on purpose. Two receipts can cover the same
          // message, and the event for it must be the same event both times.
          ...envelope(context),
          eventId: `instagram:${externalMessageId}:status:read`,
          kind: "delivery.update",
          payload: {
            messageExternalId: externalMessageId,
            messageIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
            externalEventId: `${externalMessageId}:read`,
            externalEventScope: INSTAGRAM_STATUS_SCOPE,
            status: "read",
          },
        },
      ];
    case "delete":
      return [
        {
          // Stamped with the time it is applied, not Instagram's: an unsend
          // or an edit always comes after the message, whatever time the
          // notification carries, and must never lose to it.
          ...envelope(context),
          eventId: `instagram:${externalMessageId}:message.delete`,
          kind: "message.delete",
          payload: {
            conversation,
            externalMessageId,
            externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
          },
        },
      ];
    case "edit":
      return [
        {
          ...envelope(context),
          eventId: `instagram:${externalMessageId}:message.edit:${reference.stamp}`,
          kind: "message.edit",
          payload: {
            conversation,
            externalMessageId,
            externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
            textContent: reference.text ?? "",
            providerMetadata: { edited: true },
          },
        },
      ];
    default: {
      const removing = reference.kind === "unreact";
      const key = `${externalMessageId}:reaction:${reference.igsid}:${reference.stamp}`;
      return [
        {
          ...envelope(context, reference.occurredAt),
          eventId: `instagram:${key}:${reference.kind}`,
          kind: removing ? "reaction.delete" : "reaction.upsert",
          payload: {
            conversation,
            messageExternalId: externalMessageId,
            messageIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
            // One reaction per person per message: a change replaces the
            // earlier one and a removal finds it.
            externalReactionId: `${reference.igsid}:${externalMessageId}`,
            externalEventScope: INSTAGRAM_REACTION_SCOPE,
            reactor: instagramEndpoint(reference.igsid),
            emoji: removing ? "" : (reference.emoji ?? ""),
          },
        },
      ];
    }
  }
}

function normalizeItem(
  item: unknown,
  accountId: string,
  context: MetaNormalizationContext,
  result: InstagramNormalization,
): void {
  const skip = (reason: string) =>
    context.onSkip?.({ item: "messaging", reason });
  if (!isRecord(item)) return skip("not_an_object");
  const senderId = isRecord(item.sender) ? metaId(item.sender.id) : undefined;
  const recipientId = isRecord(item.recipient)
    ? metaId(item.recipient.id)
    : undefined;
  const occurredAt = metaTimestampToIso(item.timestamp);
  const stamp = timestampKey(item.timestamp);

  if (isRecord(item.message)) {
    const message = item.message;
    const echo = message.is_echo === true;
    // An echo is the account's own message: the person is the recipient.
    const igsid = echo ? recipientId : senderId;
    // A message the account sent to itself (Meta's webhook test) has no
    // customer on either side.
    if (!isInstagramScopedId(igsid) || igsid === accountId) {
      return skip("participant_missing");
    }
    const mid = optionalString(message.mid, 512);
    if (!mid) return skip("message_id_missing");
    if (message.is_deleted === true) {
      result.references.push({
        kind: "delete",
        igsid,
        messageId: mid,
        occurredAt,
        stamp: "deleted",
      });
      return;
    }
    const events = messageEvents(
      message,
      mid,
      igsid,
      echo,
      occurredAt,
      context,
    );
    if (echo) {
      result.echoes.push({
        igsid,
        messageId: mid,
        occurredAt,
        text: optionalString(message.text, MAX_TEXT),
        hasAttachments:
          Array.isArray(message.attachments) && message.attachments.length > 0,
        events,
      });
      return;
    }
    if (!result.senders.includes(igsid)) result.senders.push(igsid);
    result.events.push(...events);
    return;
  }

  // Everything else is something the person did.
  if (!isInstagramScopedId(senderId) || senderId === accountId) {
    return skip("sender_missing");
  }
  const igsid = senderId;

  if (isRecord(item.message_edit)) {
    const mid = optionalString(item.message_edit.mid, 512);
    const text = optionalString(item.message_edit.text, MAX_TEXT);
    if (!mid || text === undefined) return skip("edit_incomplete");
    const count = item.message_edit.num_edit;
    result.references.push({
      kind: "edit",
      igsid,
      messageId: mid,
      occurredAt,
      // The edit counter when there is one: it is what makes the second
      // edit of a message a different event from the first.
      stamp:
        (typeof count === "number" || typeof count === "string") &&
        /^\d{1,9}$/.test(String(count))
          ? String(count)
          : (stamp ?? "0"),
      text,
    });
    return;
  }
  if (isRecord(item.reaction)) {
    const mid = optionalString(item.reaction.mid, 512);
    const action = optionalString(item.reaction.action, 32);
    if (!mid || !stamp || (action !== "react" && action !== "unreact")) {
      return skip("reaction_incomplete");
    }
    const emoji =
      optionalString(item.reaction.emoji, 64) ??
      reactionEmoji(optionalString(item.reaction.reaction, 64));
    if (action === "react" && !emoji) return skip("reaction_incomplete");
    result.references.push({
      kind: action,
      igsid,
      messageId: mid,
      occurredAt,
      stamp,
      emoji: action === "react" ? emoji : undefined,
    });
    return;
  }
  if (isRecord(item.read)) {
    const mid = optionalString(item.read.mid, 512);
    if (!mid) return skip("read_incomplete");
    result.references.push({
      kind: "read",
      igsid,
      messageId: mid,
      occurredAt,
      stamp: "read",
    });
    return;
  }
  if (isRecord(item.postback)) {
    if (!result.senders.includes(igsid)) result.senders.push(igsid);
    result.events.push(
      ...postbackEvents(item.postback, igsid, stamp, occurredAt, context),
    );
    return;
  }
  if (isRecord(item.referral)) {
    result.events.push(
      ...referralEvents(item.referral, igsid, stamp, occurredAt, context),
    );
    return;
  }
  // Opt-ins, handover and policy notices are not messages. Counted, so a
  // kind of event this version does not read shows up in the log.
  skip("kind_not_read");
}

/** Instagram names its original reactions; newer ones carry the emoji. */
const REACTION_NAMES: Readonly<Record<string, string>> = {
  love: "\u2764\uFE0F",
  like: "\uD83D\uDC4D",
  laugh: "\uD83D\uDE02",
  haha: "\uD83D\uDE02",
  wow: "\uD83D\uDE2E",
  sad: "\uD83D\uDE22",
  angry: "\uD83D\uDE21",
};

function reactionEmoji(name: string | undefined): string | undefined {
  if (!name) return undefined;
  return REACTION_NAMES[name.toLowerCase()] ?? name;
}

function references(
  key: string,
  igsid: string,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
  /** The person did not write: record them as the thread's other party. */
  withParticipant = false,
): NormalizedChannelEvent[] {
  const base = envelope(context, occurredAt);
  const endpoint = instagramEndpoint(igsid);
  const conversation = instagramConversation(igsid);
  const events: NormalizedChannelEvent[] = [
    {
      ...base,
      eventId: `instagram:${key}:endpoint.upsert`,
      kind: "endpoint.upsert",
      payload: { endpoint, verificationState: "provider_verified" },
    },
    {
      ...base,
      eventId: `instagram:${key}:conversation.upsert`,
      kind: "conversation.upsert",
      payload: { conversation },
    },
  ];
  if (withParticipant) {
    events.push({
      ...base,
      eventId: `instagram:${key}:participant.upsert`,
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

function messageEvents(
  message: Record<string, unknown>,
  mid: string,
  igsid: string,
  echo: boolean,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const base = envelope(context, occurredAt);
  const conversation = instagramConversation(igsid);
  const parts = messageParts(message);
  const replyTo = isRecord(message.reply_to)
    ? optionalString(message.reply_to.mid, 512)
    : undefined;
  const events = references(mid, igsid, occurredAt, context, echo);
  parts.forEach((part, index) => {
    // Instagram allows several attachments on one message; the inbox shows
    // one file per message. Each further attachment becomes a message of its
    // own, keyed off the real ID, so none is lost.
    const externalMessageId = index === 0 ? mid : `${mid}:a${index}`;
    const payload: MessageUpsertEventPayload = {
      conversation,
      externalMessageId,
      externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
      // A message somebody typed in the Instagram app (or sent through
      // another tool) is the business speaking.
      direction: echo ? "outbound" : "inbound",
      sender: echo ? undefined : instagramEndpoint(igsid),
      normalizedType: part.normalizedType,
      textContent: part.text,
      replyToExternalMessageId: index === 0 ? replyTo : undefined,
      attachments: part.attachments,
      providerMetadata: {
        ...part.metadata,
        ...(echo ? { echo: true } : {}),
        ...(index > 0 ? { partOf: mid } : {}),
      },
    };
    events.push({
      ...base,
      eventId: `instagram:${externalMessageId}:message.upsert`,
      kind: "message.upsert",
      payload,
    });
  });
  return events;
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
    text: `[Unsupported Instagram message${kind ? ` (${kind})` : ""}. Open Instagram to see it.]`,
    metadata: { unsupportedType: kind ?? "unknown" },
  };
}

/** A link safe to show: HTTPS and of a bounded length. */
function link(value: unknown): string | undefined {
  const url = optionalString(value, 8192);
  return url && url.length <= MAX_LINK_LENGTH && /^https:\/\//i.test(url)
    ? url
    : undefined;
}

function messageParts(message: Record<string, unknown>): MessagePart[] {
  const text = optionalString(message.text, MAX_TEXT);
  const quickReply = isRecord(message.quick_reply)
    ? optionalString(message.quick_reply.payload, 1000)
    : undefined;
  const referral = isRecord(message.referral)
    ? referralSummary(message.referral)
    : undefined;
  // A reply to one of the account's stories names the story, not a message.
  const story =
    isRecord(message.reply_to) && isRecord(message.reply_to.story)
      ? message.reply_to.story
      : undefined;
  const storyUrl = story ? link(story.url) : undefined;
  const storyId = story ? metaId(story.id) : undefined;
  const baseMetadata: Record<string, unknown> = {
    ...(quickReply ? { quickReplyPayload: quickReply } : {}),
    ...(referral ? { referral: referral.metadata } : {}),
    ...(story
      ? {
          storyReply: {
            ...(storyId ? { id: storyId } : {}),
            ...(storyUrl ? { url: storyUrl } : {}),
          },
        }
      : {}),
  };
  const rawAttachments = Array.isArray(message.attachments)
    ? message.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
    : [];
  const parts: MessagePart[] = [];
  const lines: string[] = [];
  if (story) {
    lines.push(
      storyUrl
        ? `[Replied to your story: ${storyUrl}]`
        : "[Replied to your story]",
    );
  }
  if (text) lines.push(text);
  for (const raw of rawAttachments) {
    const part = attachmentPart(raw);
    if (!part) continue;
    // Shares, mentions and hearts are text; files are parts of their own.
    if (part.attachments) parts.push(part);
    else if (part.text) {
      lines.push(part.text);
      Object.assign(baseMetadata, part.metadata);
    }
  }
  if (referral) lines.push(referral.text);
  const body = lines.join("\n") || undefined;
  if (parts.length === 0) {
    // `is_unsupported` is Instagram's own flag for what the API cannot
    // deliver (disappearing media, some stickers and voice formats). A
    // message with nothing readable in it is treated the same way.
    if (!body || message.is_unsupported === true) {
      const placeholder = unsupported();
      return [
        {
          ...placeholder,
          text: body ? `${body}\n${placeholder.text}` : placeholder.text,
          metadata: { ...baseMetadata, ...placeholder.metadata },
        },
      ];
    }
    return [{ normalizedType: "text", text: body, metadata: baseMetadata }];
  }
  // The text rides on the first file, the way a caption does. A reel
  // brings its own title, which follows what the person wrote.
  parts[0] = {
    ...parts[0]!,
    text: [body, parts[0]!.text].filter(Boolean).join("\n") || undefined,
    metadata: { ...parts[0]!.metadata, ...baseMetadata },
  };
  return parts;
}

/** Attachment types that are a file to download. */
const MEDIA_KINDS: Readonly<Record<string, string>> = {
  image: "image",
  video: "video",
  audio: "audio",
  file: "document",
  // A reel sent into the thread is delivered as its video.
  reel: "video",
  ig_reel: "video",
};

/**
 * Attachment types that point at someone's Instagram content.
 *
 * Only a link is kept. Instagram does not say whether a shared post is a
 * picture or a video, and for a story Meta's platform terms say the media
 * must not be stored: it is shown from Instagram's own URL for as long as
 * the story exists.
 */
const SHARE_LABELS: Readonly<Record<string, string>> = {
  share: "Shared a post",
  ig_post: "Shared a post",
  media: "Shared a post",
  story: "Shared a story",
  ig_story: "Shared a story",
  story_mention: "Mentioned you in their story",
};

function attachmentPart(raw: unknown): MessagePart | null {
  if (!isRecord(raw)) return null;
  const type = (optionalString(raw.type, 64) ?? "unknown").toLowerCase();
  const payload = isRecord(raw.payload) ? raw.payload : {};
  const url = optionalString(payload.url, 8192);

  if (type === "like_heart") {
    return {
      normalizedType: "text",
      text: "\u2764\uFE0F",
      metadata: { likeHeart: true },
    };
  }
  const label = SHARE_LABELS[type];
  if (label) {
    const title = optionalString(payload.title, 512);
    const shown = link(url);
    const reference =
      type === "story_mention" ? "storyMention" : "sharedContent";
    return {
      normalizedType: "text",
      text: [`[${label}]`, title, shown].filter(Boolean).join("\n"),
      metadata: { [reference]: { type, ...(shown ? { url: shown } : {}) } },
    };
  }
  if (type === "fallback" || type === "template") {
    const title =
      optionalString(raw.title, 512) ?? optionalString(payload.title, 512);
    const shown = link(raw.url) ?? link(url);
    const lines = [title, shown].filter(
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
  const kind = MEDIA_KINDS[type];
  if (!kind || !url) return unsupported(type);
  const reel = type === "reel" || type === "ig_reel";
  const reelId = reel ? metaId(payload.reel_video_id) : undefined;
  // Fetched later by this server, so it must be a URL the fetcher will
  // follow: HTTPS, on one of Meta's own hosts.
  const fetchable =
    isMetaMediaUrl(url) && url.length <= MAX_ATTACHMENT_URL_LENGTH;
  return {
    normalizedType: kind,
    text: reel ? optionalString(payload.title, 1024) : undefined,
    metadata: reel
      ? { sharedReel: { ...(reelId ? { reelVideoId: reelId } : {}) } }
      : undefined,
    attachments: [
      {
        ordinal: 0,
        kind,
        ...(fetchable
          ? { providerAttachmentId: url, status: "pending" as const }
          : {
              status: "failed" as const,
              errorCode: "attachment_reference_rejected",
            }),
        fileName: kind === "document" ? fileNameFromUrl(url) : undefined,
      },
    ],
  };
}

function postbackEvents(
  postback: Record<string, unknown>,
  igsid: string,
  stamp: string | undefined,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const title = optionalString(postback.title, MAX_TEXT);
  const data = optionalString(postback.payload, 1000);
  // An icebreaker or button tap has a message ID on current API versions.
  const id =
    optionalString(postback.mid, 512) ??
    (stamp ? `postback:${igsid}:${stamp}` : undefined);
  if (!id) return [];
  return [
    ...references(id, igsid, occurredAt, context),
    {
      ...envelope(context, occurredAt),
      eventId: `instagram:${id}:message.upsert`,
      kind: "message.upsert",
      payload: {
        conversation: instagramConversation(igsid),
        externalMessageId: id,
        externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
        // Tapping a button is the person speaking: it opens the reply window.
        direction: "inbound",
        sender: instagramEndpoint(igsid),
        normalizedType: "text",
        textContent: title ?? (data ? `[Button: ${data}]` : "[Button tapped]"),
        providerMetadata: {
          postback: true,
          ...(data ? { postbackPayload: data } : {}),
        },
      },
    },
  ];
}

function referralEvents(
  referral: Record<string, unknown>,
  igsid: string,
  stamp: string | undefined,
  occurredAt: string | undefined,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  if (!stamp) return [];
  const id = `referral:${igsid}:${stamp}`;
  const summary = referralSummary(referral);
  return [
    ...references(id, igsid, occurredAt, context, true),
    {
      ...envelope(context, occurredAt),
      eventId: `instagram:${id}:message.upsert`,
      kind: "message.upsert",
      payload: {
        conversation: instagramConversation(igsid),
        externalMessageId: id,
        externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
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
  const source = optionalString(referral.source, 200);
  const type = optionalString(referral.type, 64);
  const ref = optionalString(referral.ref, 500);
  const adId = metaId(referral.ad_id);
  const productId = isRecord(referral.product)
    ? metaId(referral.product.id)
    : undefined;
  const adsContext = isRecord(referral.ads_context_data)
    ? referral.ads_context_data
    : {};
  const adTitle = optionalString(adsContext.ad_title, 300);
  const origin = productId
    ? `a product page (${productId})`
    : source === "ADS" || adId
      ? `an ad${adTitle ? ` ("${adTitle}")` : adId ? ` (${adId})` : ""}`
      : "an ig.me link";
  return {
    text: `[Came from ${origin}${ref ? ` - ref: ${ref}` : ""}]`,
    metadata: {
      ...(source ? { source } : {}),
      ...(type ? { type } : {}),
      ...(ref ? { ref } : {}),
      ...(adId ? { adId } : {}),
      ...(productId ? { productId } : {}),
    },
  };
}

function timestampKey(value: unknown): string | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === "string" && /^\d{1,16}$/.test(value)
      ? value
      : undefined;
}
