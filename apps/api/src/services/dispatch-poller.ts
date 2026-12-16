/**
 * Self-rescheduling poll loop with idle backoff and an in-process wake.
 *
 * Correctness always comes from polling: a wake only shortens the next sleep.
 * Work written by another replica or process is still found within the idle
 * ceiling (`OUTBOX_IDLE_POLL_MAX_MS`, default 5 s).
 *
 * Delays:
 * - a tick that found work polls again after `BUSY_DELAY_MS` (unchanged);
 * - consecutive idle ticks sleep 1 s, 2 s, 4 s, ... up to the ceiling;
 * - a tick may report when its next known work becomes due, and the loop
 *   never sleeps past that. The hint is floored at the historic 1 s interval,
 *   so a stuck or unclaimable due row can never make the loop poll faster
 *   than it did before;
 * - `wake()` polls after `WAKE_DELAY_MS` and resets the backoff. Enqueues
 *   usually run inside the caller's transaction, so the wake can fire before
 *   the row is committed (and the claim skips the locked row). Empty ticks
 *   after a wake therefore retry quickly (`WAKE_RETRY_DELAYS_MS`) before the
 *   normal 1 s → ceiling backoff resumes. A tick that reports a positive
 *   `nextDueMs` saw committed work that is just not due yet, so it ends the
 *   burst at once.
 */

export const BUSY_DELAY_MS = 25;
export const BASE_IDLE_DELAY_MS = 1_000;
export const DEFAULT_IDLE_MAX_MS = 5_000;
const HARD_MAX_IDLE_MS = 60_000;
const WAKE_DELAY_MS = 25;
const DUE_HINT_FLOOR_MS = BASE_IDLE_DELAY_MS;
export const WAKE_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;

/** `OUTBOX_IDLE_POLL_MAX_MS`: invalid values fall back to the default. */
export function getIdlePollMaxMs(
  value: string | undefined = process.env.OUTBOX_IDLE_POLL_MAX_MS,
): number {
  if (!value || !/^\d+$/.test(value)) return DEFAULT_IDLE_MAX_MS;
  const parsed = Number(value);
  // Never poll faster than the historic 1 s interval when idle.
  return Math.min(HARD_MAX_IDLE_MS, Math.max(BASE_IDLE_DELAY_MS, parsed));
}

/**
 * The tick saw a committed row that becomes due later. A wake's row might
 * still be uncommitted only when the tick saw nothing at all.
 */
function hasCommittedFutureWork(result: TickResult): boolean {
  const due = result.nextDueMs;
  return typeof due === "number" && Number.isFinite(due) && due > 0;
}

export type TickResult = {
  worked: boolean;
  /**
   * Milliseconds until the next known due work, if the tick learned it. A
   * positive value means the tick saw a committed row that is not due yet.
   */
  nextDueMs?: number | null;
  /**
   * Milliseconds until a periodic duty of the tick (such as lease recovery)
   * is next due. Caps the sleep like `nextDueMs`, but says nothing about
   * committed queue rows, so it never ends a post-wake retry burst.
   */
  nextCheckMs?: number | null;
};

export function nextIdleDelay(previousIdle: number, maxIdle: number): number {
  return previousIdle === 0
    ? BASE_IDLE_DELAY_MS
    : Math.min(maxIdle, previousIdle * 2);
}

export function computeDelay(
  result: TickResult,
  idle: number,
  maxIdle: number,
): { delay: number; idle: number } {
  if (result.worked) return { delay: BUSY_DELAY_MS, idle: 0 };
  const nextIdle = nextIdleDelay(idle, maxIdle);
  let delay = nextIdle;
  for (const hint of [result.nextDueMs, result.nextCheckMs]) {
    if (hint === null || hint === undefined || !Number.isFinite(hint)) continue;
    delay = Math.min(delay, Math.max(DUE_HINT_FLOOR_MS, hint));
  }
  return { delay, idle: nextIdle };
}

type Timers = {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  now: () => number;
};

export class DispatchPoller {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDueAt = 0;
  private idle = 0;
  private wakeRequested = false;
  private wakeRetry: number = WAKE_RETRY_DELAYS_MS.length;
  private started = false;
  private stopping = false;
  running = false;

  constructor(
    private readonly tick: () => Promise<TickResult>,
    private readonly onError: (error: unknown) => void,
    private readonly maxIdleMs: number = getIdlePollMaxMs(),
    private readonly timers: Timers = {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (timer) => clearTimeout(timer),
      now: () => performance.now(),
    },
  ) {}

  get scheduled(): boolean {
    return this.timer !== null;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  start(): void {
    if (this.timer || this.running) return;
    this.started = true;
    this.stopping = false;
    this.idle = 0;
    // A poller stopped mid-burst starts clean.
    this.wakeRetry = WAKE_RETRY_DELAYS_MS.length;
    this.wakeRequested = false;
    this.schedule(0);
  }

  /** Poll soon. A no-op before `start()` and after `stop()`. */
  wake(): void {
    if (!this.started || this.stopping) return;
    this.idle = 0;
    this.wakeRetry = 0;
    if (this.running) {
      this.wakeRequested = true;
      return;
    }
    if (this.timer && this.timerDueAt <= this.timers.now() + WAKE_DELAY_MS)
      return;
    this.schedule(WAKE_DELAY_MS);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    this.clear();
    while (this.running)
      await new Promise((resolve) => setTimeout(resolve, BUSY_DELAY_MS));
  }

  private clear(): void {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    this.clear();
    this.timerDueAt = this.timers.now() + ms;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      void this.run();
    }, ms);
  }

  private async run(): Promise<void> {
    if (this.running || this.stopping) return;
    this.running = true;
    this.wakeRequested = false;
    let result: TickResult = { worked: false };
    try {
      result = await this.tick();
    } catch (error) {
      this.onError(error);
    } finally {
      this.running = false;
      if (!this.stopping) {
        if (this.wakeRequested) {
          this.wakeRequested = false;
          this.idle = 0;
          this.wakeRetry = 0;
          this.schedule(WAKE_DELAY_MS);
        } else if (
          !result.worked &&
          this.wakeRetry < WAKE_RETRY_DELAYS_MS.length &&
          !hasCommittedFutureWork(result)
        ) {
          // Wait for the waking transaction to commit; idle stays at zero.
          this.schedule(WAKE_RETRY_DELAYS_MS[this.wakeRetry++]!);
        } else {
          // Work found, or the queue holds committed work that is simply not
          // due yet: the burst has nothing left to wait for.
          this.wakeRetry = WAKE_RETRY_DELAYS_MS.length;
          const next = computeDelay(result, this.idle, this.maxIdleMs);
          this.idle = next.idle;
          this.schedule(next.delay);
        }
      }
    }
  }
}
