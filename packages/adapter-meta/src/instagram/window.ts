import {
  type MessengerSendWindow,
  messengerSendWindow,
} from "../messenger/window.js";

export const INSTAGRAM_WINDOW_CLOSED_CODE = "instagram_window_closed";

/**
 * What may be sent to a person right now.
 *
 * Instagram messaging runs on the Messenger Platform and has the same rule
 * as Messenger: a message is accepted for 24 hours after the person last
 * wrote, or for 7 days when tagged `HUMAN_AGENT` by an app that holds the
 * Human Agent permission. One implementation serves both channels.
 */
export type InstagramSendWindow = MessengerSendWindow;
export const instagramSendWindow = messengerSendWindow;
