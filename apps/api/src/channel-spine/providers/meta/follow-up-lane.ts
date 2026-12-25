import { createHash } from "node:crypto";
import { sanitizeMetaValue } from "@wateaminbox/adapter-meta";
import type { TenantDatabase } from "@wateaminbox/database";
import type { Channel } from "@wateaminbox/shared";
import { type Kysely, sql } from "kysely";
import { createLogger, formatError } from "../../../lib/logger.js";
import {
  dueChannelPollingCompanies,
  tenantTable,
} from "../../../services/channel-polling-companies.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "../../../services/channel-spine-authority.service.js";
import {
  DispatchPoller,
  type TickResult,
} from "../../../services/dispatch-poller.js";
import { getTenantConnection } from "../../../services/tenant.service.js";

const logger = createLogger("MetaFollowUp");
const META_PROVIDER = "meta_cloud";

/**
 * Durable work a Meta delivery leaves behind that is not a plain event.
 *
 * Some of what a webhook carries can only be acted on against what is
 * stored: the echo of a message the account sent (ours, or typed in the
 * provider's own app?), a receipt or a reaction naming a message that may
 * not be here yet. Such work is written to the tenant's
 * `channel_event_inbox` under a scope of its own **before the webhook is
 * acknowledged**, and applied by a poller afterwards. Nothing waits in
 * memory, so a restart loses nothing, and a failure to write it answers
 * Meta with a 503 so the delivery comes again.
 *
 * The generic event retry lane only reads rows whose scope is a provider
 * name, so it leaves these alone. Messenger and Instagram each run one lane
 * built by this function, under their own scope.
 */
export interface MetaFollowUpJob {
  /** Stable identity of the work; a redelivery maps to the same row. */
  key: string;
  /** Short label stored as the row's kind, e.g. `echo`. */
  kind: string;
  payload: Record<string, unknown>;
}

export type MetaFollowUpOutcome =
  /** Applied, or found to need nothing. */
  | "done"
  /** Applied in part, with more of the same to do: run it again now. */
  | "again"
  /** Depends on something not stored yet; look again shortly. */
  | "wait"
  /** Can never be applied (its message is not here). Dropped. */
  | "drop"
  /** Not a job this lane understands. Dropped, and recorded as such. */
  | "invalid";

export interface MetaFollowUpRun {
  companyId: string;
  channelAccountId: string;
  tenantDb: Kysely<TenantDatabase>;
  payload: Record<string, unknown>;
  /** When the job was reserved; jobs of one delivery keep their order. */
  receivedAt: Date;
  /**
   * The job has waited as long as it may. `wait` is no longer an answer:
   * decide with what is known.
   */
  final: boolean;
}

export interface MetaFollowUpLaneOptions {
  /** The inbox scope, e.g. `instagram:follow-up:v1`. Never a provider name. */
  scope: string;
  channel: Channel;
  apply(run: MetaFollowUpRun): Promise<MetaFollowUpOutcome>;
  /** How long a job may wait on a dependency. */
  dependencyTtlMs?: number;
  dependencyRetryMs?: number;
}

const DEFAULT_DEPENDENCY_TTL_MS = 10 * 60_000;
const DEFAULT_DEPENDENCY_RETRY_MS = 1_000;
/** How long a claimed job is hidden from other replicas while it runs. */
const CLAIM_MS = 60_000;
const MAX_WORKSPACES_PER_PASS = 16;
const MAX_JOBS_PER_WORKSPACE_PER_PASS = 25;
/** Most jobs one delivery may leave; a delivery holds at most 1000 items. */
const MAX_JOBS_PER_RESERVATION = 2_000;

/** The inbox rows of one lane that are still waiting, for a host to query. */
export function pendingFollowUps(
  tenantDb: Kysely<TenantDatabase>,
  scope: string,
  channelAccountId: string,
) {
  return tenantDb
    .selectFrom("channel_event_inbox")
    .where("channel_account_id", "=", channelAccountId)
    .where("external_event_scope", "=", scope)
    .where("status", "=", "pending");
}

