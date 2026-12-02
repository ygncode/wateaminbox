import { createHash } from "node:crypto";
import {
  assertNormalizedChannelEvent,
  type ExternalConversationReference,
  type ExternalEndpointReference,
  type NormalizedAttachment,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";

export const LINE_PERSONAL_CHANNEL = "line" as const;
export const LINE_PERSONAL_PROVIDER = "line_personal" as const;
export const LINE_USER_IDENTITY_SCOPE = "line-user";
/** An image of imported history that has not been downloaded yet. */
export const LINE_HISTORY_MEDIA_DEFERRED = "line_history_media_deferred";

/**
 * The fields of a LINE talk message this adapter reads.
 *
 * Structural rather than imported from linejs so normalization can be tested
 * without the client library, and so a library upgrade that reshapes its own
 * types cannot silently reshape stored events.
 */
export interface LineRawMessage {
  id: string;
  from: string;
  to: string;
  createdTime: number | bigint | string;
  deliveredTime?: number | bigint | string;
  text?: string | null;
  contentType?: number | string | null;
  contentMetadata?: Record<string, string> | null;
  chunks?: unknown[] | null;
  relatedMessageId?: string | null;
}

export interface LineNormalizeContext {
  companyId: string;
  channelAccountId: string;
  /** The mid of the connected account itself. */
  selfMid: string;
  receivedAt: string;
  /** Display names by mid, for users and for group chats. */
  names?: ReadonlyMap<string, string>;
  /**
   * The message comes from a history fetch rather than the live stream. It is
   * stored without raising unread counts, cases or notifications.
   */
  historySync?: boolean;
  /** Stored media for this message, when the host already fetched it. */
  attachment?: NormalizedAttachment;
  /** Set when the text of a sealed message could not be recovered. */
  undecryptable?: boolean;
}

export type LineChatKind = "direct" | "group";

/** Chats this adapter carries: 1:1 (`u`), groups (`c`) and rooms (`r`). */
export function lineChatKind(mid: string): LineChatKind | null {
  if (mid.startsWith("u")) return "direct";
  if (mid.startsWith("c") || mid.startsWith("r")) return "group";
  return null;
}

/**
 * Which chat a message belongs to.
 *
 * A group message is addressed to the group. A 1:1 message is addressed to a
 * person, so the chat is whichever side is not this account.
 */
export function lineChatMid(
  message: Pick<LineRawMessage, "from" | "to">,
  selfMid: string,
): string | null {
  const toKind = lineChatKind(message.to);
  if (toKind === "group") return message.to;
  if (toKind !== "direct") return null;
  const peer = message.from === selfMid ? message.to : message.from;
  return lineChatKind(peer) === "direct" ? peer : null;
}

export function lineConversationReference(
  chatMid: string,
  names?: ReadonlyMap<string, string>,
): ExternalConversationReference {
  const kind = lineChatKind(chatMid) ?? "direct";
  const subject = kind === "group" ? names?.get(chatMid) : undefined;
  return {
    externalThreadId: chatMid,
    clientThreadKey: `line:${chatMid}`,
    kind,
    ...(subject ? { subject } : {}),
  };
}

export function lineUserEndpoint(
  mid: string,
  names?: ReadonlyMap<string, string>,
): ExternalEndpointReference {
  const displayName = names?.get(mid);
  return {
    externalId: mid,
    identityScope: LINE_USER_IDENTITY_SCOPE,
    endpointKind: "person",
    ...(displayName ? { displayName } : {}),
  };
}

/** LINE message ids are unique per chat as far as this adapter relies on. */
export function lineMessageIdentityScope(chatMid: string): string {
  return `line-chat:${chatMid}`;
}

const CONTENT_TYPE_NAMES: Record<string, string> = {
  "0": "NONE",
  "1": "IMAGE",
  "2": "VIDEO",
  "3": "AUDIO",
  "7": "STICKER",
  "13": "CONTACT",
  "14": "FILE",
  "15": "LOCATION",
  "22": "FLEX",
};

/** How a message type v1 does not carry is shown to a person. */
const CONTENT_TYPE_LABELS: Record<string, string> = {
  STICKER: "Sticker",
  VIDEO: "Video",
  AUDIO: "Voice message",
  FILE: "File",
  LOCATION: "Location",
  CONTACT: "Contact",
  RICH: "Rich message",
  FLEX: "Rich message",
  EXTIMAGE: "Photo",
  CHATEVENT: "Chat event",
  LINK: "Link",
  CALL: "Call",
};

export function lineContentTypeName(value: LineRawMessage["contentType"]) {
  if (value === null || value === undefined) return "NONE";
  const text = String(value);
  return CONTENT_TYPE_NAMES[text] ?? text.toUpperCase();
}

export function isLineSealedMessage(message: LineRawMessage): boolean {
  return (
    (Array.isArray(message.chunks) && message.chunks.length > 0) ||
    Boolean(message.contentMetadata?.e2eeVersion)
  );
}

export function lineTimestampMs(
  value: number | bigint | string | undefined,
): number | null {
  if (value === undefined || value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Where an older-history request resumes: the oldest message already held.
 * LINE pages backwards from a (delivered time, message id) pair.
 */
export function lineHistoryCursor(message: LineRawMessage): string | null {
  const delivered =
    lineTimestampMs(message.deliveredTime) ??
    lineTimestampMs(message.createdTime);
  if (!delivered || !/^\d+$/.test(message.id)) return null;
  return `${delivered}:${message.id}`;
}

export function parseLineHistoryCursor(
  cursor: string | null | undefined,
): { deliveredTime: number; messageId: string } | null {
  const match = /^(\d+):(\d+)$/.exec(cursor ?? "");
  if (!match) return null;
  return { deliveredTime: Number(match[1]), messageId: match[2]! };
}

/**
 * One LINE message as a `message.upsert`, or nothing when it belongs to a
 * chat type this adapter does not carry (open chats, official accounts).
 *
 * Live and history deliveries use different event ids. The same message can
 * arrive both ways with payloads that differ in harmless detail (a display
 * name resolved later, media fetched or not), and an id reused with another
 * payload is quarantined as an identity collision. The message row itself is
 * still deduplicated on its external id.
 */
export function normalizeLineMessage(
  message: LineRawMessage,
  context: LineNormalizeContext,
): NormalizedChannelEvent[] {
  const chatMid = lineChatMid(message, context.selfMid);
  if (!chatMid || !message.id) return [];
  const occurredMs = lineTimestampMs(message.createdTime);
  const outbound = message.from === context.selfMid;
  const contentType = lineContentTypeName(message.contentType);
  const conversation = lineConversationReference(chatMid, context.names);

  let normalizedType = "text";
  let textContent: string | undefined;
  let attachments: NormalizedAttachment[] | undefined;
  if (contentType === "NONE") {
    textContent = context.undecryptable
      ? "[Encrypted message could not be decrypted]"
      : (message.text ?? "");
  } else if (contentType === "IMAGE") {
    normalizedType = "image";
    attachments = [
      context.attachment ??
        (context.historySync
          ? // Not fetched yet is not broken: imported history brings only its
            // newest images with it, and the host fetches the rest later.
            {
              ordinal: 0,
              kind: "image",
              providerAttachmentId: message.id,
              status: "pending",
              errorCode: LINE_HISTORY_MEDIA_DEFERRED,
            }
          : {
              ordinal: 0,
              kind: "image",
              providerAttachmentId: message.id,
              status: "failed",
              errorCode: "line_media_unavailable",
            }),
    ];
  } else {
    // Kept as text, deliberately: v1 carries no stickers, files or locations,
    // and a bubble that claims to be an image we cannot show is worse than one
    // that says what arrived. The label is also what the inbox list shows as
    // the conversation's latest message, so it has to read as a sentence a
    // person understands rather than a protocol constant.
    textContent = `[${CONTENT_TYPE_LABELS[contentType] ?? "Unsupported message"}]`;
  }

  const deliveredMs = lineTimestampMs(message.deliveredTime);
  const payload = {
    conversation,
    externalMessageId: message.id,
    externalIdentityScope: lineMessageIdentityScope(chatMid),
    direction: outbound ? ("outbound" as const) : ("inbound" as const),
    ...(outbound
      ? {}
      : { sender: lineUserEndpoint(message.from, context.names) }),
    normalizedType,
    ...(textContent !== undefined ? { textContent } : {}),
    ...(message.relatedMessageId
      ? { replyToExternalMessageId: message.relatedMessageId }
      : {}),
    ...(attachments ? { attachments } : {}),
    ...(context.historySync ? { historySync: true } : {}),
    providerMetadata: {
      line: {
        contentType,
        sealed: isLineSealedMessage(message),
        ...(deliveredMs ? { deliveredTime: deliveredMs } : {}),
      },
    },
  };
  const event: NormalizedChannelEvent = {
    contractVersion: 1,
    eventId: context.historySync
      ? `line:history:${message.id}:${shortDigest(payload)}`
      : `line:message:${message.id}`,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: LINE_PERSONAL_CHANNEL,
    provider: LINE_PERSONAL_PROVIDER,
    kind: "message.upsert",
    ...(occurredMs
      ? { providerOccurredAt: new Date(occurredMs).toISOString() }
      : {}),
    receivedAt: context.receivedAt,
    payload,
  };
  assertNormalizedChannelEvent(event);
  return [event];
}

/**
 * The other person in a 1:1 chat, as a participant.
 *
 * A message this account sent carries no sender, so a chat whose only known
 * messages are outbound would otherwise have nobody in it and no customer to
 * attach. The id covers the payload, so a renamed contact is a new event
 * rather than a collision.
 */
export function normalizeLineDirectParticipant(
  peerMid: string,
  context: Omit<LineNormalizeContext, "selfMid" | "attachment">,
): NormalizedChannelEvent {
  const endpoint = lineUserEndpoint(peerMid, context.names);
  const payload = {
    conversation: lineConversationReference(peerMid, context.names),
    endpoint,
    participantKind: "external" as const,
    role: endpoint.endpointKind,
    isSelf: false,
  };
  const event: NormalizedChannelEvent = {
    contractVersion: 1,
    eventId: `line:participant:${peerMid}:${shortDigest(payload)}`,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: LINE_PERSONAL_CHANNEL,
    provider: LINE_PERSONAL_PROVIDER,
    kind: "participant.upsert",
    receivedAt: context.receivedAt,
    payload,
  };
  assertNormalizedChannelEvent(event);
  return event;
}

export function normalizeLineAccountStatus(
  context: { companyId: string; channelAccountId: string; receivedAt: string },
  status: "connecting" | "connected" | "degraded" | "disconnected" | "error",
  providerStatus?: string,
): NormalizedChannelEvent {
  const event: NormalizedChannelEvent = {
    contractVersion: 1,
    eventId: `line:status:${status}:${providerStatus ?? "-"}:${context.receivedAt}`,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: LINE_PERSONAL_CHANNEL,
    provider: LINE_PERSONAL_PROVIDER,
    kind: "account.status",
    receivedAt: context.receivedAt,
    payload: { status, ...(providerStatus ? { providerStatus } : {}) },
  };
  assertNormalizedChannelEvent(event);
  return event;
}

/**
 * Where a chat's history import stands.
 *
 * The id covers the payload, so a checkpoint that says nothing new is a
 * duplicate. A caller that needs its answer applied even when it repeats an
 * earlier one (a request for older messages, a re-import after a failure)
 * passes a `requestGeneration`, which makes the payload its own.
 */
export function normalizeLineSyncCheckpoint(
  chatMid: string,
  context: Omit<LineNormalizeContext, "selfMid" | "attachment">,
  checkpoint: {
    status: "available" | "exhausted" | "failed";
    cursor?: string | null;
    requestGeneration?: number;
    errorCode?: string;
  },
): NormalizedChannelEvent {
  const payload = {
    conversation: lineConversationReference(chatMid, context.names),
    status: checkpoint.status,
    ...(checkpoint.cursor ? { cursorOrAnchor: checkpoint.cursor } : {}),
    ...(checkpoint.requestGeneration !== undefined
      ? { requestGeneration: checkpoint.requestGeneration }
      : {}),
    ...(checkpoint.errorCode ? { errorCode: checkpoint.errorCode } : {}),
  };
  const event: NormalizedChannelEvent = {
    contractVersion: 1,
    eventId: `line:sync:${chatMid}:${shortDigest(payload)}`,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: LINE_PERSONAL_CHANNEL,
    provider: LINE_PERSONAL_PROVIDER,
    kind: "sync.checkpoint",
    receivedAt: context.receivedAt,
    payload,
  };
  assertNormalizedChannelEvent(event);
  return event;
}

/** Image type from magic bytes; sealed media arrives without a MIME type. */
export function sniffLineImageType(data: Uint8Array): string | null {
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return "image/png";
  }
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    return "image/gif";
  }
  if (
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function shortDigest(value: unknown): string {
  return createHash("sha256")
    .update(stableJson(value))
    .digest("hex")
    .slice(0, 16);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
