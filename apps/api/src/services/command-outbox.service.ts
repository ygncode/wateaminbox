import { db } from "@wateaminbox/database";
import { toDbDate } from "@wateaminbox/shared";
import { type Kysely, sql, type Transaction } from "kysely";
import { createLogger, formatError } from "../lib/logger.js";
import {
  forConnection,
  type NatsCommandPublisher,
} from "../lib/nats/command-builder.js";
import {
  buildCommandSubject,
  type NatsCommand,
  publishOutboxCommand,
} from "../lib/nats/index.js";
import { broadcastToCompany } from "../lib/realtime.js";
import { DispatchPoller, type TickResult } from "./dispatch-poller.js";
import {
  claimReadyWorkspaceOrNextDue,
  finishWorkspaceDispatch,
  recoverOutboxDispatch,
  releaseWorkspaceDispatch,
} from "./outbox-dispatch.service.js";
import {
  getSchemaName,
  getTenantConnection,
  type TenantDatabase,
} from "./tenant.service.js";
import { getActiveSessionId } from "./whatsapp/session.js";

const logger = createLogger("CommandOutbox");
const BATCH_SIZE = 25;
const MAX_ATTEMPTS = 10;
const CLAIM_LEASE_MS = 30_000;

let lastPollAt: Date | null = null;
let lastPublishLatencyMs: number | null = null;
let publishedTotal = 0;
let failedTotal = 0;

export function getCommandOutboxHealth() {
  return {
    initialized: poller.scheduled || poller.running,
    running: poller.running,
    stopping: poller.isStopping,
    lastPollAt,
    lastPublishLatencyMs,
    publishedTotal,
    failedTotal,
  };
}

export type CommandOutboxBacklog = {
  pending: number;
  oldestPendingAt: Date | null;
};

/**
 * The backlog scan costs one query per active tenant, so it must never run
 * once per caller. `/health/ready` is unauthenticated, which would otherwise
 * turn a cheap probe into an arbitrary-cost fan-out across every tenant
 * schema. Results are memoized for a probe interval, and concurrent callers
 * share a single in-flight computation.
 */
const BACKLOG_CACHE_TTL_MS = 10_000;
let backlogCache: { value: CommandOutboxBacklog; expiresAt: number } | null =
  null;
let backlogInFlight: Promise<CommandOutboxBacklog> | null = null;

async function computeCommandOutboxBacklog(): Promise<CommandOutboxBacklog> {
  // Only ready workspaces can contain backlog. Idle tenants cost no queries.
  const companies = (
    await sql<{ id: string }>`SELECT r.company_id AS id
    FROM public.outbox_dispatch_ready r JOIN public.companies c ON c.id = r.company_id
    WHERE r.due_at IS NOT NULL AND c.status = 'active'`.execute(db)
  ).rows;
  let pending = 0;
  let oldestPendingAt: Date | null = null;

  for (const company of companies) {
    const summary = await getTenantConnection(company.id)
      .selectFrom("nats_outbox")
      .select(({ fn }) => [
        fn.count<number>("id").as("count"),
        fn.min<Date>("created_at").as("oldest"),
      ])
      .where("status", "in", ["pending", "claimed"])
      .executeTakeFirst();
    pending += Number(summary?.count ?? 0);
    if (
      summary?.oldest &&
      (!oldestPendingAt || summary.oldest < oldestPendingAt)
    ) {
      oldestPendingAt = summary.oldest;
    }
  }
  return { pending, oldestPendingAt };
}

export async function getCommandOutboxBacklog(
  load: () => Promise<CommandOutboxBacklog> = computeCommandOutboxBacklog,
): Promise<CommandOutboxBacklog> {
  const now = Date.now();
  if (backlogCache && backlogCache.expiresAt > now) return backlogCache.value;
  if (backlogInFlight) return backlogInFlight;

  backlogInFlight = load()
    .then((value) => {
      backlogCache = { value, expiresAt: Date.now() + BACKLOG_CACHE_TTL_MS };
      return value;
    })
    .finally(() => {
      // A failure must not be cached: the next probe should retry.
      backlogInFlight = null;
    });

  return backlogInFlight;
}

