import { describe, expect, test } from "bun:test";
import {
  BASE_IDLE_DELAY_MS,
  BUSY_DELAY_MS,
  computeDelay,
  DEFAULT_IDLE_MAX_MS,
  DispatchPoller,
  getIdlePollMaxMs,
  type TickResult,
  WAKE_RETRY_DELAYS_MS,
} from "./dispatch-poller.js";

/** Manual clock: timers fire only when the test advances time. */
function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = ++seq;
        pending.set(id, { at: now + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id: ReturnType<typeof setTimeout>) => {
        pending.delete(id as unknown as number);
      },
      now: () => now,
    },
    /** Delay of the single pending timer, relative to now. */
    nextDelay(): number | undefined {
      const [entry] = [...pending.values()];
      return entry ? entry.at - now : undefined;
    },
    /** Fire the next timer and let the async tick settle. */
    async fire(): Promise<number> {
      const [id, entry] = [...pending.entries()].sort(
        (a, b) => a[1].at - b[1].at,
      )[0]!;
      pending.delete(id);
      const delay = entry.at - now;
      now = entry.at;
      entry.fn();
      for (let i = 0; i < 5; i++) await Promise.resolve();
      return delay;
    },
  };
}

describe("idle poll ceiling", () => {
  test("defaults to 5 s and never polls faster than the historic 1 s", () => {
    expect(getIdlePollMaxMs(undefined)).toBe(DEFAULT_IDLE_MAX_MS);
    expect(DEFAULT_IDLE_MAX_MS).toBeLessThanOrEqual(5_000);
    expect(getIdlePollMaxMs("")).toBe(DEFAULT_IDLE_MAX_MS);
    expect(getIdlePollMaxMs("abc")).toBe(DEFAULT_IDLE_MAX_MS);
    expect(getIdlePollMaxMs("-5")).toBe(DEFAULT_IDLE_MAX_MS);
    expect(getIdlePollMaxMs("200")).toBe(BASE_IDLE_DELAY_MS);
    expect(getIdlePollMaxMs("1000")).toBe(1_000);
    expect(getIdlePollMaxMs("10000")).toBe(10_000);
    expect(getIdlePollMaxMs("999999999")).toBe(60_000);
  });
});

