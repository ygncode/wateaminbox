import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import { createLogger } from "../lib/logger.js";
import { parseWhatsAppEvent } from "../lib/nats/client.js";
import type { WhatsAppEvent } from "../lib/nats/types/base.js";

const logger = createLogger("HistoryApplyBarrier");
let timer: ReturnType<typeof setTimeout> | undefined;
let pending: Promise<void> | undefined;
let stopped = true;
let scheduleDrain: ((delayMs: number) => void) | undefined;
let timerDelayMs = 0;
let activeUntil = 0;

/** Cadence while any published marker is durable (today's behaviour). */
export const HISTORY_BARRIER_DRAIN_ACTIVE_INTERVAL_MS = 1_000;
const DEFAULT_IDLE_INTERVAL_MS = 10_000;
/**
 * Upper bound for the idle cadence (10 min). It is the backstop for markers
 * deferred by other replicas, and keeps the value far below setTimeout's
 * 32-bit limit, past which a timer fires after 1 ms and the drain would spin.
 */
const MAX_IDLE_INTERVAL_MS = 600_000;

/**
 * Cadence while the last pass found no ready marker.
 *
 * A marker only becomes ready when it is published and every earlier history
 * row of its connection is gone. Both transitions are seen in-process by the
 * replica that causes or observes them: a replica that defers a marker wakes
 * its drain, and a replica whose `acknowledgeAppliedHistory` removes a history
 * row wakes its drain. A woken drain stays on the 1 s cadence for one idle
 * interval (covering a marker whose `published_at` the worker has not stamped
 * yet), and any pass that finds a ready marker keeps it there. The idle poll
 * remains the correctness backstop - for other replicas and for a process that
 * exited mid-sync - and bounds the extra latency of those rare cases. Setting
 * it to 1000 restores the previous fixed 1 s cadence. Values that are not
 * plain digits, or fall outside 1000..600000, use the 10 s default.
 */
export function getHistoryBarrierDrainIdleIntervalMs(
  value: string | undefined = process.env
    .HISTORY_BARRIER_DRAIN_IDLE_INTERVAL_MS,
): number {
  // Digits only: "10000ms" or "1e4" is a mistake, not a value to guess at.
  if (!value || !/^\d+$/.test(value)) return DEFAULT_IDLE_INTERVAL_MS;
  const parsed = Number(value);
  return parsed >= HISTORY_BARRIER_DRAIN_ACTIVE_INTERVAL_MS &&
    parsed <= MAX_IDLE_INTERVAL_MS
    ? parsed
    : DEFAULT_IDLE_INTERVAL_MS;
}

export function isHistoryBarrier(event: WhatsAppEvent): boolean {
  return (
    event.type === "history_sync_page" ||
    (event.type === "sync_status" &&
      (event.payload as { status?: string }).status === "completed")
  );
}

export async function canApplyHistoryBarrier(
  event: WhatsAppEvent,
): Promise<boolean> {
  if (!event.eventId || !isHistoryBarrier(event)) return true;
  // The drain can snapshot a marker payload and then race with the critical
  // loop, which applies + deletes that same row via `acknowledgeAppliedHistory`.
  // Once the row is gone the JOIN finds no `marker`, so `waiting` alone would be
  // `false` and a second consumer would re-apply an *already applied* marker,
  // broadcasting a duplicate `history:loaded`. Requiring the marker row to still
  // `exists` turns "deleted by another consumer" into "already applied": the
  // critical loop (row present while applying) and the drain share this one
  // gate, so the loser of the delete race returns false and skips the duplicate.
  const result = await sql<{ exists: boolean; waiting: boolean }>`
    SELECT
      EXISTS (
        SELECT 1 FROM whatsapp_sessions.worker_event_outbox
        WHERE connection_id = ${event.connectionId}::uuid
          AND event_id = ${event.eventId}::uuid
      ) AS exists,
      EXISTS (
        SELECT 1 FROM whatsapp_sessions.worker_event_outbox AS marker
        JOIN whatsapp_sessions.worker_event_outbox AS earlier
          ON earlier.connection_id = marker.connection_id AND earlier.event_order < marker.event_order
        WHERE marker.connection_id = ${event.connectionId}::uuid AND marker.event_id = ${event.eventId}::uuid
          AND split_part(earlier.subject, '.', 5) IN ('history_message', 'history_contact')
      ) AS waiting
  `.execute(db);
  const { exists, waiting } = result.rows[0];
  // A deferred marker is now durable and waits for the drain: make sure this
  // replica's drain is on its active cadence rather than its idle one.
  if (exists && waiting) wakeHistoryBarrierDrain();
  return exists && !waiting;
}

