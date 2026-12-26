import {
  isMetaObjectId,
  type MetaFetch,
  type MetaGraphClient,
  MetaGraphError,
  MetaMediaError,
} from "../core/graph.js";
import { downloadMetaMedia, type MetaMediaDownload } from "../core/media.js";
import { isRecord, optionalString } from "../core/webhook.js";

/** Permissions the Page access token needs for this channel. */
export const INSTAGRAM_REQUIRED_PERMISSIONS = [
  "instagram_basic",
  "instagram_manage_messages",
  "pages_manage_metadata",
] as const;

/**
 * The fields of the app's **Instagram** webhook this channel reads. They are
 * switched on once, in the Meta app dashboard; there is no API call a
 * connect could make for them. Echoes of the account's own messages arrive
 * with `messages`.
 */
export const INSTAGRAM_WEBHOOK_FIELDS = [
  "messages",
  "messaging_postbacks",
  "messaging_seen",
  "message_reactions",
  "messaging_referral",
  "message_edit",
] as const;

/** Instagram's limits for media sent by URL. */
export const INSTAGRAM_IMAGE_LIMIT_BYTES = 8 * 1024 * 1024;
export const INSTAGRAM_MEDIA_LIMIT_BYTES = 25 * 1024 * 1024;

export interface InstagramPage {
  id: string;
  name: string;
}

/**
 * The Page an access token speaks for.
 *
 * Asked as `me` on purpose: for a Page access token `me` is the Page, while
 * a user or system-user token answers with a person. Instagram messages are
 * sent as the Page's linked account, so this is the check that the pasted
 * token is the Page's own.
 */
export async function getInstagramTokenPage(
  graph: MetaGraphClient,
  accessToken: string,
): Promise<InstagramPage | null> {
  const result = await graph.request<Record<string, unknown>>({
    path: "me",
    accessToken,
    query: { fields: "id,name" },
  });
  const id = optionalString(result.id, 64);
  const name = optionalString(result.name, 200);
  if (!id || !isMetaObjectId(id) || !name) return null;
  return { id, name };
}

export interface InstagramAccount {
  /** The professional account ID webhooks name the account by. */
  id: string;
  username?: string;
  name?: string;
}

/**
 * The Instagram professional account linked to a Page, or null when the
 * Page has none (or the token may not see it).
 */
export async function getInstagramAccountOfPage(
  graph: MetaGraphClient,
  accessToken: string,
  pageId: string,
): Promise<InstagramAccount | null> {
  if (!isMetaObjectId(pageId)) return null;
  const result = await graph.request<Record<string, unknown>>({
    path: pageId,
    accessToken,
    query: { fields: "instagram_business_account{id,username,name}" },
  });
  const account = result.instagram_business_account;
  if (!isRecord(account)) return null;
  const id = optionalString(account.id, 64);
  if (!id || !isMetaObjectId(id)) return null;
  return {
    id,
    username: optionalString(account.username, 100),
    name: optionalString(account.name, 200),
  };
}

/**
 * Page fields tried, in order, to install the app on an account's Page.
 *
 * Instagram deliveries for an account reached through its Page only flow
 * while the app is installed on that Page, which means subscribed to at
 * least one Page field. Which one does not matter to Instagram. `messages`
 * is the natural one but needs `pages_messaging`, which a token made only
 * for Instagram may not carry; `feed` needs nothing beyond what Instagram
 * messaging already requires.
 */
export const INSTAGRAM_PAGE_SUBSCRIPTION_FIELDS = ["messages", "feed"] as const;

/** Whether Graph refused a request for what it is, not for a passing fault. */
function refused(error: unknown): boolean {
  return (
    error instanceof MetaGraphError &&
    error.kind === "http" &&
    !error.rateLimited &&
    !error.serverFault &&
    !error.tokenInvalid
  );
}

/**
 * Install this deployment's Meta app on the Page of an Instagram account.
 *
 * `POST subscribed_apps` replaces the app's whole field list for the Page,
 * and the same Page may already be connected as a Messenger account with
 * fields of its own. So an app that is already installed is left exactly as
 * it is, and nothing is posted.
 */
export async function subscribeInstagramPage(
  graph: MetaGraphClient,
  accessToken: string,
  pageId: string,
  appId: string,
): Promise<void> {
  const current = await graph.request<{ data?: unknown }>({
    path: `${pageId}/subscribed_apps`,
    accessToken,
  });
  if (Array.isArray(current.data)) {
    for (const installed of current.data) {
      if (
        isRecord(installed) &&
        String(installed.id ?? "") === appId &&
        Array.isArray(installed.subscribed_fields) &&
        installed.subscribed_fields.length > 0
      ) {
        return;
      }
    }
  }
  let failure: unknown;
  for (const field of INSTAGRAM_PAGE_SUBSCRIPTION_FIELDS) {
    try {
      const result = await graph.request<{ success?: unknown }>({
        method: "POST",
        path: `${pageId}/subscribed_apps`,
        accessToken,
        query: { subscribed_fields: field },
      });
      if (result.success !== true) throw new MetaGraphError("invalid_response");
      return;
    } catch (error) {
      // Only "this token may not subscribe to that field" moves on to the
      // next one; anything else is the answer.
      if (!refused(error)) throw error;
      failure = error;
    }
  }
  throw failure;
}

