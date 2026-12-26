/** Meta's standard messaging window: 24 hours from the person's last message. */
export const META_MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface MetaMessagingWindow {
  /** A free-form message may be sent right now. */
  open: boolean;
  /** When the window closes, if it is open. */
  closesAt?: string;
}

/**
 * Whether the person wrote recently enough for a free-form reply.
 *
 * Fails closed: an unknown or unparseable last-inbound time is a closed
 * window. Sending outside it is not merely refused by Meta - repeated
 * attempts count against the account's quality.
 */
export function metaMessagingWindow(
  lastInboundAt: string | Date | null | undefined,
  now: string | Date,
  windowMs: number = META_MESSAGING_WINDOW_MS,
): MetaMessagingWindow {
  if (!lastInboundAt) return { open: false };
  const last = new Date(lastInboundAt).getTime();
  const current = new Date(now).getTime();
  if (!Number.isFinite(last) || !Number.isFinite(current)) {
    return { open: false };
  }
  const closes = last + windowMs;
  return current < closes
    ? { open: true, closesAt: new Date(closes).toISOString() }
    : { open: false };
}
