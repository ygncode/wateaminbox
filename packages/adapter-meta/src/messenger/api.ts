import {
  isMetaObjectId,
  type MetaFetch,
  type MetaGraphClient,
  MetaGraphError,
  MetaMediaError,
} from "../core/graph.js";
import { downloadMetaMedia, type MetaMediaDownload } from "../core/media.js";
import { optionalString } from "../core/webhook.js";

/** Permissions a Page access token needs for this channel. */
export const MESSENGER_REQUIRED_PERMISSIONS = [
  "pages_messaging",
  "pages_manage_metadata",
] as const;

/**
 * The Page webhook fields this channel reads. The Page is subscribed to
 * exactly these when it is connected; the Meta app must offer the same ones
 * on its Messenger webhook configuration.
 */
export const MESSENGER_WEBHOOK_FIELDS = [
  "messages",
  "messaging_postbacks",
  "message_deliveries",
  "message_reads",
  "message_echoes",
  "message_reactions",
  "messaging_referrals",
] as const;

/** Messenger refuses an attachment upload larger than this. */
export const MESSENGER_ATTACHMENT_LIMIT_BYTES = 25 * 1024 * 1024;

export interface MessengerPage {
  id: string;
  name: string;
  username?: string;
}

/**
 * The Page an access token speaks for.
 *
 * Asked as `me` on purpose: for a Page access token `me` is the Page, while
 * a user or system-user token answers with a person. Only a Page token can
 * send as the Page, so this is the check that the pasted token is one.
 */
export async function getMessengerTokenPage(
  graph: MetaGraphClient,
  accessToken: string,
): Promise<MessengerPage | null> {
  const result = await graph.request<Record<string, unknown>>({
    path: "me",
    accessToken,
    query: { fields: "id,name,username" },
  });
  const id = optionalString(result.id, 64);
  const name = optionalString(result.name, 200);
  if (!id || !isMetaObjectId(id) || !name) return null;
  return { id, name, username: optionalString(result.username, 100) };
}

/** Subscribe this deployment's Meta app to a Page's messaging webhooks. */
export async function subscribeMessengerPage(
  graph: MetaGraphClient,
  accessToken: string,
  pageId: string,
): Promise<void> {
  const result = await graph.request<{ success?: unknown }>({
    method: "POST",
    path: `${pageId}/subscribed_apps`,
    accessToken,
    query: { subscribed_fields: MESSENGER_WEBHOOK_FIELDS.join(",") },
  });
  if (result.success !== true) throw new MetaGraphError("invalid_response");
}

export async function unsubscribeMessengerPage(
  graph: MetaGraphClient,
  accessToken: string,
  pageId: string,
): Promise<void> {
  await graph.request({
    method: "DELETE",
    path: `${pageId}/subscribed_apps`,
    accessToken,
  });
}

/** How a message is allowed to be sent right now. */
export type MessengerMessagingType =
  | { messagingType: "RESPONSE" }
  | { messagingType: "MESSAGE_TAG"; tag: "HUMAN_AGENT" };

export interface MessengerSendRequest {
  pageId: string;
  /** The person's Page-scoped ID. */
  recipient: string;
  messaging: MessengerMessagingType;
  /** Echoed back on the message's echo webhook. */
  metadata: string;
  replyToMessageId?: string;
}

function envelopeOf(request: MessengerSendRequest): Record<string, unknown> {
  return {
    recipient: { id: request.recipient },
    messaging_type: request.messaging.messagingType,
    ...(request.messaging.messagingType === "MESSAGE_TAG"
      ? { tag: request.messaging.tag }
      : {}),
    ...(request.replyToMessageId
      ? { reply_to: { mid: request.replyToMessageId } }
      : {}),
  };
}

function messageIdOf(result: { message_id?: unknown }): string {
  const id = optionalString(result.message_id, 512);
  // Accepted without an ID: it was sent, but nothing can ever be matched to
  // it. The caller reports that as an unknown outcome.
  if (!id) throw new MetaGraphError("invalid_response");
  return id;
}

/** Send a text message; returns the `mid` Messenger assigned. */
export async function sendMessengerText(
  graph: MetaGraphClient,
  accessToken: string,
  request: MessengerSendRequest,
  text: string,
): Promise<string> {
  return messageIdOf(
    await graph.request<{ message_id?: unknown }>({
      method: "POST",
      path: `${request.pageId}/messages`,
      accessToken,
      json: {
        ...envelopeOf(request),
        message: { text, metadata: request.metadata },
      },
    }),
  );
}

