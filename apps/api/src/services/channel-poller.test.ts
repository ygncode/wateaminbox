import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CHANNEL_POLLERS,
  registerChannelPoller,
  snapshotChannelPollers,
  wakeChannelAttachmentFetch,
  wakeChannelEventRetry,
  wakeChannelMessageDelivery,
  wakeChannelOutbound,
} from "./channel-poller.js";
import { dueWorkspaces, PROBE_FAILED } from "./channel-polling-companies.js";
import { DispatchPoller } from "./dispatch-poller.js";

/** A DispatchPoller on recorded (never fired) timers. */
function recorded() {
  const delays: number[] = [];
  let clock = 0;
  const poller = new DispatchPoller(
    async () => ({ worked: false }),
    () => {},
    5_000,
    {
      setTimeout: (_fn, ms) => {
        delays.push(ms);
        clock += 0;
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
      now: () => clock,
    },
  );
  return { poller, delays, advance: (ms: number) => (clock += ms) };
}

describe("channel poller wakes", () => {
  let restore: () => void = () => {};
  beforeEach(() => {
    restore = snapshotChannelPollers();
  });
  afterEach(() => restore());

  test("each wake reaches only its own poller", async () => {
    const all = Object.values(CHANNEL_POLLERS).map((name) => {
      const entry = recorded();
      registerChannelPoller(name, entry.poller);
      entry.poller.start();
      entry.advance(10_000);
      return { name, ...entry };
    });
    const woken = (fire: () => void) => {
      const before = all.map(({ delays }) => delays.length);
      fire();
      return all
        .filter(({ delays }, index) => delays.length > before[index]!)
        .map(({ name }) => name);
    };
    expect(woken(wakeChannelOutbound)).toEqual([CHANNEL_POLLERS.outbound]);
    expect(woken(wakeChannelEventRetry)).toEqual([CHANNEL_POLLERS.eventRetry]);
    expect(woken(wakeChannelAttachmentFetch)).toEqual([
      CHANNEL_POLLERS.attachmentFetch,
    ]);
    expect(woken(() => wakeChannelMessageDelivery("realtime"))).toEqual([
      CHANNEL_POLLERS.deliveryRealtime,
    ]);
    expect(woken(() => wakeChannelMessageDelivery("push"))).toEqual([
      CHANNEL_POLLERS.deliveryPush,
    ]);
    expect(woken(() => wakeChannelMessageDelivery())).toEqual([
      CHANNEL_POLLERS.deliveryRealtime,
      CHANNEL_POLLERS.deliveryPush,
    ]);
    for (const { poller } of all) await poller.stop();
  });

  test("a stopped poller ignores wakes", async () => {
    const entry = recorded();
    registerChannelPoller(CHANNEL_POLLERS.outbound, entry.poller);
    entry.poller.start();
    await entry.poller.stop();
    const before = entry.delays.length;
    wakeChannelOutbound();
    expect(entry.delays).toHaveLength(before);
  });

  test("a snapshot restores the registry exactly", () => {
    const original = recorded();
    const standIn = recorded();
    registerChannelPoller(CHANNEL_POLLERS.eventRetry, original.poller);
    original.poller.start();
    original.advance(10_000);
    const put = snapshotChannelPollers();
    registerChannelPoller(CHANNEL_POLLERS.eventRetry, standIn.poller);
    registerChannelPoller("extra", standIn.poller);
    put();
    const before = original.delays.length;
    wakeChannelEventRetry();
    expect(original.delays.length).toBe(before + 1);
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