export async function acknowledgeAppliedHistory(
  event: WhatsAppEvent,
): Promise<void> {
  if (!event.eventId) return;
  if (
    event.type !== "sync_status" &&
    event.type !== "history_sync_page" &&
    event.type !== "contact" &&
    !(
      event.type === "message" &&
      (event.payload as { isHistorySync?: boolean }).isHistorySync
    )
  )
    return;
  const deleted = await sql`DELETE FROM whatsapp_sessions.worker_event_outbox
    WHERE connection_id = ${event.connectionId}::uuid AND event_id = ${event.eventId}::uuid
      AND split_part(subject, '.', 3) = ${event.companyId}`.execute(db);
  // Removing a history row is the only thing that can turn a blocked marker
  // into a ready one, so the replica that removed it drains promptly.
  if ((deleted.numAffectedRows ?? 0n) > 0n) wakeHistoryBarrierDrain();
}

// Broker delivery of a completion marker can precede database application on
// another consumer/replica. Leave that marker durable and acknowledge transport;
// polling avoids blocking the live event loop or exhausting NATS redeliveries.
//
// Returns whether the pass found a ready marker, so the loop knows whether to
// stay on its active cadence. The query itself is unchanged.
export async function drainHistoryBarriers(
  apply: (event: WhatsAppEvent) => Promise<void>,
): Promise<boolean> {
  const result = await sql<{ payload: Buffer }>`SELECT marker.payload
    FROM whatsapp_sessions.worker_event_outbox AS marker
    WHERE marker.published_at IS NOT NULL
      AND split_part(marker.subject, '.', 5) IN ('sync_status', 'history_sync_page')
      AND NOT EXISTS (
        SELECT 1 FROM whatsapp_sessions.worker_event_outbox AS earlier
        WHERE earlier.connection_id = marker.connection_id AND earlier.event_order < marker.event_order
          AND split_part(earlier.subject, '.', 5) IN ('history_message', 'history_contact')
      )
    ORDER BY marker.event_order LIMIT 100`.execute(db);
  for (const row of result.rows) {
    try {
      await apply(parseWhatsAppEvent(JSON.parse(row.payload.toString("utf8"))));
    } catch (error) {
      logger.error(
        { err: error },
        "Deferred history marker application failed",
      );
    }
  }
  return result.rows.length > 0;
}

/**
 * Pull this process's drain forward to the active cadence. An optimisation
 * only: correctness still comes from the idle poll, which also covers markers
 * deferred by other replicas or by a process that has since exited.
 */
export function wakeHistoryBarrierDrain(): void {
  if (stopped) return;
  activeUntil = performance.now() + getHistoryBarrierDrainIdleIntervalMs();
  if (
    timer !== undefined &&
    timerDelayMs > HISTORY_BARRIER_DRAIN_ACTIVE_INTERVAL_MS
  ) {
    clearTimeout(timer);
    scheduleDrain?.(HISTORY_BARRIER_DRAIN_ACTIVE_INTERVAL_MS);
  }
}

export function startHistoryBarrierDrain(
  apply: (event: WhatsAppEvent) => Promise<void>,
): void {
  if (!stopped) return;
  stopped = false;
  activeUntil = 0;
  const idleIntervalMs = getHistoryBarrierDrainIdleIntervalMs();
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timerDelayMs = delayMs;
    timer = setTimeout(() => {
      timer = undefined;
      // A failed drain says nothing about whether markers exist, so it keeps
      // the active cadence, exactly like every pass before idle backoff.
      let active = true;
      pending = drainHistoryBarriers(apply)
        .then((markersPresent) => {
          active = markersPresent;
        })
        .catch((error) => {
          logger.error({ err: error }, "History barrier drain failed");
        })
        .finally(() =>
          schedule(
            active || performance.now() < activeUntil
              ? HISTORY_BARRIER_DRAIN_ACTIVE_INTERVAL_MS
              : idleIntervalMs,
          ),
        );
    }, delayMs);
    // Like shutdown.ts's own deadline timer, the drain must never itself be
    // the reason the process stays alive: shutdown stops it explicitly via
    // stopHistoryBarrierDrain, and process.exit is the escape hatch for
    // anything abandoned rather than cancelled.
    timer.unref?.();
  };
  scheduleDrain = schedule;
  // The first pass recovers whatever a previous process left behind.
  schedule(HISTORY_BARRIER_DRAIN_ACTIVE_INTERVAL_MS);
}

export async function stopHistoryBarrierDrain(): Promise<void> {
  stopped = true;
  clearTimeout(timer);
  timer = undefined;
  scheduleDrain = undefined;
  await pending;
}
