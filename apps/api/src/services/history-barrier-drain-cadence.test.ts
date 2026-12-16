import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { QueryExecutor } from "kysely";

process.env.NODE_ENV ??= "development";
process.env.JWT_SECRET ??= "test-only-jwt-signing-secret-with-enough-entropy-1";
process.env.CENTRIFUGO_TOKEN_HMAC_SECRET ??=
  "test-only-centrifugo-signing-secret-with-entropy-2";

/**
 * The history barrier drain used to run one global query every second even
 * when no completion marker was ready. It now backs off to an idle cadence
 * after a pass that finds nothing ready, stays at 1 s while passes find ready
 * markers, and is woken in-process when this replica defers a marker or
 * removes a history row (the only two events that can make a marker ready). The executor stub below answers each drain query with whatever
 * `nextRows` holds, so the cadence is observable without a database.
 */
type Row = { payload: Buffer };
const markerRow = (): Row => ({
  payload: Buffer.from(
    JSON.stringify({
      contractVersion: 1,
      eventId: crypto.randomUUID(),
      companyId: crypto.randomUUID(),
      connectionId: crypto.randomUUID(),
      type: "sync_status",
      payload: { status: "completed" },
      timestamp: new Date().toISOString(),
    }),
  ),
});
const state = {
  ticks: 0,
  nextRows: [] as Row[],
  fail: false,
  barrierRow: { exists: true, waiting: true },
  deleted: 1n,
};

function makeExecutor(): QueryExecutor {
  const executor = {
    adapter: {},
    plugins: [] as readonly unknown[],
    transformQuery: (node: unknown) => node,
    compileQuery: (node: unknown) => ({
      sql: JSON.stringify(node),
      parameters: [] as readonly unknown[],
      query: { kind: "RawNode" },
    }),
    withPlugins: () => executor,
    withPlugin: () => executor,
    withPluginAtFront: () => executor,
    withoutPlugins: () => executor,
    withConnectionProvider: () => executor,
    executeQuery: async (compiled: { sql: string }) => {
      if (compiled.sql.includes("AS waiting")) {
        return { rows: [state.barrierRow] };
      }
      if (compiled.sql.includes("DELETE FROM")) {
        return { rows: [], numAffectedRows: state.deleted };
      }
      state.ticks++;
      if (state.fail) throw new Error("database unavailable");
      return { rows: state.nextRows };
    },
  } as unknown as QueryExecutor;
  return executor;
}

const [{ db }, barrier] = await Promise.all([
  import("@wateaminbox/database"),
  import("./history-apply-barrier.service.js"),
]);
const {
  acknowledgeAppliedHistory,
  canApplyHistoryBarrier,
  drainHistoryBarriers,
  getHistoryBarrierDrainIdleIntervalMs,
  startHistoryBarrierDrain,
  stopHistoryBarrierDrain,
  wakeHistoryBarrierDrain,
} = barrier;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const noApply = async (): Promise<void> => {};

