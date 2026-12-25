import {
  META_MESSAGING_WINDOW_MS,
  metaMessagingWindow,
} from "../core/window.js";

/** How long the `HUMAN_AGENT` message tag extends the window to. */
export const MESSENGER_HUMAN_AGENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const MESSENGER_WINDOW_CLOSED_CODE = "messenger_window_closed";

export type MessengerSendMode =
  /** Inside 24 hours: an ordinary `RESPONSE` message. */
  | "standard"
  /** Between 24 hours and 7 days, with the Human Agent permission. */
  | "human_agent"
  | "closed";

export interface MessengerSendWindow {
  mode: MessengerSendMode;
  open: boolean;
  /** When the current mode stops applying, if the window is open. */
  closesAt?: string;
}

/**
 * What may be sent to a person right now.
 *
 * Messenger accepts a free-form message for 24 hours after the person last
 * wrote. A Page whose app holds the Human Agent permission may answer for up
 * to 7 days by tagging the message `HUMAN_AGENT`; `humanAgent` says whether
 * this account opted into that. Fails closed like the shared window: an
 * unknown last-inbound time means nothing may be sent.
 */
export function messengerSendWindow(
  lastInboundAt: string | Date | null | undefined,
  now: string | Date,
  humanAgent: boolean,
): MessengerSendWindow {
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
      MESSENGER_HUMAN_AGENT_WINDOW_MS,
    );
    if (extended.open) {
      return { mode: "human_agent", open: true, closesAt: extended.closesAt };
    }
  }
  return { mode: "closed", open: false };
}
