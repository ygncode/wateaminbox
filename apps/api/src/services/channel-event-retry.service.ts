import {
  assertNormalizedChannelEvent,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import {
  applyNormalizedChannelEvent,
  ChannelEventDependencyMissingError,
  MESSAGE_DEPENDENCY_MAX_AGE_MINUTES,
} from "../channel-spine/application/event-processor.js";
import { createLogger, formatError } from "../lib/logger.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import { sql } from "kysely";
import { CHANNEL_POLLERS, registerChannelPoller } from "./channel-poller.js";
import { DispatchPoller, type TickResult } from "./dispatch-poller.js";
import {
  type ChannelPollingCompany,
  dueChannelPollingCompanies,
  providerArray,
  tenantTable,
} from "./channel-polling-companies.js";
import { isChannelSpineTenantReady } from "./channel-spine-readiness.service.js";
import { getTenantConnection } from "./tenant.service.js";

const logger = createLogger("ChannelEventRetry");

export async function dispatchNextChannelEventRetry(): Promise<number> {
  return (await runChannelEventRetryPass()).worked ? 1 : 0;
}

/** Earliest pending event per workspace, from the inbox due index. */
export const eventRetryDue = (schema: string, company: ChannelPollingCompany) =>
  sql`SELECT min(next_attempt_at) FROM ${tenantTable(schema, "channel_event_inbox")}
    WHERE status = 'pending'
      AND external_event_scope = ANY(${providerArray(company.authority.enabledProviders)})`;

/**
 * The workspace the previous pass served. A pass applies one event and
 * returns, so without this every pass would start again from the lowest
 * company id: a workspace with a long list of due events (each failing and
 * being rescheduled) would be served to the end before any workspace
 * ordered after it got a single turn.
 */
let lastServedCompanyId: string | null = null;

/** The due workspaces, starting after the one served last (round robin). */
function afterCursor<T extends { id: string }>(companies: readonly T[]): T[] {
  const cursor = lastServedCompanyId;
  if (cursor === null) return [...companies];
  const next = companies.findIndex(({ id }) => id > cursor);
  return next <= 0
    ? [...companies]
    : [...companies.slice(next), ...companies.slice(0, next)];
}

const MISSING_DEPENDENCY_LOG_INTERVAL_MS = 60_000;
const missingDependencies = { waiting: 0, expired: 0, since: Date.now() };

function countMissingDependency(expired: boolean): void {
  if (expired) missingDependencies.expired += 1;
  else missingDependencies.waiting += 1;
  flushMissingDependencyLog(false);
}

/** One line for everything counted since the last one. */
function flushMissingDependencyLog(force: boolean): void {
  const { waiting, expired, since } = missingDependencies;
  if (waiting + expired === 0) return;
  if (!force && Date.now() - since < MISSING_DEPENDENCY_LOG_INTERVAL_MS) return;
  logger.info(
    {
      quarantined: expired,
      stillWaiting: waiting,
      seconds: Math.round((Date.now() - since) / 1000),
    },
    "Channel events about messages that are not stored",
  );
  missingDependencies.waiting = 0;
  missingDependencies.expired = 0;
  missingDependencies.since = Date.now();
}

/** For tests: forget which workspace was served last. */
export function resetChannelEventRetryCursor(): void {
  lastServedCompanyId = null;
}

async function runChannelEventRetryPass(): Promise<TickResult> {
  // One probe for every workspace; only those with an event due are visited.
  const { due: companies, nextDueInMs } = await dueChannelPollingCompanies(
    () => true,
    eventRetryDue,
    new Date(),
  );
  for (const company of afterCursor(companies)) {
    // Read fresh: the candidate list is not an authorization gate.
    const authority = await getChannelSpineWorkspaceAuthority(company.id);
    if (authority.writeAuthority !== "neutral") continue;
    const tenantDb = await getTenantConnection(company.id);
    if (!(await isChannelSpineTenantReady(tenantDb, company.id))) continue;
    const row = await tenantDb
      .selectFrom("channel_event_inbox")
      .select([
        "channel_account_id",
        "external_event_scope",
        "external_event_id",
        "normalized_event",
        "received_at",
      ])
      .where("status", "=", "pending")
      .where("next_attempt_at", "<=", new Date())
      .where("external_event_scope", "in", authority.enabledProviders)
      .orderBy("next_attempt_at")
      .orderBy("received_at")
      .executeTakeFirst();
    if (!row) continue;
    // Whatever happens to this event, the next pass starts with the next
    // workspace.
    lastServedCompanyId = company.id;
    let event: NormalizedChannelEvent;
    try {
      event = row.normalized_event as unknown as NormalizedChannelEvent;
      assertNormalizedChannelEvent(event);
      if (
        event.companyId !== company.id ||
        event.channelAccountId !== row.channel_account_id ||
        event.provider !== row.external_event_scope ||
        event.eventId !== row.external_event_id ||
        !isChannelProviderEnabled(authority, event.provider)
      ) {
        throw new Error("stored event envelope mismatch");
      }
    } catch {
      await tenantDb
        .updateTable("channel_event_inbox")
        .set({
          status: "quarantined",
          last_error_code: "invalid_stored_event",
        })
        .where("channel_account_id", "=", row.channel_account_id)
        .where("external_event_scope", "=", row.external_event_scope)
        .where("external_event_id", "=", row.external_event_id)
        .execute();
      return { worked: true };
    }
    try {
      await applyNormalizedChannelEvent(tenantDb, event);
    } catch (error) {
      if (error instanceof ChannelEventDependencyMissingError) {
        // Expected, and in volume: an event about a message this workspace
        // does not hold. Counted, and reported as one line per interval,
        // never one warning per row - the first passes after an upgrade give
        // up on a whole backlog of them.
        countMissingDependency(
          Date.now() - new Date(row.received_at).getTime() >=
            MESSAGE_DEPENDENCY_MAX_AGE_MINUTES * 60_000,
        );
      } else {
        logger.warn(
          {
            err: formatError(error),
            companyId: company.id,
            eventId: row.external_event_id,
          },
          "Channel event remains queued for retry",
        );
      }
    }
    return { worked: true };
  }
  // Idle: report what the busy passes counted.
  flushMissingDependencyLog(true);
  return { worked: false, nextDueMs: nextDueInMs };
}

const poller = registerChannelPoller(
  CHANNEL_POLLERS.eventRetry,
  new DispatchPoller(runChannelEventRetryPass, (error) =>
    logger.warn(
      { err: formatError(error) },
      "Channel event retry polling failed",
    ),
  ),
);

export function initializeChannelEventRetry(): void {
  poller.start();
}

export async function shutdownChannelEventRetry(): Promise<void> {
  await poller.stop();
}
