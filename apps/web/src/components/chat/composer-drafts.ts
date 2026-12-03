/**
 * Unsent text, kept per conversation for as long as the page lives.
 *
 * The composer is not always on screen for the thread being read: it is
 * replaced while access is worked out, when the conversation is resolved or
 * taken over, and it is rebuilt when the operator looks at another chat and
 * comes back. Without this, each of those threw away whatever was typed.
 *
 * Memory only, on purpose: a draft written to browser storage would outlive
 * the session on a shared computer.
 */
const drafts = new Map<string, string>();

/** Enough for every conversation someone has open in a working day. */
const MAX_DRAFTS = 200;

export function readDraft(key: string): string {
  return drafts.get(key) ?? "";
}

export function writeDraft(key: string, text: string): void {
  // Re-inserted so the map's order is "least recently written first".
  drafts.delete(key);
  if (text === "") return;
  drafts.set(key, text);
  if (drafts.size > MAX_DRAFTS) {
    const oldest = drafts.keys().next().value;
    if (oldest !== undefined) drafts.delete(oldest);
  }
}

export function clearDraftsForTest(): void {
  drafts.clear();
}
