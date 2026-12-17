import { db, getTenantSchemaName } from "@wateaminbox/database";
import { type RawBuilder, sql } from "kysely";
import { createLogger, formatError } from "../lib/logger.js";
import {
  type ChannelSpineWorkspaceAuthority,
  channelSpineAuthorityColumns,
  parseChannelSpineWorkspaceAuthority,
} from "./channel-spine-authority.service.js";

/**
 * A scalar subquery giving the earliest time a workspace's queue has work,
 * NULL when it has none. Receives the tenant schema and the company id.
 */
export type DueExpression = (
  schema: string,
  companyId: string,
) => RawBuilder<unknown>;

export interface ChannelPollingCompany {
  id: string;
  /**
   * The workspace's flags as read by this same query. Good enough to decide
   * what to look at on an idle tick; NOT an authorization gate. Dispatchers
   * read authority again immediately before they dispatch anything.
   */
  authority: ChannelSpineWorkspaceAuthority;
}

/**
 * Only neutral workspaces can have work dispatched by the channel pollers.
 * Filter once in SQL, and bring each workspace's flag row along, instead of
 * reading flags for every active workspace on every idle tick. Callers still
 * read and validate current authority before dispatch: this candidate list is
 * neither cached nor an authorization gate.
 */
export async function listChannelPollingCompanies(): Promise<
  ChannelPollingCompany[]
> {
  const rows = await db
    .selectFrom("companies as company")
    .innerJoin(
      "channel_spine_workspace_flags as flags",
      "flags.company_id",
      "company.id",
    )
    .select("company.id")
    .select(
      channelSpineAuthorityColumns.map((column) => `flags.${column}` as const),
    )
    .where("company.status", "=", "active")
    .where("flags.write_authority", "=", "neutral")
    .orderBy("company.id")
    .execute();
  return rows.map(({ id, ...flags }) => ({
    id,
    authority: parseChannelSpineWorkspaceAuthority(flags),
  }));
}

/**
 * When each workspace's queue next has work, from one statement per batch of
 * workspaces instead of one claim per workspace.
 *
 * Tenant tables live in separate schemas, so the probe is a `UNION ALL` of one
 * scalar subquery per schema, each answered from the queue's due index. It
 * returns milliseconds until the earliest pending row is due, measured against
 * `reference` - the dispatcher's own clock, which is what its claim compares
 * with - so the probe and the claim agree on what "due" means.
 *
 * A result is:
 * - `null`: nothing pending in that workspace;
 * - `<= 0`: something is due now - run the workspace's normal claim;
 * - `> 0`: the earliest pending row becomes due in that many milliseconds;
 * - `-Infinity`: the probe failed for that workspace (see below).
 *
 * The probe is a pre-filter. A row it reports may still be unclaimable (its
 * account offline, its lease held elsewhere) - the normal claim decides that.
 * If a batch fails, typically because one schema is missing a table, every
 * workspace in it is re-probed alone (logged, at most once a minute), and any workspace whose own probe fails
 * is reported due (`-Infinity`) so its dispatcher runs exactly the path it
 * ran before this probe existed, including that path's error handling.
 */
export async function probeTenantQueueDue(
  companyIds: readonly string[],
  dueExpression: DueExpression,
  reference: Date,
  batchSize = PROBE_BATCH_SIZE,
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  for (let offset = 0; offset < companyIds.length; offset += batchSize) {
    const batch = companyIds.slice(offset, offset + batchSize);
    try {
      for (const [id, due] of await probeBatch(batch, dueExpression, reference))
        result.set(id, due);
    } catch (error) {
      warnBatchFallback(error, batch.length);
      for (const id of batch) {
        try {
          const single = await probeBatch([id], dueExpression, reference);
          result.set(id, single.get(id) ?? null);
        } catch {
          result.set(id, PROBE_FAILED);
        }
      }
    }
  }
  return result;
}

/**
 * Workspaces per probe statement. Each branch locks its queue tables and their
 * indexes for the statement, so a large batch of multi-table probes can exceed
 * PostgreSQL's default lock table (`max_locks_per_transaction = 64` per
 * connection slot) on a self-hosted server. 50 keeps a three-table probe well
 * inside it while still collapsing dozens of idle workspaces into one query.
 */