export async function unsubscribeInstagramPage(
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

/**
 * How a message is allowed to be sent right now: as an ordinary reply
 * (`RESPONSE`, inside 24 hours), or tagged for a human agent's late answer.
 */
export type InstagramMessagingType =
  | { messagingType: "RESPONSE" }
  | { messagingType: "MESSAGE_TAG"; tag: "HUMAN_AGENT" };

export interface InstagramSendRequest {
  /**
   * The node messages are posted to: the linked Page's ID. (With an
   * Instagram Login token it would be the account's own ID.)
   */
  sendNodeId: string;
  /** The person's Instagram-scoped ID. */
  recipient: string;
  messaging: InstagramMessagingType;
}

export type InstagramAttachmentType = "image" | "video" | "audio";

/** Send one message object; returns the `mid` Instagram assigned. */
export async function sendInstagramMessage(
  graph: MetaGraphClient,
  accessToken: string,
  request: InstagramSendRequest,
  message:
    | { text: string }
    | { attachment: { type: InstagramAttachmentType; url: string } },
): Promise<string> {
  const result = await graph.request<{ message_id?: unknown }>({
    method: "POST",
    path: `${request.sendNodeId}/messages`,
    accessToken,
    json: {
      recipient: { id: request.recipient },
      // An ordinary reply is sent the way Instagram documents it, with no
      // messaging type at all; only the tag has to be named.
      ...(request.messaging.messagingType === "MESSAGE_TAG"
        ? { messaging_type: "MESSAGE_TAG", tag: request.messaging.tag }
        : {}),
      message:
        "text" in message
          ? { text: message.text }
          : {
              attachment: {
                type: message.attachment.type,
                payload: { url: message.attachment.url },
              },
            },
    },
    // Instagram fetches a media URL before it answers.
    timeoutMs: "text" in message ? undefined : 60_000,
  });
  const id = optionalString(result.message_id, 512);
  // Accepted without an ID: it was sent, but nothing can ever be matched to
  // it. The caller reports that as an unknown outcome.
  if (!id) throw new MetaGraphError("invalid_response");
  return id;
}

export type InstagramSenderAction =
  | { action: "typing_on" | "typing_off" | "mark_seen" }
  | { action: "react"; messageId: string; reaction: string }
  | { action: "unreact"; messageId: string };

/** Show typing or "seen", or react to a message. */
export async function sendInstagramSenderAction(
  graph: MetaGraphClient,
  accessToken: string,
  sendNodeId: string,
  recipient: string,
  action: InstagramSenderAction,
): Promise<void> {
  await graph.request({
    method: "POST",
    path: `${sendNodeId}/messages`,
    accessToken,
    json: {
      recipient: { id: recipient },
      sender_action: action.action,
      ...(action.action === "react"
        ? {
            payload: {
              message_id: action.messageId,
              reaction: action.reaction,
            },
          }
        : action.action === "unreact"
          ? { payload: { message_id: action.messageId } }
          : {}),
    },
  });
}

export interface InstagramUserProfile {
  name?: string;
  username?: string;
  /** A short-lived URL on Meta's CDN. */
  pictureUrl?: string;
}

/**
 * A person's profile, or null when Meta will not share it.
 *
 * Meta withholds profiles in ordinary situations (the person blocked the
 * account, or has not agreed to be messaged yet). That is an answer, not a
 * fault, so it is not thrown.
 */
export async function getInstagramUserProfile(
  graph: MetaGraphClient,
  accessToken: string,
  igsid: string,
  timeoutMs?: number,
): Promise<InstagramUserProfile | null> {
  if (!isMetaObjectId(igsid)) return null;
  let result: Record<string, unknown>;
  try {
    result = await graph.request<Record<string, unknown>>({
      path: igsid,
      accessToken,
      query: { fields: "name,username,profile_pic" },
      timeoutMs,
    });
  } catch (error) {
    if (refused(error)) return null;
    throw error;
  }
  const username = optionalString(result.username, 100);
  return {
    name: optionalString(result.name, 200)?.trim() || undefined,
    // An Instagram handle: letters, digits, dots and underscores.
    username:
      username && /^[A-Za-z0-9._]{1,30}$/.test(username) ? username : undefined,
    pictureUrl: optionalString(result.profile_pic, 4096),
  };
}

/** Download an inbound attachment from the CDN URL its webhook carried. */
export async function downloadInstagramAttachment(
  url: string,
  maxBytes: number,
  fetchImpl?: MetaFetch,
): Promise<MetaMediaDownload> {
  // Attachment URLs are signed and public: no token is sent with them.
  return downloadMetaMedia({ url, maxBytes, fetch: fetchImpl });
}

/** Download a profile picture, or null when the person has none to show. */
export async function downloadInstagramProfilePicture(
  profile: InstagramUserProfile | null,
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
