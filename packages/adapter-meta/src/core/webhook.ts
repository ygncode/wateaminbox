/**
 * The `object` values Meta puts on a webhook delivery, one per product this
 * package serves. Meta sends every product's deliveries to the same callback
 * URL, so this field is what tells them apart.
 */
export const META_WEBHOOK_OBJECTS = [
  "whatsapp_business_account",
  "page",
  "instagram",
] as const;
export type MetaWebhookObject = (typeof META_WEBHOOK_OBJECTS)[number];

/** Meta documents deliveries of up to 3 MB. */
export const MAX_META_WEBHOOK_BYTES = 3 * 1024 * 1024;
/** Meta batches at most 1000 updates into one delivery. */
const MAX_META_WEBHOOK_ENTRIES = 1000;

/**
 * An authenticated delivery this package cannot read.
 *
 * Not a verification failure: the signature was good. A host should
 * acknowledge it and move on, because Meta retries anything else and
 * eventually disables the subscription.
 */
export class MetaWebhookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaWebhookPayloadError";
  }
}

export interface MetaWebhookEntry {
  /** The asset the entry is about: a WABA, a Page or an Instagram account. */
  id: string;
  /** The entry exactly as delivered, for the channel module to read. */
  raw: Readonly<Record<string, unknown>>;
}

export interface MetaWebhookEnvelope {
  object: string;
  entries: MetaWebhookEntry[];
}

/**
 * One account's share of a webhook entry.
 *
 * `externalAccountId` is the ID the host looks the owning account up by
 * (a WhatsApp phone number ID, a Page ID, an Instagram account ID). It comes
 * from a signed payload, and it selects a tenant only through the host's own
 * verified binding - never directly.
 */
export interface MetaRoutedDelivery {
  externalAccountId: string;
  payload: unknown;
}

/** Parse the outer envelope shared by every Meta product. */
export function parseMetaWebhook(rawBody: Uint8Array): MetaWebhookEnvelope {
  if (rawBody.byteLength === 0 || rawBody.byteLength > MAX_META_WEBHOOK_BYTES) {
    throw new MetaWebhookPayloadError("Invalid Meta webhook body size");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(rawBody),
    ) as unknown;
  } catch {
    throw new MetaWebhookPayloadError("Invalid Meta webhook JSON");
  }
  if (!isRecord(parsed) || typeof parsed.object !== "string") {
    throw new MetaWebhookPayloadError("Invalid Meta webhook envelope");
  }
  const rawEntries = parsed.entry;
  if (
    !Array.isArray(rawEntries) ||
    rawEntries.length > MAX_META_WEBHOOK_ENTRIES
  ) {
    throw new MetaWebhookPayloadError("Invalid Meta webhook entries");
  }
  const entries: MetaWebhookEntry[] = [];
  for (const entry of rawEntries) {
    // One unreadable entry must not cost the others their delivery.
    if (!isRecord(entry)) continue;
    const id = metaId(entry.id);
    if (!id) continue;
    entries.push({ id, raw: entry });
  }
  return { object: parsed.object, entries };
}

/** Graph IDs arrive as strings, and occasionally as numbers. */
export function metaId(value: unknown): string | undefined {
  if (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)) {
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function optionalString(
  value: unknown,
  maxLength = 4096,
): string | undefined {
  return typeof value === "string" && value.length > 0
    ? value.slice(0, maxLength)
    : undefined;
}

/** Meta timestamps are Unix seconds (WhatsApp, as a string) or milliseconds. */
export function metaTimestampToIso(value: unknown): string | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  if (
    typeof numeric !== "number" ||
    !Number.isFinite(numeric) ||
    numeric <= 0
  ) {
    return undefined;
  }
  // Anything this large is already milliseconds (seconds reach it in 2286).
  const millis = numeric >= 10_000_000_000 ? numeric : numeric * 1_000;
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}