/** Drop the memoized backlog so tests observe fresh reads. */
export function resetCommandOutboxBacklogCache(): void {
  backlogCache = null;
  backlogInFlight = null;
}

export type TenantDbExecutor =
  | Kysely<TenantDatabase>
  | Transaction<TenantDatabase>;

export function prepareOutboxPayload(
  payload: Record<string, unknown>,
  id: string,
): Record<string, unknown> {
  return { ...payload, command_id: id };
}

export async function enqueueCommand(
  executor: TenantDbExecutor,
  subject: string,
  payload: Record<string, unknown>,
): Promise<string> {
  // Serialize acceptance within one recipient so two API replicas cannot
  // commit commands in an order different from their durable queue order.
  if (executor.isTransaction === false) {
    return executor
      .transaction()
      .execute((trx) => enqueueCommand(trx, subject, payload));
  }
  if (typeof payload.to === "string") {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([subject, payload.to])}, 0))`.execute(
      executor,
    );
  }
  const id = crypto.randomUUID();
  const databaseNow = sql<Date>`statement_timestamp()`;
  await executor
    .insertInto("nats_outbox")
    .values({
      id,
      subject,
      payload: prepareOutboxPayload(payload, id),
      status: "pending",
      attempts: 0,
      next_attempt_at: databaseNow,
      created_at: databaseNow,
    })
    .execute();
  // Optimisation only: the caller may still be inside its transaction; the
  // poller retries briefly after a wake, and polling remains authoritative.
  wakeCommandOutbox();
  return id;
}

export async function enqueueConnectionCommand(
  executor: TenantDbExecutor,
  companyId: string,
  connectionId: string,
  build: (publisher: NatsCommandPublisher) => Promise<void>,
): Promise<void> {
  const sessionId = await getActiveSessionId(executor, connectionId);
  await enqueueSessionCommand(executor, companyId, sessionId, build);
}

export async function enqueueSessionCommand(
  executor: TenantDbExecutor,
  companyId: string,
  sessionId: string,
  build: (publisher: NatsCommandPublisher) => Promise<void>,
): Promise<void> {
  const publisher = forConnection(
    companyId,
    sessionId,
    async (subject, command: NatsCommand) => {
      await enqueueCommand(
        executor,
        subject,
        command as unknown as Record<string, unknown>,
      );
    },
    buildCommandSubject,
  );
  await build(publisher);
}

export function getOutboxRetryDelayMs(attempts: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.min(attempts, 6));
}

export type OutboxPublisher = (
  subject: string,
  payload: NatsCommand | Record<string, unknown>,
  outboxId: string,
) => Promise<void>;

export async function dispatchCompany(
  companyId: string,
  publish: OutboxPublisher = (subject, payload, outboxId) =>
    publishOutboxCommand(subject, payload, outboxId),
): Promise<number> {
  const tenantDb = getTenantConnection(companyId);
  const databaseNow = sql<Date>`statement_timestamp()`;
  const nextLease = sql<Date>`date_trunc(
    'milliseconds',
    statement_timestamp() + (${CLAIM_LEASE_MS} * interval '1 millisecond')
  )`;

  // Claim under a short transaction, then publish after committing so network
  // latency never holds row locks or a PostgreSQL connection transaction open.
  // Database time avoids replica clock skew; millisecond truncation keeps the
  // returned timestamp usable as an exact lease-fencing token through pg Date.
  const rows = await tenantDb.transaction().execute(async (trx) => {
    const claimed = await trx
      .selectFrom("nats_outbox")
      .select(["id", "subject", "payload", "attempts"])
      .where((eb) =>
        eb.or([
          eb.and([
            eb("status", "=", "pending"),
            eb("next_attempt_at", "<=", databaseNow),
          ]),
          eb.and([
            eb("status", "=", "claimed"),
            eb("next_attempt_at", "<=", databaseNow),
          ]),
        ]),
      )
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ${sql.table(`${getSchemaName(companyId)}.nats_outbox`)} AS earlier
        WHERE earlier.subject = nats_outbox.subject
          AND earlier.payload->>'to' = nats_outbox.payload->>'to'
          AND earlier.status IN ('pending', 'claimed')
          AND (earlier.created_at, earlier.id) < (nats_outbox.created_at, nats_outbox.id)
      )`)
      .orderBy("created_at", "asc")
      .limit(BATCH_SIZE)
      .forUpdate()
      .skipLocked()
      .execute();

    if (claimed.length === 0) return [];
    const leases = await trx
      .updateTable("nats_outbox")
      .set({ status: "claimed", next_attempt_at: nextLease })
      .where(
        "id",
        "in",
        claimed.map((row) => row.id),
      )
      .returning(["id", "next_attempt_at"])
      .execute();
    const leaseById = new Map(
      leases.map((lease) => [lease.id, lease.next_attempt_at]),
    );
    return claimed.flatMap((row) => {
      const claimUntil = leaseById.get(row.id);
      return claimUntil ? [{ ...row, claimUntil }] : [];
    });
  });

  for (const row of rows) {
    // A batch is published serially to preserve command ordering. Renew each
    // row immediately before its network call so later rows cannot expire just
    // because earlier publications consumed most of the original batch lease.
    const refreshedClaim = await tenantDb
      .updateTable("nats_outbox")
      .set({ next_attempt_at: nextLease })
      .where("id", "=", row.id)
      .where("status", "=", "claimed")
      .where("next_attempt_at", "=", row.claimUntil)
      .returning("next_attempt_at")
      .executeTakeFirst();
    if (!refreshedClaim) continue;
    const claimUntil = refreshedClaim.next_attempt_at;

    const startedAt = performance.now();
    let publishFailure: { error: unknown } | undefined;
    try {
      await publish(row.subject, row.payload, row.id);
      lastPublishLatencyMs = performance.now() - startedAt;
    } catch (error) {
      publishFailure = { error };
    }

    if (!publishFailure) {
      try {
        const result = await tenantDb
          .updateTable("nats_outbox")
          .set({
            status: "published",
            attempts: row.attempts + 1,
            last_error: null,
            published_at: toDbDate(),
          })
          .where("id", "=", row.id)
          .where("status", "=", "claimed")
          // next_attempt_at is both the lease deadline and the claim token. A
          // dispatcher that outlived its lease must not finish a newer claim.
          .where("next_attempt_at", "=", claimUntil)
          .executeTakeFirst();
        if (result.numUpdatedRows > 0n) publishedTotal++;
      } catch (error) {
        // The broker accepted this command. Never reinterpret a persistence
        // failure as a publish failure: leave the row leased for an idempotent
        // replay under its stable JetStream message ID.
        logger.error(
          { companyId, outboxId: row.id, err: formatError(error) },
          "Published outbox command but could not persist its outcome",
        );
      }
      continue;
    }

    const error = publishFailure.error;
    const attempts = row.attempts + 1;
    const exhausted = attempts >= MAX_ATTEMPTS;
    const result = await tenantDb
      .updateTable("nats_outbox")
      .set({
        status: exhausted ? "failed" : "pending",
        attempts,
        last_error:
          error instanceof Error
            ? error.message.slice(0, 2_000)
            : String(error),
        next_attempt_at: sql<Date>`statement_timestamp() + (
          ${getOutboxRetryDelayMs(attempts)} * interval '1 millisecond'
        )`,
      })
      .where("id", "=", row.id)
      .where("status", "=", "claimed")
      .where("next_attempt_at", "=", claimUntil)
      .executeTakeFirst();
    const claimWasCurrent = result.numUpdatedRows > 0n;

    logger.warn(
      {
        companyId,
        outboxId: row.id,
        attempts,
        exhausted,
        claimWasCurrent,
        err: formatError(error),
      },
      "Failed to publish outbox command",
    );
    if (exhausted && claimWasCurrent) {
      failedTotal++;
      const failure = {
        commandId: row.id,
        commandType: String(row.payload.type || "unknown"),
        success: false,
        error: "Unable to deliver command to WhatsApp services",
      };
      const pendingMessageId =
        typeof row.payload.message_id === "string"
          ? row.payload.message_id
          : undefined;
      if (pendingMessageId) {
        await tenantDb
          .updateTable("messages")
          .set({ status: "failed" })
          .where("message_id", "=", pendingMessageId)
          .where("status", "=", "pending")
          .execute();
      }
      await Promise.all([
        broadcastToCompany(companyId, "command:failed", failure),
        broadcastToCompany(companyId, "notification:toast", {
          type: "error",
          title: "WhatsApp action failed",
          message: failure.error,
        }),
      ]);
    }
  }

  return rows.length;
}

