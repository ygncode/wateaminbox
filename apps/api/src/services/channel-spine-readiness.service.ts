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
 * The answer is not cached. Idle polling passes never reach this check (the
 * due probe skips workspaces with nothing to do), so a cache would save no idle
 * work, and it could outlive an index dropped or left invalid out of band - or
 * a schema recreated by another replica. Some writes rely on these unique
 * indexes through plain INSERTs (a duplicate raises 23505), not ON CONFLICT, so
 * a stale "ready" could let duplicates through silently.
 */
export async function isChannelSpineTenantReady(
  tenantDb: Kysely<TenantDatabase> | Transaction<TenantDatabase>,
  companyId: string,
): Promise<boolean> {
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
    return (
      result.rows.length === requiredSuffixes.length &&
      result.rows.every(({ valid }) => valid)
    );
  } catch {
    return false;
  }
}