export interface MetaFollowUpLane {
  /** Write jobs durably. Throws when they could not be written. */
  reserve(
    tenantDb: Kysely<TenantDatabase>,
    channelAccountId: string,
    jobs: readonly MetaFollowUpJob[],
  ): Promise<void>;
  /** One pass of the poller. Exposed so tests can drain without timers. */
  dispatch(): Promise<TickResult>;
  start(): void;
  stop(): Promise<void>;
}

export function createMetaFollowUpLane(
  options: MetaFollowUpLaneOptions,
): MetaFollowUpLane {
  const { scope, channel } = options;
  const ttlMs = options.dependencyTtlMs ?? DEFAULT_DEPENDENCY_TTL_MS;
  const retryMs = options.dependencyRetryMs ?? DEFAULT_DEPENDENCY_RETRY_MS;
  let lastWorkspace = "";

  async function applyNext(companyId: string): Promise<boolean> {
    const tenantDb = getTenantConnection(companyId);
    const now = new Date();
    // Claimed by pushing its next attempt into the future, so a second
    // replica skips it while it runs and takes it over if this one dies.
    const job = await tenantDb.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("channel_event_inbox as inbox")
        .innerJoin(
          "channel_accounts as account",
          "account.id",
          "inbox.channel_account_id",
        )
        .select([
          "inbox.channel_account_id",
          "inbox.external_event_id",
          "inbox.normalized_event",
          "inbox.received_at",
          "inbox.attempts",
          "account.archived_at",
          "account.channel",
          "account.provider",
        ])
        .where("inbox.external_event_scope", "=", scope)
        .where("inbox.status", "=", "pending")
        .where("inbox.next_attempt_at", "<=", now)
        // Oldest first among what is due, so the jobs of one delivery run
        // in the order the delivery listed them.
        .orderBy("inbox.received_at")
        .orderBy("inbox.external_event_id")
        .limit(1)
        .forUpdate("inbox")
        .skipLocked()
        .executeTakeFirst();
      if (!row) return null;
      await trx
        .updateTable("channel_event_inbox")
        .set({
          next_attempt_at: new Date(now.getTime() + CLAIM_MS),
          attempts: sql`LEAST(attempts + 1, 100000)`,
        })
        .where("channel_account_id", "=", row.channel_account_id)
        .where("external_event_scope", "=", scope)
        .where("external_event_id", "=", row.external_event_id)
        .execute();
      return row;
    });
    if (!job) return false;
    const settle = (set: {
      status?: "applied" | "quarantined";
      applied_at?: Date;
      next_attempt_at?: Date;
      last_error_code: string | null;
    }) =>
      tenantDb
        .updateTable("channel_event_inbox")
        .set(set)
        .where("channel_account_id", "=", job.channel_account_id)
        .where("external_event_scope", "=", scope)
        .where("external_event_id", "=", job.external_event_id)
        .where("status", "=", "pending")
        .execute();
    if (
      job.archived_at ||
      job.channel !== channel ||
      job.provider !== META_PROVIDER
    ) {
      await settle({
        status: "quarantined",
        last_error_code: "follow_up_account_gone",
      });
      return true;
    }
    const final = now.getTime() - job.received_at.getTime() >= ttlMs;
    try {
      const outcome = await options.apply({
        companyId,
        channelAccountId: job.channel_account_id,
        tenantDb,
        payload: job.normalized_event,
        receivedAt: job.received_at,
        final,
      });
      if (outcome === "done") {
        await settle({
          status: "applied",
          applied_at: new Date(),
          last_error_code: null,
        });
      } else if (outcome === "again") {
        await settle({ next_attempt_at: new Date(), last_error_code: null });
      } else if (outcome === "invalid") {
        await settle({
          status: "quarantined",
          last_error_code: "follow_up_invalid",
        });
      } else if (outcome === "wait" && !final) {
        await settle({
          // Quickly at first (a send's answer is seconds away), then slower.
          next_attempt_at: new Date(
            Date.now() +
              Math.min(30_000, retryMs * 2 ** Math.min(job.attempts, 5)),
          ),
          last_error_code: "message_dependency_missing",
        });
      } else {
        // A bounded life: nothing retries for ever.
        await settle({
          status: "quarantined",
          last_error_code: "message_dependency_missing",
        });
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      // Data the database will never take (a data exception, class 22) does
      // not improve with a retry. An integrity violation (class 23) can be
      // a race with another writer that the next attempt does not lose, so
      // it is retried like any other failure, until the job's time is up.
      const invalid = typeof code === "string" && /^22[0-9A-Z]{3}$/.test(code);
      await settle(
        // A job that still fails when its time is up is given up on.
        invalid || final
          ? {
              status: "quarantined",
              last_error_code: invalid
                ? "follow_up_invalid"
                : "follow_up_failed",
            }
          : {
              next_attempt_at: new Date(
                Date.now() +
                  Math.min(15 * 60_000, 5_000 * 2 ** Math.min(job.attempts, 8)),
              ),
              last_error_code: "follow_up_failed",
            },
      ).catch(() => undefined);
      logger.warn(
        {
          err: formatError(error),
          companyId,
          channelAccountId: job.channel_account_id,
          scope,
        },
        "Meta follow-up job failed",
      );
    }
    return true;
  }

  /** Rotates workspaces so a busy account cannot starve the others. */
  async function dispatch(): Promise<TickResult> {
    const { due, nextDueInMs } = await dueChannelPollingCompanies(
      (company) => isChannelProviderEnabled(company.authority, META_PROVIDER),
      (schema) => sql`SELECT min(next_attempt_at)
        FROM ${tenantTable(schema, "channel_event_inbox")}
        WHERE status = 'pending' AND external_event_scope = ${scope}`,
      new Date(),
    );
    let worked = false;
    const start = due.findIndex((company) => company.id > lastWorkspace);
    const offset = start < 0 ? 0 : start;
    for (const company of [...due.slice(offset), ...due.slice(0, offset)].slice(
      0,
      MAX_WORKSPACES_PER_PASS,
    )) {
      lastWorkspace = company.id;
      try {
        // Read fresh: the candidate list is not an authorization gate.
        const authority = await getChannelSpineWorkspaceAuthority(company.id);
        if (
          authority.writeAuthority !== "neutral" ||
          !isChannelProviderEnabled(authority, META_PROVIDER)
        ) {
          continue;
        }
        for (let job = 0; job < MAX_JOBS_PER_WORKSPACE_PER_PASS; job += 1) {
          if (!(await applyNext(company.id))) break;
          worked = true;
        }
      } catch (error) {
        logger.warn(
          { err: formatError(error), companyId: company.id, scope },
          "Meta follow-up pass skipped a workspace",
        );
      }
    }
    return {
      worked,
      nextDueMs: due.length > MAX_WORKSPACES_PER_PASS ? 100 : nextDueInMs,
    };
  }

  const poller = new DispatchPoller(dispatch, (error) =>
    logger.warn(
      { err: formatError(error), scope },
      "Meta follow-up polling failed",
    ),
  );

  return {
    async reserve(tenantDb, channelAccountId, jobs) {
      if (jobs.length === 0) return;
      const base = Date.now();
      await tenantDb
        .insertInto("channel_event_inbox")
        .values(
          jobs.slice(0, MAX_JOBS_PER_RESERVATION).map((job, index) => {
            const digest = createHash("sha256").update(job.key).digest("hex");
            return {
              channel_account_id: channelAccountId,
              external_event_scope: scope,
              // Hashed: a provider message ID can be long, and the key is
              // part of the primary key.
              external_event_id: digest,
              payload_digest: digest,
              kind: `${channel}.${job.kind}`,
              // No NUL or lone surrogate: PostgreSQL would refuse the row.
              normalized_event: sanitizeMetaValue(job.payload),
              last_error_code: null,
              applied_at: null,
              // A millisecond apart, which is what orders them when applied.
              received_at: new Date(base + index),
              // Due at once, by this process's clock. Left to the column's
              // default, the row is stamped by the database in microseconds,
              // and a poller pass in the same millisecond compares it with a
              // time cut to milliseconds: the job reads as not due yet and
              // the pass ends without it.
              next_attempt_at: new Date(base),
            };
          }),
        )
        // A redelivery finds its rows already there, applied or waiting.
        .onConflict((oc) => oc.doNothing())
        .execute();
      poller.wake();
    },
    dispatch,
    start: () => poller.start(),
    stop: () => poller.stop(),
  };
}
