import {
  isMetaObjectId,
  type MetaFetch,
  type MetaGraphClient,
  MetaGraphError,
  MetaMediaError,
} from "../core/graph.js";
import { downloadMetaMedia, type MetaMediaDownload } from "../core/media.js";
import { isRecord, optionalString } from "../core/webhook.js";

export interface WhatsAppPhoneNumber {
  id: string;
  /** As WhatsApp formats it, e.g. `+1 555-010-0000`. */
  displayPhoneNumber: string;
  /** Digits only, international format. */
  phoneNumber: string;
  verifiedName?: string;
  qualityRating?: string;
}

function toPhoneNumber(value: unknown): WhatsAppPhoneNumber | null {
  if (!isRecord(value)) return null;
  const id = optionalString(value.id, 64);
  const display = optionalString(value.display_phone_number, 64);
  if (!id || !display) return null;
  const digits = display.replace(/\D/g, "");
  if (digits.length < 5 || digits.length > 20) return null;
  return {
    id,
    displayPhoneNumber: display,
    phoneNumber: digits,
    verifiedName: optionalString(value.verified_name, 200),
    qualityRating: optionalString(value.quality_rating, 32),
  };
}

/**
 * The phone number a business account owns, or null when the account does
 * not own it.
 *
 * Read through the business account on purpose. A token that can read a
 * phone number directly says nothing about which account it belongs to, and
 * the account is what webhooks are subscribed on: accepting a mismatched
 * pair would connect a number whose messages never arrive.
 */
export async function getWhatsAppPhoneNumber(
  graph: MetaGraphClient,
  accessToken: string,
  wabaId: string,
  phoneNumberId: string,
): Promise<WhatsAppPhoneNumber | null> {
  if (!isMetaObjectId(wabaId) || !isMetaObjectId(phoneNumberId)) return null;
  let after: string | undefined;
  // A business account holds a handful of numbers; the bound only guards
  // against a pagination loop.
  for (let page = 0; page < 10; page += 1) {
    const result = await graph.request<{
      data?: unknown;
      paging?: { cursors?: { after?: string }; next?: string };
    }>({
      path: `${wabaId}/phone_numbers`,
      accessToken,
      query: {
        fields: "id,display_phone_number,verified_name,quality_rating",
        limit: 100,
        after,
      },
    });
    if (!Array.isArray(result.data)) {
      throw new MetaGraphError("invalid_response");
    }
    for (const entry of result.data) {
      const phone = toPhoneNumber(entry);
      if (phone?.id === phoneNumberId) return phone;
    }
    after = result.paging?.next ? result.paging.cursors?.after : undefined;
    if (!after) break;
  }
  return null;
}

/** Subscribe this deployment's Meta app to a business account's webhooks. */
export async function subscribeWhatsAppBusinessAccount(
  graph: MetaGraphClient,
  accessToken: string,
  wabaId: string,
): Promise<void> {
  await graph.request({
    method: "POST",
    path: `${wabaId}/subscribed_apps`,
    accessToken,
  });
}

export async function unsubscribeWhatsAppBusinessAccount(
  graph: MetaGraphClient,
  accessToken: string,
  wabaId: string,
): Promise<void> {
  await graph.request({
    method: "DELETE",
    path: `${wabaId}/subscribed_apps`,
    accessToken,
  });
}

export interface WhatsAppSendReceipt {
  /** The `wamid` WhatsApp assigned. */
  messageId: string;
  /**
   * The recipient as WhatsApp knows them, when the answer says. `waId` can
   * differ from the number that was dialled (Brazil's ninth digit, Mexico's
   * and Argentina's mobile prefixes); a reply arrives under `waId`.
   */
  waId?: string;
  /** The recipient's BSUID, returned when the message was sent to one. */
  userId?: string;
}