describe("computeDelay", () => {
  test("busy ticks poll again quickly and reset the backoff", () => {
    expect(computeDelay({ worked: true }, 4_000, 5_000)).toEqual({
      delay: BUSY_DELAY_MS,
      idle: 0,
    });
  });

  test("idle ticks back off 1 s, 2 s, 4 s, then hold at the ceiling", () => {
    const delays: number[] = [];
    let idle = 0;
    for (let i = 0; i < 6; i++) {
      const next = computeDelay({ worked: false }, idle, 5_000);
      delays.push(next.delay);
      idle = next.idle;
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
  });

  test("a due-time hint caps the sleep but never below 1 s", () => {
    expect(
      computeDelay({ worked: false, nextDueMs: 2_500 }, 4_000, 5_000),
    ).toEqual({ delay: 2_500, idle: 5_000 });
    expect(
      computeDelay({ worked: false, nextDueMs: -40 }, 4_000, 5_000),
    ).toEqual({ delay: 1_000, idle: 5_000 });
    expect(
      computeDelay({ worked: false, nextDueMs: 60_000 }, 0, 5_000),
    ).toEqual({ delay: 1_000, idle: 1_000 });
    expect(
      computeDelay({ worked: false, nextDueMs: null }, 2_000, 5_000),
    ).toEqual({ delay: 4_000, idle: 4_000 });
  });
});

describe("computeDelay with a periodic check", () => {
  test("the next periodic check caps the sleep, floored at 1 s", () => {
    // A 60 s ceiling never sleeps past a check due in 12 s (lease recovery).
    expect(
      computeDelay({ worked: false, nextCheckMs: 12_000 }, 60_000, 60_000),
    ).toEqual({ delay: 12_000, idle: 60_000 });
    expect(
      computeDelay({ worked: false, nextCheckMs: 0 }, 60_000, 60_000),
    ).toEqual({ delay: 1_000, idle: 60_000 });
    expect(
      computeDelay(
        { worked: false, nextDueMs: 20_000, nextCheckMs: 9_000 },
        60_000,
        60_000,
      ).delay,
    ).toBe(9_000);
  });
});

describe("DispatchPoller", () => {
  function setup(results: TickResult[] = []) {
    const clock = fakeTimers();
    let ticks = 0;
    const poller = new DispatchPoller(
      async () => {
        ticks++;
        return results.shift() ?? { worked: false };
      },
      () => {},
      5_000,
      clock.timers,
    );
    return { clock, poller, ticks: () => ticks };
  }

  test("starts immediately and backs off while idle", async () => {
    const { clock, poller, ticks } = setup();
    poller.start();
    const delays = [];
    for (let i = 0; i < 6; i++) delays.push(await clock.fire());
    expect(delays).toEqual([0, 1_000, 2_000, 4_000, 5_000, 5_000]);
    expect(ticks()).toBe(6);
  });

  test("work resets the backoff to the busy cadence", async () => {
    const { clock, poller } = setup([
      { worked: false },
      { worked: false },
      { worked: true },
    ]);
    poller.start();
    await clock.fire();
    await clock.fire();
    await clock.fire();
    expect(clock.nextDelay()).toBe(BUSY_DELAY_MS);
    await clock.fire();
    expect(clock.nextDelay()).toBe(1_000);
  });

  test("a wake while sleeping polls soon and retries briefly for the commit", async () => {
    const { clock, poller, ticks } = setup();
    poller.start();
    for (let i = 0; i < 5; i++) await clock.fire();
    expect(clock.nextDelay()).toBe(5_000);
    poller.wake();
    expect(clock.nextDelay()).toBe(25);
    const delays = [];
    for (let i = 0; i < 1 + WAKE_RETRY_DELAYS_MS.length + 1; i++)
      delays.push(await clock.fire());
    expect(delays).toEqual([25, ...WAKE_RETRY_DELAYS_MS, 1_000]);
    expect(clock.nextDelay()).toBe(2_000);
    expect(ticks()).toBe(5 + 1 + WAKE_RETRY_DELAYS_MS.length + 1);
  });

  test("a woken tick that sees committed future work ends the burst", async () => {
    const { clock, poller, ticks } = setup([
      { worked: false },
      { worked: false, nextDueMs: 3_000 },
    ]);
    poller.start();
    await clock.fire();
    poller.wake();
    expect(await clock.fire()).toBe(25);
    // No rapid retries: the normal idle schedule resumes at once.
    expect(clock.nextDelay()).toBe(1_000);
    await clock.fire();
    expect(clock.nextDelay()).toBe(2_000);
    expect(ticks()).toBe(3);
  });

  test("a woken tick that sees nothing, or only overdue work, keeps the burst", async () => {
    for (const seen of [
      { worked: false },
      { worked: false, nextDueMs: null },
      { worked: false, nextDueMs: 0 },
      { worked: false, nextDueMs: -50 },
    ] satisfies TickResult[]) {
      const { clock, poller } = setup([{ worked: false }, seen]);
      poller.start();
      await clock.fire();
      poller.wake();
      await clock.fire();
      expect(clock.nextDelay()).toBe(WAKE_RETRY_DELAYS_MS[0]);
      await poller.stop();
    }
  });

  test("a future-work answer mid-burst stops the remaining retries", async () => {
    const { clock, poller, ticks } = setup([
      { worked: false },
      { worked: false },
      { worked: false },
      { worked: false, nextDueMs: 10_000 },
    ]);
    poller.start();
    await clock.fire();
    poller.wake();
    const delays = [];
    for (let i = 0; i < 4; i++) delays.push(await clock.fire());
    expect(delays).toEqual([
      25,
      WAKE_RETRY_DELAYS_MS[0],
      WAKE_RETRY_DELAYS_MS[1],
      1_000,
    ]);
    expect(ticks()).toBe(5);
    expect(clock.nextDelay()).toBe(2_000);
  });

  test("a periodic-check hint alone does not end the burst", async () => {
    const { clock, poller } = setup([
      { worked: false },
      { worked: false, nextCheckMs: 20_000 },
    ]);
    poller.start();
    await clock.fire();
    poller.wake();
    await clock.fire();
    expect(clock.nextDelay()).toBe(WAKE_RETRY_DELAYS_MS[0]);
  });

  test("restarting a poller stopped mid-burst does not resume the burst", async () => {
    const { clock, poller } = setup();
    poller.start();
    await clock.fire();
    poller.wake();
    await clock.fire();
    expect(clock.nextDelay()).toBe(WAKE_RETRY_DELAYS_MS[0]);
    await poller.stop();
    poller.start();
    expect(await clock.fire()).toBe(0);
    expect(clock.nextDelay()).toBe(1_000);
  });

  test("a wake during a tick polls again right after it", async () => {
    const clock = fakeTimers();
    let release: () => void = () => {};
    let ticks = 0;
    const poller = new DispatchPoller(
      async () => {
        ticks++;
        if (ticks === 1)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return { worked: false };
      },
      () => {},
      5_000,
      clock.timers,
    );
    poller.start();
    await clock.fire();
    expect(poller.running).toBe(true);
    poller.wake();
    release();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(clock.nextDelay()).toBe(25);
  });

  test("wake is a no-op before start and after stop", async () => {
    const { clock, poller } = setup();
    poller.wake();
    expect(clock.nextDelay()).toBeUndefined();
    poller.start();
    await clock.fire();
    await poller.stop();
    expect(clock.nextDelay()).toBeUndefined();
    poller.wake();
    expect(clock.nextDelay()).toBeUndefined();
  });

  test("a failing tick is reported and polling continues", async () => {
    const clock = fakeTimers();
    const errors: unknown[] = [];
    const poller = new DispatchPoller(
      async () => {
        throw new Error("db down");
      },
      (error) => errors.push(error),
      5_000,
      clock.timers,
    );
    poller.start();
    await clock.fire();
    expect(errors).toHaveLength(1);
    expect(clock.nextDelay()).toBe(1_000);
  });
});
