/**
 * Make text from a webhook safe to store.
 *
 * Everything a customer can type reaches us as JSON, and JSON can carry what
 * PostgreSQL will not take in a `jsonb` or `text` value: a NUL character
 * (`\u0000`, SQLSTATE 22P05) and a UTF-16 surrogate without its partner
 * (22P02). Either one makes the insert fail the same way on every
 * redelivery, so the delivery can never be acknowledged. They are removed
 * here, once, for every channel.
 */
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const NUL = /\u0000/g;

/** Strip NUL and replace unpaired surrogates with U+FFFD. */
export function sanitizeMetaText(value: string): string {
  return value.replace(NUL, "").replace(LONE_SURROGATE, "\uFFFD");
}

/**
 * Cut to at most `maxLength` UTF-16 units without splitting a character.
 *
 * `String.prototype.slice` counts UTF-16 units, so a cut that lands inside
 * an emoji leaves half of it behind. The half is dropped instead.
 */
export function truncateMetaText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let end = Math.max(0, maxLength);
  const last = value.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

/** Sanitise, then cut. The form every string read from a webhook goes through. */
export function cleanMetaText(value: string, maxLength: number): string {
  return truncateMetaText(sanitizeMetaText(value), maxLength);
}

const MAX_SANITIZE_DEPTH = 32;

/**
 * Sanitise every string inside a JSON-shaped value, keys included, and drop
 * properties whose value is `undefined`.
 *
 * The last line of defence: a host runs normalized events through this
 * before storing them, so a string a channel module read without
 * `optionalString` still cannot poison the delivery. Lengths are left alone;
 * only what the database rejects is removed.
 *
 * Dropping `undefined` properties makes the value equal to what it becomes
 * once stored as JSON and read back. A host that fingerprints an event
 * before storing it and again when it retries it would otherwise see two
 * different events (`{ a: undefined }` against `{}`).
 */
export function sanitizeMetaValue<T>(value: T, depth = 0): T {
  if (typeof value === "string") return sanitizeMetaText(value) as T;
  if (value === null || typeof value !== "object") return value;
  // Deeper than any event this package builds; refuse rather than recurse.
  if (depth >= MAX_SANITIZE_DEPTH) return null as T;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMetaValue(item, depth + 1)) as T;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (nested === undefined) continue;
    clean[sanitizeMetaText(key)] = sanitizeMetaValue(nested, depth + 1);
  }
  return clean as T;
}
