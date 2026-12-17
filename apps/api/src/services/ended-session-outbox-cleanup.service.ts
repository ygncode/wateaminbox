import { db, getTenantSchemaName } from "@wateaminbox/database";
import { type QueryExecutorProvider, sql } from "kysely";
import { createLogger, formatError } from "../lib/logger.js";

const logger = createLogger("EndedSessionOutboxCleanup");

const CYCLE_INTERVAL_MS = 60_000;

/**
 * How long after a pairing session ended its outbox rows are left alone.
 *
 * Ending a session only enqueues the worker's stop. The worker can still be
 * draining in-flight handlers (a history sync page, a receipt) for a few
 * seconds and write rows after `ended_at` - even after `PurgeSession` already
 * ran. Ten minutes is far beyond that, so the sweep never races a worker that
 * is still exiting.
 */
export const ENDED_SESSION_OUTBOX_GRACE_MS = 10 * 60_000;

/** Rows deleted per statement, so one dead backlog never holds a long lock. */
const DELETE_BATCH_SIZE = 500;
/** Bounds one tenant's share of a cycle; the rest waits for the next tick. */
const MAX_BATCHES_PER_TENANT = 20;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<void> | null = null;
let stopping = false;

export interface OutboxCandidate {
  companyId: string;
  sessionIds: string[];
}

/**
 * The one statement an ordinary tick runs.
 *
 * `worker_event_outbox` is shared by every tenant and is close to empty in
 * steady state: live rows are deleted as soon as they are published or
 * applied. Only sessions without a registered worker can be dead, so this
 * returns the few (company, session) pairs worth a look, and an idle
 * installation does no per-tenant work at all.
 *
 * The company comes from the NATS subject the worker wrote
 * (`WHATSAPP.events.<companyId>.<sessionId>.<type>`), the same tenant binding
 * `acknowledgeAppliedHistory` relies on. Only existing, provisioned companies
 * are returned, so a malformed subject can never name a schema.
 */
export async function findEndedSessionOutboxCandidates(
  database: QueryExecutorProvider = db,
): Promise<OutboxCandidate[]> {
  const result = await sql<{ company_id: string; session_ids: string[] }>`
    SELECT company.id::text AS company_id,
      array_agg(DISTINCT outbox.connection_id::text) AS session_ids
    FROM whatsapp_sessions.worker_event_outbox AS outbox
    JOIN public.companies AS company
      ON company.id::text = split_part(outbox.subject, '.', 3)
    WHERE company.status IN ('active', 'suspended')
      AND NOT EXISTS (
        SELECT 1 FROM public.worker_registry AS worker
        WHERE worker.connection_id = outbox.connection_id
      )
    GROUP BY company.id
  `.execute(database);
  return result.rows.map((row) => ({
    companyId: row.company_id,
    sessionIds: row.session_ids,
  }));
}

/**
 * Delete the outbox rows of this tenant's pairing sessions that ended more
 * than the grace period ago.
 *
 * Nothing can consume those rows: a worker publishes only its own session's
 * rows, and an ended session is never resumed (a reconnect starts a new
 * session). Rows of sessions that are merely disconnected are kept - their
 * worker publishes them if the session resumes - as are the retained history
 * markers of live sessions.
 *
 * Session and outbox rows are locked, so a concurrent claim of the session or
 * a second API replica running the same sweep cannot interleave; contended
 * rows are skipped and retried on the next tick.
 */
export async function deleteEndedSessionOutboxRows(
  companyId: string,
  sessionIds: string[],
  options: {
    graceMs?: number;
    batchSize?: number;
    maxBatches?: number;
    database?: QueryExecutorProvider;
  } = {},
): Promise<number> {
  if (!UUID_PATTERN.test(companyId) || sessionIds.length === 0) return 0;
  const graceMs = options.graceMs ?? ENDED_SESSION_OUTBOX_GRACE_MS;
  const batchSize = options.batchSize ?? DELETE_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? MAX_BATCHES_PER_TENANT;
  const sessions = sql.table(
    `${getTenantSchemaName(companyId)}.whatsapp_connection_sessions`,
  );
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await sql`
      WITH doomed AS (
        SELECT outbox.connection_id, outbox.event_id
        FROM whatsapp_sessions.worker_event_outbox AS outbox
        JOIN ${sessions} AS session ON session.id = outbox.connection_id
        WHERE outbox.connection_id = ANY(${sessionIds}::uuid[])
          AND split_part(outbox.subject, '.', 3) = ${companyId}
          AND session.ended_at IS NOT NULL
          -- Every writer that sets ended_at also sets status 'ended', and
          -- every other status write clears or is guarded on ended_at; this
          -- keeps the sweep closed if that ever drifts.
          AND session.status = 'ended'
          AND session.ended_at < now() - ${graceMs} * interval '1 millisecond'
          AND NOT EXISTS (
            SELECT 1 FROM public.worker_registry AS worker
            WHERE worker.connection_id = outbox.connection_id
          )
        -- Newest first: a history barrier marker is deleted before the
        -- earlier rows that block it, so a batch boundary never leaves a dead
        -- marker unblocked for the barrier drain to replay.
        ORDER BY outbox.event_order DESC
        LIMIT ${batchSize}
        FOR UPDATE OF outbox SKIP LOCKED
        FOR SHARE OF session SKIP LOCKED
      )
      DELETE FROM whatsapp_sessions.worker_event_outbox AS outbox
      USING doomed
      WHERE outbox.connection_id = doomed.connection_id
        AND outbox.event_id = doomed.event_id
    `.execute(options.database ?? db);
    const count = Number(result.numAffectedRows ?? 0n);
    deleted += count;
    if (count < batchSize) break;
  }
  return deleted;
}

export async function runEndedSessionOutboxCleanupCycle(
  database: QueryExecutorProvider = db,
): Promise<number> {
  const candidates = await findEndedSessionOutboxCandidates(database);
  let total = 0;
  for (const candidate of candidates) {
    if (stopping) break;
    try {
      const deleted = await deleteEndedSessionOutboxRows(
        candidate.companyId,
        candidate.sessionIds,
        { database },
      );
      if (deleted > 0) {
        logger.info(
          { companyId: candidate.companyId, deleted },
          "Deleted worker outbox rows of ended pairing sessions",
        );
      }
      total += deleted;
    } catch (error) {
      logger.error(
        { companyId: candidate.companyId, err: formatError(error) },
        "Ended-session outbox cleanup failed",
      );
    }
  }
  return total;
}

export function initializeEndedSessionOutboxCleanup(): void {
  if (timer) return;
  stopping = false;
  const run = () => {
    if (inFlight || stopping) return;
    inFlight = runEndedSessionOutboxCleanupCycle()
      .then(() => undefined)
      .catch((error) => {
        logger.error(
          { err: formatError(error) },
          "Ended-session outbox cleanup cycle failed",
        );
      })
      .finally(() => {
        inFlight = null;
      });
  };
  run();
  timer = setInterval(run, CYCLE_INTERVAL_MS);
  // Shutdown clears it explicitly; it must not keep the process alive.
  timer.unref?.();
}

export async function shutdownEndedSessionOutboxCleanup(): Promise<void> {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = null;
  await inFlight;
}