describe("history barrier drain cadence", () => {
  let spy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    state.ticks = 0;
    state.nextRows = [];
    state.fail = false;
    state.barrierRow = { exists: true, waiting: true };
    state.deleted = 1n;
    process.env.HISTORY_BARRIER_DRAIN_IDLE_INTERVAL_MS = "30000";
    spy = spyOn(db, "getExecutor").mockImplementation(() => makeExecutor());
  });

  afterEach(async () => {
    await stopHistoryBarrierDrain();
    spy.mockRestore();
    delete process.env.HISTORY_BARRIER_DRAIN_IDLE_INTERVAL_MS;
  });

  test("idle interval defaults to 10 s and never drops below 1 s", () => {
    delete process.env.HISTORY_BARRIER_DRAIN_IDLE_INTERVAL_MS;
    expect(getHistoryBarrierDrainIdleIntervalMs()).toBe(10_000);
    process.env.HISTORY_BARRIER_DRAIN_IDLE_INTERVAL_MS = "250";
    expect(getHistoryBarrierDrainIdleIntervalMs()).toBe(10_000);
    process.env.HISTORY_BARRIER_DRAIN_IDLE_INTERVAL_MS = "nope";
    expect(getHistoryBarrierDrainIdleIntervalMs()).toBe(10_000);
    process.env.HISTORY_BARRIER_DRAIN_IDLE_INTERVAL_MS = "1000";
    expect(getHistoryBarrierDrainIdleIntervalMs()).toBe(1_000);
  });

  test("idle interval accepts plain digits within 1 s..10 min only", () => {
    expect(getHistoryBarrierDrainIdleIntervalMs("")).toBe(10_000);
    expect(getHistoryBarrierDrainIdleIntervalMs("10000ms")).toBe(10_000);
    expect(getHistoryBarrierDrainIdleIntervalMs("1e4")).toBe(10_000);
    expect(getHistoryBarrierDrainIdleIntervalMs(" 5000")).toBe(10_000);
    expect(getHistoryBarrierDrainIdleIntervalMs("-5000")).toBe(10_000);
    expect(getHistoryBarrierDrainIdleIntervalMs("999")).toBe(10_000);
    expect(getHistoryBarrierDrainIdleIntervalMs("600000")).toBe(600_000);
    expect(getHistoryBarrierDrainIdleIntervalMs("600001")).toBe(10_000);
    // Past setTimeout's 32-bit limit a timer would fire after 1 ms.
    expect(getHistoryBarrierDrainIdleIntervalMs("2147483648")).toBe(10_000);
    expect(getHistoryBarrierDrainIdleIntervalMs("30000")).toBe(30_000);
  });

  test("drain reports whether it found a ready marker", async () => {
    const applied: unknown[] = [];
    state.nextRows = [];
    expect(await drainHistoryBarriers(async (e) => void applied.push(e))).toBe(
      false,
    );
    state.nextRows = [markerRow()];
    expect(await drainHistoryBarriers(async (e) => void applied.push(e))).toBe(
      true,
    );
    expect(applied).toHaveLength(1);
  });

  test("an empty outbox backs off to the idle cadence after the first pass", async () => {
    startHistoryBarrierDrain(noApply);
    await sleep(3_200);
    // First pass at 1 s, then the next is 30 s away.
    expect(state.ticks).toBe(1);
  }, 10_000);

  test("a ready marker keeps the 1 s cadence", async () => {
    state.nextRows = [markerRow()];
    startHistoryBarrierDrain(noApply);
    await sleep(3_400);
    expect(state.ticks).toBeGreaterThanOrEqual(3);
  }, 10_000);

  test("a failing drain keeps the 1 s cadence", async () => {
    state.fail = true;
    startHistoryBarrierDrain(noApply);
    await sleep(3_400);
    expect(state.ticks).toBeGreaterThanOrEqual(3);
  }, 10_000);

  test("deferring a marker wakes an idle drain within 1 s", async () => {
    startHistoryBarrierDrain(noApply);
    await sleep(1_300);
    expect(state.ticks).toBe(1);
    const deferred = await canApplyHistoryBarrier({
      contractVersion: 1,
      eventId: crypto.randomUUID(),
      companyId: crypto.randomUUID(),
      connectionId: crypto.randomUUID(),
      type: "sync_status",
      payload: { status: "completed" },
      timestamp: new Date().toISOString(),
    });
    expect(deferred).toBe(false);
    await sleep(1_200);
    expect(state.ticks).toBe(2);
    // The wake keeps this replica active for an idle interval even though the
    // stubbed drain still finds nothing ready.
    await sleep(1_100);
    expect(state.ticks).toBe(3);
  }, 10_000);

  test("removing a history row wakes an idle drain; a no-op delete does not", async () => {
    const history = () => ({
      contractVersion: 1 as const,
      eventId: crypto.randomUUID(),
      companyId: crypto.randomUUID(),
      connectionId: crypto.randomUUID(),
      type: "message" as const,
      payload: { isHistorySync: true },
      timestamp: new Date().toISOString(),
    });
    startHistoryBarrierDrain(noApply);
    await sleep(1_300);
    expect(state.ticks).toBe(1);
    state.deleted = 0n;
    await acknowledgeAppliedHistory(history());
    await sleep(1_200);
    expect(state.ticks).toBe(1);
    state.deleted = 1n;
    await acknowledgeAppliedHistory(history());
    await sleep(1_200);
    expect(state.ticks).toBe(2);
  }, 10_000);

  test("an explicit wake while stopped is a no-op", async () => {
    wakeHistoryBarrierDrain();
    await sleep(1_200);
    expect(state.ticks).toBe(0);
  }, 5_000);
});
