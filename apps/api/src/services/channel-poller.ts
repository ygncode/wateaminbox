/**
 * Scheduling for the channel pollers: fast while there is work, backing off
 * while idle, and woken in process when this API enqueues something.
 *
 * A wake-up is only an optimisation. Rows are also written by other replicas
 * and by other processes, so every poller keeps polling on its own and
 * correctness never depends on a wake arriving. The longest a row that nobody
 * announced can wait is the idle ceiling (`CHANNEL_POLL_IDLE_MAX_MS`, 5 s by
 * default). A row whose due time the poller has already seen in its probe is
 * not subject to the ceiling: the poller sleeps only until that time.
 *
 * Wakes are often raised inside the transaction that writes the row, before it
 * commits, so a poll run immediately could miss it. A wake therefore opens a
 * short window in which the poller re-polls quickly instead of backing off.
 */

/** Delay after a pass that dispatched work, as before. */
export const BUSY_DELAY_MS = 25;
/** First idle delay, the interval every poller used before backoff. */
export const IDLE_BASE_MS = 1_000;
const DEFAULT_IDLE_MAX_MS = 5_000;
const MAX_IDLE_MAX_MS = 60_000;
/** After a wake, keep polling at this cadence for {@link WAKE_WINDOW_MS}. */
export const WAKE_RETRY_MS = 100;
export const WAKE_WINDOW_MS = 1_000;

/** Upper bound of the idle backoff, from `CHANNEL_POLL_IDLE_MAX_MS`. */
export function channelPollIdleMaxMs(
  value: string | undefined = process.env.CHANNEL_POLL_IDLE_MAX_MS,
): number {
  if (value === undefined || value.trim() === "") return DEFAULT_IDLE_MAX_MS;
  const parsed = Number(value);
  if (
    !/^\d+$/.test(value.trim()) ||
    !Number.isSafeInteger(parsed) ||
    parsed < IDLE_BASE_MS ||
    parsed > MAX_IDLE_MAX_MS
  ) {
    throw new Error(
      `CHANNEL_POLL_IDLE_MAX_MS must be an integer between ${IDLE_BASE_MS} and ${MAX_IDLE_MAX_MS}`,
    );
  }
  return parsed;
}

export interface ChannelPollResult {
  /** Units of work dispatched; any value above 0 means "poll again soon". */
  processed: number;
  /**
   * Milliseconds until the earliest pending row this pass saw becomes due, if
   * it is in the future. The poller will not sleep past it.
   */
  nextDueInMs?: number | null;
}

export interface ChannelPollerOptions {
  name: string;
  run: () => Promise<ChannelPollResult>;
  onError: (error: unknown) => void;
  idleMaxMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const pollers = new Map<string, ChannelPoller>();

export class ChannelPoller {
  readonly name: string;
  private readonly run: ChannelPollerOptions["run"];
  private readonly onError: ChannelPollerOptions["onError"];
  private readonly idleMaxMs: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<ChannelPollerOptions["setTimer"]>;
  private readonly clearTimer: NonNullable<ChannelPollerOptions["clearTimer"]>;
  private timer: unknown = null;
  private running = false;
  private stopping = true;
  private idleStreak = 0;
  private wakeUntil = 0;
  private wokenWhileRunning = false;
  /** Delay chosen after the last pass; exposed for tests and diagnostics. */
  lastDelayMs: number | null = null;

  constructor(options: ChannelPollerOptions) {
    this.name = options.name;
    this.run = options.run;
    this.onError = options.onError;
    this.idleMaxMs = options.idleMaxMs ?? channelPollIdleMaxMs();
    this.now = options.now ?? (() => performance.now());
    this.setTimer =
      options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    pollers.set(this.name, this);
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(initialDelayMs = 0): void {
    this.stopping = false;
    if (this.timer === null && !this.running) this.schedule(initialDelayMs);
  }

  /**
   * Poll now and keep polling quickly for a moment. A no-op while stopped:
   * shutdown must not be undone by a late enqueue.
   */
  wake(): void {
    if (this.stopping) return;
    this.wakeUntil = this.now() + WAKE_WINDOW_MS;
    this.idleStreak = 0;
    if (this.running) {
      this.wokenWhileRunning = true;
      return;
    }
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    while (this.running)
      await new Promise((resolve) => setTimeout(resolve, 25));
  }

  /** Run one pass and schedule the next. Public for tests. */
  async poll(): Promise<void> {
    if (this.running || this.stopping) return;
    this.timer = null;
    this.running = true;
    this.wokenWhileRunning = false;
    let result: ChannelPollResult = { processed: 0 };
    try {
      result = await this.run();
    } catch (error) {
      this.onError(error);
    } finally {
      this.running = false;
      if (!this.stopping) {
        const delay = this.nextDelay(result);
        this.lastDelayMs = delay;
        this.schedule(delay);
      }
    }
  }

  /** The delay after a pass. */
  nextDelay(result: ChannelPollResult): number {
    if (result.processed > 0) {
      this.idleStreak = 0;
      return BUSY_DELAY_MS;
    }
    if (this.wokenWhileRunning) {
      this.wokenWhileRunning = false;
      return 0;
    }
    if (this.now() < this.wakeUntil) return WAKE_RETRY_MS;
    const backoff = Math.min(
      this.idleMaxMs,
      IDLE_BASE_MS * 2 ** Math.min(this.idleStreak, 16),
    );
    this.idleStreak += 1;
    const due = result.nextDueInMs;
    // Only a due time in the future shortens the sleep. A row that is already
    // due but could not be claimed (its account is offline, its lease is held)
    // must not turn the poller into a busy loop.
    if (due != null && Number.isFinite(due) && due > 0 && due < backoff) {
      return Math.max(BUSY_DELAY_MS, Math.ceil(due));
    }
    return backoff;
  }

  private schedule(ms: number): void {
    this.timer = this.setTimer(() => {
      void this.poll();
    }, ms);
  }
}

/** Wake a registered poller by name. Unknown or stopped pollers are ignored. */
export function wakeChannelPoller(name: string): void {
  pollers.get(name)?.wake();
}

export const CHANNEL_POLLERS = {
  outbound: "channel-outbound",
  eventRetry: "channel-event-retry",
  attachmentFetch: "channel-attachment-fetch",
  deliveryRealtime: "channel-message-delivery:realtime",
  deliveryPush: "channel-message-delivery:push",
} as const;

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