export type MessengerAttachmentType = "image" | "video" | "audio" | "file";

/**
 * Send a file by uploading it with the message.
 *
 * The Send API also takes a URL, but that must be one Meta can fetch, and a
 * workspace's media is private. Uploading the bytes needs nothing public.
 */
export async function sendMessengerAttachment(
  graph: MetaGraphClient,
  accessToken: string,
  request: MessengerSendRequest,
  attachment: {
    type: MessengerAttachmentType;
    data: Uint8Array;
    contentType: string;
    fileName: string;
  },
): Promise<string> {
  const form = new FormData();
  for (const [name, value] of Object.entries(envelopeOf(request))) {
    form.set(name, typeof value === "string" ? value : JSON.stringify(value));
  }
  form.set(
    "message",
    JSON.stringify({
      attachment: { type: attachment.type, payload: { is_reusable: false } },
      metadata: request.metadata,
    }),
  );
  form.set(
    "filedata",
    new Blob([attachment.data as BlobPart], { type: attachment.contentType }),
    attachment.fileName,
  );
  return messageIdOf(
    await graph.request<{ message_id?: unknown }>({
      method: "POST",
      path: `${request.pageId}/messages`,
      accessToken,
      form,
      // The upload and send are one request; an unanswered result is
      // uncertain and can be confirmed by a later echo, not retried blindly.
      timeoutMs: 25_000,
    }),
  );
}

export type MessengerSenderAction = "typing_on" | "typing_off" | "mark_seen";

/** Show the person that the Page is typing, or has seen their messages. */
export async function sendMessengerSenderAction(
  graph: MetaGraphClient,
  accessToken: string,
  pageId: string,
  recipient: string,
  action: MessengerSenderAction,
): Promise<void> {
  await graph.request({
    method: "POST",
    path: `${pageId}/messages`,
    accessToken,
    json: { recipient: { id: recipient }, sender_action: action },
  });
}

export interface MessengerUserProfile {
  name?: string;
  /** A short-lived URL on Meta's CDN. */
  pictureUrl?: string;
}

/**
 * A person's public profile, or null when Meta will not share it.
 *
 * Meta withholds profiles in several ordinary situations (the person's
 * privacy settings, an app without the profile access feature, a region's
 * rules). That is an answer, not a fault, so it is not thrown.
 */
export async function getMessengerUserProfile(
  graph: MetaGraphClient,
  accessToken: string,
  psid: string,
  timeoutMs?: number,
): Promise<MessengerUserProfile | null> {
  if (!isMetaObjectId(psid)) return null;
  let result: Record<string, unknown>;
  try {
    result = await graph.request<Record<string, unknown>>({
      path: psid,
      accessToken,
      query: { fields: "first_name,last_name,profile_pic" },
      timeoutMs,
    });
  } catch (error) {
    if (
      error instanceof MetaGraphError &&
      error.kind === "http" &&
      !error.rateLimited &&
      !error.serverFault &&
      !error.tokenInvalid
    ) {
      return null;
    }
    throw error;
  }
  const name = [
    optionalString(result.first_name, 100),
    optionalString(result.last_name, 100),
  ]
    .filter(Boolean)
    .join(" ")
    .trim();
  return {
    name: optionalString(name, 200),
    pictureUrl: optionalString(result.profile_pic, 4096),
  };
}

/** Download an inbound attachment from the CDN URL its webhook carried. */
export async function downloadMessengerAttachment(
  url: string,
  maxBytes: number,
  fetchImpl?: MetaFetch,
): Promise<MetaMediaDownload> {
  // Attachment URLs are signed and public: no token is sent with them.
  return downloadMetaMedia({ url, maxBytes, fetch: fetchImpl });
}

/** Download a profile picture, or null when the person has none to show. */
export async function downloadMessengerProfilePicture(
  profile: MessengerUserProfile | null,
  maxBytes: number,
  fetchImpl?: MetaFetch,
): Promise<Uint8Array | null> {
  if (!profile?.pictureUrl) return null;
  try {
    return (
      await downloadMetaMedia({
        url: profile.pictureUrl,
        maxBytes,
        fetch: fetchImpl,
      })
    ).data;
  } catch (error) {
    // Gone or refused is "no picture"; a fault that may pass is retried.
    if (error instanceof MetaMediaError && error.code !== "unavailable") {
      return null;
    }
    throw error;
  }
}