/** Send one message object. */
export async function sendWhatsAppMessage(
  graph: MetaGraphClient,
  accessToken: string,
  phoneNumberId: string,
  message: Record<string, unknown>,
): Promise<WhatsAppSendReceipt> {
  const result = await graph.request<{
    messages?: unknown;
    contacts?: unknown;
  }>({
    method: "POST",
    path: `${phoneNumberId}/messages`,
    accessToken,
    json: { messaging_product: "whatsapp", ...message },
  });
  const first = Array.isArray(result.messages) ? result.messages[0] : null;
  const id = isRecord(first) ? optionalString(first.id, 512) : undefined;
  // Accepted without an ID: it was sent, but nothing can ever be matched
  // to it. The caller reports that as an unknown outcome.
  if (!id) throw new MetaGraphError("invalid_response");
  const contact = Array.isArray(result.contacts) ? result.contacts[0] : null;
  const waId = isRecord(contact)
    ? optionalString(contact.wa_id, 32)
    : undefined;
  const userId = isRecord(contact)
    ? optionalString(contact.user_id, 160)
    : undefined;
  return {
    messageId: id,
    ...(waId && /^\d{5,20}$/.test(waId) ? { waId } : {}),
    ...(userId ? { userId } : {}),
  };
}

/** Tell the customer their message was read (blue ticks). */
export async function markWhatsAppMessageRead(
  graph: MetaGraphClient,
  accessToken: string,
  phoneNumberId: string,
  messageId: string,
): Promise<void> {
  await graph.request({
    method: "POST",
    path: `${phoneNumberId}/messages`,
    accessToken,
    json: {
      messaging_product: "whatsapp",
      status: "read",
      message_id: messageId,
    },
  });
}

/**
 * How long one media upload may take. The dispatcher sends one message at a
 * time per workspace and holds a lease on it meanwhile, so an upload must
 * not be allowed minutes: a file Meta cannot take in this long is retried
 * (nothing was sent yet), not waited on.
 */
export const WHATSAPP_UPLOAD_TIMEOUT_MS = 45_000;

/** Upload media for sending; returns the media ID to reference. */
export async function uploadWhatsAppMedia(
  graph: MetaGraphClient,
  accessToken: string,
  phoneNumberId: string,
  file: { data: Uint8Array; contentType: string; fileName?: string },
): Promise<string> {
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("type", file.contentType);
  form.set(
    "file",
    new Blob([file.data as BlobPart], { type: file.contentType }),
    file.fileName ?? "file",
  );
  const result = await graph.request<{ id?: unknown }>({
    method: "POST",
    path: `${phoneNumberId}/media`,
    accessToken,
    form,
    timeoutMs: WHATSAPP_UPLOAD_TIMEOUT_MS,
  });
  const id = optionalString(result.id, 512);
  if (!id) throw new MetaGraphError("invalid_response");
  return id;
}

/**
 * Download inbound media.
 *
 * Two steps, both authenticated: the media ID resolves to a short-lived URL
 * on Meta's CDN, and that URL only answers with the same access token.
 * Passing `phone_number_id` makes Graph refuse an ID that belongs to another
 * number.
 */
export async function downloadWhatsAppMedia(
  graph: MetaGraphClient,
  accessToken: string,
  phoneNumberId: string,
  mediaId: string,
  maxBytes: number,
  fetchImpl?: MetaFetch,
): Promise<MetaMediaDownload> {
  if (!/^[A-Za-z0-9_.-]{1,512}$/.test(mediaId)) {
    throw new MetaMediaError("invalid");
  }
  let media: { url?: unknown; mime_type?: unknown; file_size?: unknown };
  try {
    media = await graph.request({
      path: mediaId,
      accessToken,
      query: { phone_number_id: phoneNumberId },
    });
  } catch (error) {
    // Media IDs expire (30 days) and can be deleted; neither comes back.
    if (
      error instanceof MetaGraphError &&
      error.kind === "http" &&
      !error.rateLimited &&
      !error.serverFault &&
      !error.tokenInvalid
    ) {
      throw new MetaMediaError("invalid");
    }
    throw new MetaMediaError("unavailable");
  }
  const url = optionalString(media.url, 4096);
  if (!url) throw new MetaMediaError("invalid");
  const declared = Number(media.file_size);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new MetaMediaError("too_large");
  }
  const downloaded = await downloadMetaMedia({
    url,
    accessToken,
    maxBytes,
    fetch: fetchImpl,
  });
  return {
    data: downloaded.data,
    contentType: optionalString(media.mime_type, 255) ?? downloaded.contentType,
  };
}
