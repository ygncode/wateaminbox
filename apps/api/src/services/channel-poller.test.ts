import { describe, expect, test } from "bun:test";
import {
  BUSY_DELAY_MS,
  ChannelPoller,
  type ChannelPollResult,
  channelPollIdleMaxMs,
  IDLE_BASE_MS,
  WAKE_RETRY_MS,
  WAKE_WINDOW_MS,
  wakeChannelPoller,
} from "./channel-poller.js";
import { dueWorkspaces, PROBE_FAILED } from "./channel-polling-companies.js";

/** A poller on a fake clock whose timers are recorded, not run. */
function harness(results: ChannelPollResult[] = [], idleMaxMs = 5_000) {
  let clock = 0;
  const timers: Array<{ ms: number; callback: () => void; cleared: boolean }> =
    [];
  let runs = 0;
  let release: (() => void) | null = null;
  let block = false;
  const poller = new ChannelPoller({
    name: `test-${crypto.randomUUID()}`,
    idleMaxMs,
    now: () => clock,
    setTimer: (callback, ms) => {
      const timer = { ms, callback, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
    onError: () => {},
    run: async () => {
      runs += 1;
      if (block) await new Promise<void>((resolve) => (release = resolve));
      return results.shift() ?? { processed: 0 };
    },
  });
  return {
    poller,
    timers,
    get runs() {
      return runs;
    },
    advance(ms: number) {
      clock += ms;
    },
    pending() {
      return timers.filter(({ cleared }) => !cleared);
    },
    blockNextRun() {
      block = true;
    },
    releaseRun() {
      block = false;
      release?.();
    },
  };
}

describe("channel poller scheduling", () => {
  test("idle passes back off 1s, 2s, 4s, then hold at the ceiling", async () => {
    const h = harness();
    h.poller.start();
    const delays: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      await h.poller.poll();
      delays.push(h.poller.lastDelayMs as number);
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
    await h.poller.stop();
  });

  test("finding work polls again quickly and resets the backoff", async () => {
    const h = harness([
      { processed: 0 },
      { processed: 0 },
      { processed: 1 },
      { processed: 0 },
    ]);
    h.poller.start();
    const delays: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      await h.poller.poll();
      delays.push(h.poller.lastDelayMs as number);
    }
    expect(delays).toEqual([IDLE_BASE_MS, 2_000, BUSY_DELAY_MS, IDLE_BASE_MS]);
    await h.poller.stop();
  });

  test("a future due time shortens the sleep, a past one does not spin", async () => {
    const h = harness([
      { processed: 0 },
      { processed: 0, nextDueInMs: 300 },
      { processed: 0, nextDueInMs: -50 },
      { processed: 0, nextDueInMs: 60_000 },
      { processed: 0, nextDueInMs: 3 },
    ]);
    h.poller.start();
    const delays: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      await h.poller.poll();
      delays.push(h.poller.lastDelayMs as number);
    }
    expect(delays).toEqual([1_000, 300, 4_000, 5_000, BUSY_DELAY_MS]);
    await h.poller.stop();
  });

  test("a wake polls at once, then keeps polling fast for the wake window", async () => {
    const h = harness();
    h.poller.start();
    await h.poller.poll();
    await h.poller.poll();
    expect(h.poller.lastDelayMs).toBe(2_000);
    const sleeping = h.pending().at(-1);
    h.poller.wake();
    // The long sleep is cancelled and replaced by an immediate poll.
    expect(sleeping?.cleared).toBe(true);
    expect(h.pending().at(-1)?.ms).toBe(0);
    await h.poller.poll();
    expect(h.poller.lastDelayMs).toBe(WAKE_RETRY_MS);
    h.advance(WAKE_WINDOW_MS);
    await h.poller.poll();
    // The window is over and the backoff restarted from its base.
    expect(h.poller.lastDelayMs).toBe(IDLE_BASE_MS);
    await h.poller.stop();
  });

  test("a wake during a pass runs another pass straight after it", async () => {
    const h = harness();
    h.poller.start();
    h.blockNextRun();
    const pass = h.poller.poll();
    expect(h.poller.isRunning).toBe(true);
    h.poller.wake();
    // No overlapping pass is started.
    expect(h.pending()).toHaveLength(1);
    h.releaseRun();
    await pass;
    expect(h.poller.lastDelayMs).toBe(0);
    await h.poller.stop();
  });

  test("a stopped poller ignores wakes and schedules nothing", async () => {
    const h = harness();
    h.poller.wake();
    expect(h.timers).toHaveLength(0);
    h.poller.start();
    await h.poller.stop();
    const before = h.timers.length;
    h.poller.wake();
    wakeChannelPoller(h.poller.name);
    expect(h.timers).toHaveLength(before);
    await h.poller.poll();
    expect(h.runs).toBe(0);
  });

  test("an error is reported and treated as an idle pass", async () => {
    const errors: unknown[] = [];
    const poller = new ChannelPoller({
      name: `test-${crypto.randomUUID()}`,
      idleMaxMs: 5_000,
      setTimer: () => null,
      clearTimer: () => {},
      onError: (error) => errors.push(error),
      run: async () => {
        throw new Error("boom");
      },
    });
    poller.start();
    await poller.poll();
    expect(errors).toHaveLength(1);
    expect(poller.lastDelayMs).toBe(IDLE_BASE_MS);
    await poller.stop();
  });

  test("CHANNEL_POLL_IDLE_MAX_MS defaults to 5s and is validated", () => {
    expect(channelPollIdleMaxMs(undefined)).toBe(5_000);
    expect(channelPollIdleMaxMs("")).toBe(5_000);
    expect(channelPollIdleMaxMs("1000")).toBe(1_000);
    expect(channelPollIdleMaxMs("30000")).toBe(30_000);
    for (const bad of ["999", "60001", "abc", "1.5", "-1"]) {
      expect(() => channelPollIdleMaxMs(bad)).toThrow();
    }
  });

  test("an idle ceiling of 1s reproduces the old fixed interval", async () => {
    const h = harness([], 1_000);
    h.poller.start();
    for (let i = 0; i < 3; i += 1) {
      await h.poller.poll();
      expect(h.poller.lastDelayMs).toBe(1_000);
    }
    await h.poller.stop();
  });
});

describe("due workspaces from a probe", () => {
  test("keeps order, skips empty queues, and reports the nearest future row", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const probe = new Map<string, number | null>([
      ["a", null],
      ["b", 0],
      ["c", 2_500],
      ["d", -10],
      ["e", 700],
      ["f", PROBE_FAILED],
    ]);
    expect(dueWorkspaces(ids, probe)).toEqual({
      due: ["b", "d", "f"],
      nextDueInMs: 700,
    });
  });

  test("a workspace missing from the probe is visited, never skipped", () => {
    expect(dueWorkspaces(["x"], new Map())).toEqual({
      due: ["x"],
      nextDueInMs: null,
    });
  });
});
