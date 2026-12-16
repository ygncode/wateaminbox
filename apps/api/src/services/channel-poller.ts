import type { DispatchPoller } from "./dispatch-poller.js";

/**
 * In-process wake-ups for the channel pollers.
 *
 * Each poller is a {@link DispatchPoller} owned by its service; this registry
 * only lets enqueue paths wake one without importing the service (the event
 * processor is itself imported by the event-retry poller, so a direct import
 * would be circular). A wake is an optimisation: rows written by another
 * replica or process are still found by polling, within the idle ceiling.
 */
const pollers = new Map<string, DispatchPoller>();

export const CHANNEL_POLLERS = {
  outbound: "channel-outbound",
  eventRetry: "channel-event-retry",
  attachmentFetch: "channel-attachment-fetch",
  deliveryRealtime: "channel-message-delivery:realtime",
  deliveryPush: "channel-message-delivery:push",
} as const;

export function registerChannelPoller(
  name: string,
  poller: DispatchPoller,
): DispatchPoller {
  pollers.set(name, poller);
  return poller;
}

/**
 * Save the registry; the returned function puts it back exactly. Tests that
 * register stand-in pollers restore the real ones with it, so later tests in
 * the same process do not route wakes to stopped stand-ins.
 */
export function snapshotChannelPollers(): () => void {
  const saved = new Map(pollers);
  return () => {
    pollers.clear();
    for (const [name, poller] of saved) pollers.set(name, poller);
  };
}

/** Wake a registered poller. Unknown, unstarted or stopped pollers ignore it. */
export function wakeChannelPoller(name: string): void {
  pollers.get(name)?.wake();
}

/** A queued outbound intent: send/action dispatch. */
export function wakeChannelOutbound(): void {
  wakeChannelPoller(CHANNEL_POLLERS.outbound);
}
/** An inbox event was left pending for retry. */
export function wakeChannelEventRetry(): void {
  wakeChannelPoller(CHANNEL_POLLERS.eventRetry);
}
/** An attachment may be waiting to be fetched from its provider. */
export function wakeChannelAttachmentFetch(): void {
  wakeChannelPoller(CHANNEL_POLLERS.attachmentFetch);
}
/** A row was queued on `public.channel_message_delivery_outbox`. */
export function wakeChannelMessageDelivery(kind?: "realtime" | "push"): void {
  if (kind !== "push") wakeChannelPoller(CHANNEL_POLLERS.deliveryRealtime);
  if (kind !== "realtime") wakeChannelPoller(CHANNEL_POLLERS.deliveryPush);
}
