import {
  getTenantSchemaName,
  type TenantDatabase,
} from "@wateaminbox/database";
import type { Kysely, Transaction } from "kysely";
import { sql } from "kysely";

const requiredSuffixes = [
  "msg_external_uidx",
  "msg_idempotency_uidx",
  "mr_external_uidx",
  "ma_fetch_due_idx",
  "ca_conversation_uidx",
  "cc_conversation_uidx",
  "cs_conversation_uidx",
] as const;

/**
 * Provider enablement fails closed until every online index build completed.
 *
 * The names are the bare suffixes the index runner creates. They are unique
 * without a schema prefix because they live in the tenant schema, and a
 * prefix could not be used anyway: `tenant_<uuid>_` is 43 characters, so
 * `tenant_<uuid>_msg_idempotency_uidx` is 64 and PostgreSQL would silently
 * truncate it at 63. Looking for a prefixed name here matched nothing, which
 * held every workspace at "storage not ready" no matter how many times the
 * reconciler ran.
 *
 * The schema is derived from the workspace rather than read from
 * `current_schema()`. Tenant handles are scoped with Kysely's `withSchema()`
 * and never set a per-connection `search_path`, so `current_schema()` on one
 * is always `public` - it named the wrong schema on every call.
 *
 * The lookup is a correlated subquery rather than a chain of LEFT JOINs so
 * that the schema filter actually restricts the match. As a join condition it
 * did not: every tenant schema holds an index of the same bare name, so the
 * rows fanned out across all of them, and another workspace's index could
 * have answered for this one.
 *
 * The namespace is resolved once with `to_regnamespace()` (NULL for a missing
 * schema, so a missing schema is simply "not ready") and matched by OID. That
 * lets every lookup use `pg_class_relname_nsp_index` on both keys instead of
 * seq-scanning `pg_namespace` and fanning out over the same bare index name in
 * every tenant schema - in production this one query was more than half of all
 * tuples PostgreSQL returned while idle.
 *
 * A positive answer is cached in process (see {@link forgetChannelSpineTenantReadiness}).
 * A negative answer or an error is never cached, so a workspace whose indexes
 * are still being built is re-checked on every call.
 */
export async function isChannelSpineTenantReady(
  tenantDb: Kysely<TenantDatabase> | Transaction<TenantDatabase>,
  companyId: string,
): Promise<boolean> {
  const cachedAt = readyCache.get(companyId);
  if (cachedAt !== undefined) {
    if (now() - cachedAt < READY_CACHE_TTL_MS) return true;
    readyCache.delete(companyId);
  }
  const schemaName = getTenantSchemaName(companyId);
  try {
    const result = await sql<{ suffix: string; valid: boolean }>`
      SELECT suffixes.suffix,
        COALESCE((
          SELECT index_record.indisvalid
          FROM pg_class AS relation
          JOIN pg_index AS index_record
            ON index_record.indexrelid = relation.oid
          WHERE relation.relnamespace = to_regnamespace(${schemaName})
            AND relation.relname = suffixes.suffix
        ), false) AS valid
      FROM unnest(${requiredSuffixes}::text[]) AS suffixes(suffix)
    `.execute(tenantDb);
    const ready =
      result.rows.length === requiredSuffixes.length &&
      result.rows.every(({ valid }) => valid);
    if (ready) readyCache.set(companyId, now());
    return ready;
  } catch {
    return false;
  }
}

/**
 * Positive readiness answers, by workspace, with the time they were observed.
 *
 * The application never invalidates one of these indexes: the concurrent
 * index runner only drops an index that is already invalid, and nothing else
 * in the code base drops or rebuilds them. The ways a cached "ready" can go
 * stale are a tenant schema dropped and recreated - `dropTenantSchema` and
 * every test fixture go through `clearTenantConnection`, which forgets the
 * entry - and an operator dropping an index by hand. The TTL bounds that last
 * case, and the unique indexes it would remove are the ones writes depend on
 * (ON CONFLICT targets), so such writes fail rather than silently duplicate.
 */
const readyCache = new Map<string, number>();
const READY_CACHE_TTL_MS = 5 * 60_000;
const now = () => performance.now();

/** Forget a cached positive readiness answer (schema dropped, purged or recreated). */
export function forgetChannelSpineTenantReadiness(companyId?: string): void {
  if (companyId === undefined) readyCache.clear();
  else readyCache.delete(companyId);
}