/**
 * Earliest local time (performance.now()) at which the global recovery page
 * can be due. Recovery runs once a minute across all replicas; until then the
 * dispatcher skips its transaction instead of opening one every tick. Another
 * replica can only move next_run_at later, so a stale value merely costs one
 * extra probe. Not a correctness gate: recovery still runs within a minute.
 */
let recoveryNotBefore = 0;

export function resetOutboxRecoverySchedule(): void {
  recoveryNotBefore = 0;
}

async function runRecoveryIfDue(): Promise<void> {
  if (performance.now() < recoveryNotBefore) return;
  try {
    const waitMs = await recoverOutboxDispatch();
    // Unknown (missing row) keeps the historic per-tick behaviour.
    recoveryNotBefore =
      waitMs === null ? 0 : performance.now() + Math.max(0, waitMs);
  } catch (error) {
    recoveryNotBefore = 0;
    logger.warn({ err: formatError(error) }, "Outbox recovery scan will retry");
  }
}

async function dispatchReadyWorkspaces(): Promise<
  TickResult & { processed: number }
> {
  await runRecoveryIfDue();
  let processed = 0;
  let nextDueMs: number | null = null;
  // Bound each turn; replicas share the durable ready list. A busy workspace
  // rejoins behind older due work instead of monopolizing a full scan.
  for (let turn = 0; turn < 4; turn++) {
    const next = await claimReadyWorkspaceOrNextDue();
    const claim = next.claim;
    if (!claim) {
      nextDueMs = next.nextDueMs;
      break;
    }
    try {
      processed += await dispatchCompany(claim.company_id);
      await finishWorkspaceDispatch(claim);
    } catch (error) {
      await releaseWorkspaceDispatch(claim);
      logger.error({ err: formatError(error) }, "Workspace dispatch failed");
    }
  }
  return {
    processed,
    worked: processed > 0,
    nextDueMs,
    // The recovery scan's own timer: caps the sleep without claiming that a
    // committed row is waiting.
    nextCheckMs: Math.max(0, recoveryNotBefore - performance.now()),
  };
}

export async function dispatchPendingCommands(): Promise<number> {
  return (await dispatchReadyWorkspaces()).processed;
}

const poller = new DispatchPoller(
  async () => {
    lastPollAt = new Date();
    return dispatchReadyWorkspaces();
  },
  (error) => logger.error({ err: formatError(error) }, "Outbox polling failed"),
);

/** Poll soon; no-op unless the dispatcher runs in this process. */
export function wakeCommandOutbox(): void {
  poller.wake();
}

export function initializeCommandOutbox(): void {
  if (poller.scheduled || poller.running) return;
  poller.start();
  logger.info("Command outbox dispatcher initialized");
}

export async function shutdownCommandOutbox(): Promise<void> {
  await poller.stop();
  logger.info("Command outbox dispatcher stopped");
}