export const PROBE_BATCH_SIZE = 50;

const logger = createLogger("ChannelPollingProbe");
/** At most one fallback warning per interval, so an unhealthy workspace
 * probed on every tick cannot flood the log. */
const FALLBACK_WARN_INTERVAL_MS = 60_000;
let lastFallbackWarnAt = Number.NEGATIVE_INFINITY;
let suppressedFallbacks = 0;

function warnBatchFallback(error: unknown, batchSize: number): void {
  const now = performance.now();
  if (now - lastFallbackWarnAt < FALLBACK_WARN_INTERVAL_MS) {
    suppressedFallbacks++;
    return;
  }
  lastFallbackWarnAt = now;
  logger.warn(
    { err: formatError(error), batchSize, suppressedFallbacks },
    "Channel due probe batch failed; probing its workspaces one by one",
  );
  suppressedFallbacks = 0;
}
/** A workspace whose probe failed: always treated as due. */
export const PROBE_FAILED = Number.NEGATIVE_INFINITY;

async function probeBatch(
  companyIds: readonly string[],
  dueExpression: DueExpression,
  reference: Date,
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  if (companyIds.length === 0) return result;
  const branches = companyIds.map(
    (id) =>
      sql`SELECT ${id}::uuid AS company_id, (${dueExpression(getTenantSchemaName(id), id)}) AS due_at`,
  );
  const rows = (
    await sql<{ company_id: string; due_in_ms: number | string | null }>`
      SELECT probe.company_id,
        EXTRACT(EPOCH FROM (probe.due_at - ${reference}::timestamptz)) * 1000
          AS due_in_ms
      FROM (${sql.join(branches, sql` UNION ALL `)}) AS probe`.execute(db)
  ).rows;
  for (const row of rows) {
    result.set(
      row.company_id,
      row.due_in_ms === null ? null : Number(row.due_in_ms),
    );
  }
  return result;
}

/** A tenant table reference for a probe expression. */
export function tenantTable(schema: string, table: string) {
  return sql.table(`${schema}.${table}`);
}

/**
 * Split a probe result into the workspaces to visit now (in the given order)
 * and the time until the earliest future row.
 */
export function dueWorkspaces(
  companyIds: readonly string[],
  probe: ReadonlyMap<string, number | null>,
): { due: string[]; nextDueInMs: number | null } {
  const due: string[] = [];
  let nextDueInMs: number | null = null;
  for (const id of companyIds) {
    const inMs = probe.has(id) ? probe.get(id) : 0;
    if (inMs === null || inMs === undefined) continue;
    if (inMs <= 0) due.push(id);
    else if (nextDueInMs === null || inMs < nextDueInMs) nextDueInMs = inMs;
  }
  return { due, nextDueInMs };
}

/**
 * The neutral workspaces whose queue has a row due now, in company id order,
 * plus the time until the earliest future row. Two statements per tick in
 * total, whatever the number of workspaces: the candidate list and one probe.
 */
export async function dueChannelPollingCompanies(
  include: (company: ChannelPollingCompany) => boolean,
  dueExpression: (
    schema: string,
    company: ChannelPollingCompany,
  ) => RawBuilder<unknown>,
  reference: Date,
): Promise<{ due: ChannelPollingCompany[]; nextDueInMs: number | null }> {
  const candidates = (await listChannelPollingCompanies()).filter(include);
  if (candidates.length === 0) return { due: [], nextDueInMs: null };
  const ids = candidates.map(({ id }) => id);
  const byId = new Map(candidates.map((company) => [company.id, company]));
  const probe = await probeTenantQueueDue(
    ids,
    (schema, id) =>
      dueExpression(schema, byId.get(id) as ChannelPollingCompany),
    reference,
  );
  const { due, nextDueInMs } = dueWorkspaces(ids, probe);
  const dueIds = new Set(due);
  return {
    due: candidates.filter(({ id }) => dueIds.has(id)),
    nextDueInMs,
  };
}

/** A provider list as a `text[]` parameter; empty matches nothing, as `IN ()` would. */
export function providerArray(providers: readonly string[]) {
  return sql`${[...providers]}::text[]`;
}
