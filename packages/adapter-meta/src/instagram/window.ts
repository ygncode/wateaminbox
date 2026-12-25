import {
  META_MESSAGING_WINDOW_MS,
  metaMessagingWindow,
} from "../core/window.js";

/** How long the `HUMAN_AGENT` message tag extends the window to. */
export const INSTAGRAM_HUMAN_AGENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const INSTAGRAM_WINDOW_CLOSED_CODE = "instagram_window_closed";

export type InstagramSendMode =
  /** Inside 24 hours: an ordinary reply. */
  | "standard"
  /** Between 24 hours and 7 days, with the Human Agent permission. */
  | "human_agent"
  | "closed";

export interface InstagramSendWindow {
  mode: InstagramSendMode;
  open: boolean;
  /** When the current mode stops applying, if the window is open. */
  closesAt?: string;
}

/**
 * What may be sent to a person right now.
 *
 * Instagram accepts a message for 24 hours after the person last wrote. An
 * app that holds the Human Agent permission may answer for up to 7 days by
 * tagging the message `HUMAN_AGENT`; `humanAgent` says whether this account
 * opted into that. Fails closed like the shared window: an unknown
 * last-inbound time means nothing may be sent.
 */
export function instagramSendWindow(
  lastInboundAt: string | Date | null | undefined,
  now: string | Date,
  humanAgent: boolean,
): InstagramSendWindow {
  const standard = metaMessagingWindow(
    lastInboundAt,
    now,
    META_MESSAGING_WINDOW_MS,
  );
  if (standard.open) {
    return { mode: "standard", open: true, closesAt: standard.closesAt };
  }
  if (humanAgent) {
    const extended = metaMessagingWindow(
      lastInboundAt,
      now,
      INSTAGRAM_HUMAN_AGENT_WINDOW_MS,
    );
    if (extended.open) {
      return { mode: "human_agent", open: true, closesAt: extended.closesAt };
    }
  }
  return { mode: "closed", open: false };
}
