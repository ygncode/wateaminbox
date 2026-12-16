import { db, getTenantSchemaName } from "@wateaminbox/database";
import { sql, type Transaction } from "kysely";
import { createLogger, formatError } from "../lib/logger.js";
import { DispatchPoller, type TickResult } from "./dispatch-poller.js";
import { lockActiveConnectionForEvent } from "./handlers/connection-event-guard.js";
import { deliverIncomingMessage } from "./incoming-message-delivery.service.js";
import type { TenantDatabase } from "./tenant.service.js";

export interface MessageDeliveryJob {
  company_id: string;
  connection_id: string;
  message_id: string;
  kind: "realtime" | "push";
  case_event: {
    case: { id: string; status: string };
    wasAutoReopen: boolean;
    unassignedPreviousAssignee?: string | null;
  } | null;
}

export async function enqueueMessageDelivery(
  trx: Transaction<TenantDatabase>,
  companyId: string,
  connectionId: string,
  messageId: string,
  incoming: boolean,
  caseEvent: MessageDeliveryJob["case_event"],
): Promise<void> {
  // Only identifiers and the case transition are retained. Content/media secrets
  // stay in tenant storage and current authorization is resolved on every retry.
  const transition = caseEvent
    ? {
        case: { id: caseEvent.case.id, status: caseEvent.case.status },
        wasAutoReopen: caseEvent.wasAutoReopen,
        unassignedPreviousAssignee: caseEvent.unassignedPreviousAssignee,
      }
    : null;
  for (const kind of incoming ? ["realtime", "push"] : ["realtime"]) {
    await sql`INSERT INTO public.message_delivery_outbox
      (company_id, connection_id, message_id, kind, case_event)
      VALUES (${companyId}::uuid, ${connectionId}::uuid, ${messageId}::uuid, ${kind},
        ${transition ? JSON.stringify(transition) : null}::jsonb)
      ON CONFLICT DO NOTHING`.execute(trx);
  }
  // Optimisation only; polling stays authoritative (other replicas, retries).
  wakeMessageDelivery(incoming ? ["realtime", "push"] : ["realtime"]);
}

/**
 * Milliseconds until the lane's earliest job is due (<= 0: due now), or null
 * when the lane is empty. One autocommit read: an idle lane no longer opens
 * a transaction just to find nothing to lock.
 */
export async function getMessageDeliveryWaitMs(
  kind: MessageDeliveryJob["kind"],
): Promise<number | null> {
  const wait = (
    await sql<{ wait_ms: number | null }>`SELECT
      EXTRACT(EPOCH FROM (min(next_attempt_at) - statement_timestamp())) * 1000 AS wait_ms
    FROM public.message_delivery_outbox WHERE kind = ${kind}`.execute(db)
  ).rows[0]?.wait_ms;
  return wait === null || wait === undefined ? null : Number(wait);
}

/** Separate jobs prevent a push outage from replaying a completed realtime delivery. */
export async function dispatchMessageDelivery(
  deliver: (job: MessageDeliveryJob) => Promise<void> = deliverIncomingMessage,
  kind?: MessageDeliveryJob["kind"],
): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const job = (
      await sql<MessageDeliveryJob>`SELECT company_id, connection_id, message_id, kind, case_event
      FROM public.message_delivery_outbox WHERE next_attempt_at <= statement_timestamp()
        AND (${kind ?? null}::text IS NULL OR kind = ${kind ?? null})
      ORDER BY next_attempt_at, created_at FOR UPDATE SKIP LOCKED LIMIT 1`.execute(
        trx,
      )
    ).rows[0];
    if (!job) return 0;
    const tenant = trx.withSchema(
      getTenantSchemaName(job.company_id),
    ) as unknown as Transaction<TenantDatabase>;
    const exists = (
      await sql<{ exists: boolean }>`SELECT to_regclass(
      ${`${getTenantSchemaName(job.company_id)}.whatsapp_connections`}) IS NOT NULL AS exists`.execute(
        trx,
      )
    ).rows[0]?.exists;
    if (
      exists &&
      (await lockActiveConnectionForEvent(tenant, job.connection_id))
    ) {
      try {
        await deliver(job);
      } catch (error) {
        // Commit the backoff while still owning the row, so another replica
        // cannot hot-loop the failed delivery between rollback and rescheduling.
        await sql`UPDATE public.message_delivery_outbox SET attempts = LEAST(attempts + 1, 30),
          next_attempt_at = statement_timestamp() + interval '1 second' * LEAST(300, power(2, LEAST(attempts + 1, 8)))
          WHERE company_id = ${job.company_id}::uuid AND message_id = ${job.message_id}::uuid AND kind = ${job.kind}`.execute(
          trx,
        );
        logger.warn(
          {
            err: formatError(error),
            messageId: job.message_id,
            kind: job.kind,
          },
          "Message delivery will retry",
        );
        return 1;
      }
    }
    await sql`DELETE FROM public.message_delivery_outbox
      WHERE company_id = ${job.company_id}::uuid AND message_id = ${job.message_id}::uuid AND kind = ${job.kind}`.execute(
      trx,
    );
    return 1;
  });
}

const logger = createLogger("MessageDeliveryOutbox");

/** One lane tick: probe without a transaction, claim only when work is due. */
async function tickLane(kind: MessageDeliveryJob["kind"]): Promise<TickResult> {
  const waitMs = await getMessageDeliveryWaitMs(kind);
  if (waitMs === null) return { worked: false, nextDueMs: null };
  if (waitMs > 0) return { worked: false, nextDueMs: waitMs };
  const processed = await dispatchMessageDelivery(deliverIncomingMessage, kind);
  // A due job held by another replica is retried at the idle cadence.
  return { worked: processed > 0 };
}

// Independent bounded lanes: a push provider timeout cannot stall realtime.
const lanes = {
  realtime: new DispatchPoller(
    () => tickLane("realtime"),
    (error) =>
      logger.warn(
        { err: formatError(error), kind: "realtime" },
        "Message delivery polling failed",
      ),
  ),
  push: new DispatchPoller(
    () => tickLane("push"),
    (error) =>
      logger.warn(
        { err: formatError(error), kind: "push" },
        "Message delivery polling failed",
      ),
  ),
};

/** Poll the given lanes soon; no-op unless they run in this process. */
export function wakeMessageDelivery(
  kinds: readonly MessageDeliveryJob["kind"][] = ["realtime", "push"],
): void {
  for (const kind of kinds) lanes[kind].wake();
}

export function initializeMessageDelivery(): void {
  for (const lane of Object.values(lanes)) lane.start();
}

export async function shutdownMessageDelivery(): Promise<void> {
  await Promise.all(Object.values(lanes).map((lane) => lane.stop()));
}
