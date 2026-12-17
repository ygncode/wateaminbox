import {
  assertNormalizedChannelEvent,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import { applyNormalizedChannelEvent } from "../channel-spine/application/event-processor.js";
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

async function runChannelEventRetryPass(): Promise<TickResult> {
  // One probe for every workspace; only those with an event due are visited.
  const { due: companies, nextDueInMs } = await dueChannelPollingCompanies(
    () => true,
    eventRetryDue,
    new Date(),
  );
  for (const company of companies) {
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
      ])
      .where("status", "=", "pending")
      .where("next_attempt_at", "<=", new Date())
      .where("external_event_scope", "in", authority.enabledProviders)
      .orderBy("next_attempt_at")
      .orderBy("received_at")
      .executeTakeFirst();
    if (!row) continue;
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
      logger.warn(
        {
          err: formatError(error),
          companyId: company.id,
          eventId: row.external_event_id,
        },
        "Channel event remains queued for retry",
      );
    }
    return { worked: true };
  }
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
