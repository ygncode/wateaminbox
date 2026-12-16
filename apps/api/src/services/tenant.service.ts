import {
  getTenantSchemaName,
  reconcileChannelSpineConcurrentIndexes,
  reconcileTenantSchema,
  type TenantDatabase as TenantDatabaseType,
} from "@wateaminbox/database";
import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool as PgPool } from "pg";
import { env } from "../lib/env.js";
import { forgetChannelSpineTenantReadiness } from "./channel-spine-readiness.service.js";

export type TenantDatabase = TenantDatabaseType;

// Tenant handles share one bounded pool. withSchema() qualifies every table
// reference, so connections never rely on mutable per-connection search_path.
const tenantPool = new PgPool({
  connectionString: env.DATABASE_URL,
  max: env.TENANT_DB_POOL_MAX,
});
const baseTenantDb = new Kysely<TenantDatabase>({
  dialect: new PostgresDialect({ pool: tenantPool }),
});

// These are lightweight schema-scoped query builders, not independent pools.
const tenantConnections = new Map<string, Kysely<TenantDatabase>>();

export function getSchemaName(companyId: string): string {
  return getTenantSchemaName(companyId);
}

export function getTenantConnection(companyId: string): Kysely<TenantDatabase> {
  const existing = tenantConnections.get(companyId);
  if (existing) return existing;

  const connection = baseTenantDb.withSchema(
    getSchemaName(companyId),
  ) as Kysely<TenantDatabase>;
  tenantConnections.set(companyId, connection);
  return connection;
}

export async function clearTenantConnection(companyId: string): Promise<void> {
  // Do not destroy schema-scoped handles: they share the process-wide pool.
  tenantConnections.delete(companyId);
  // A schema dropped, purged or recreated must earn "ready" again.
  forgetChannelSpineTenantReadiness(companyId);
}

export async function clearAllTenantConnections(): Promise<void> {
  tenantConnections.clear();
  forgetChannelSpineTenantReadiness();
}

export async function shutdownTenantConnections(): Promise<void> {
  tenantConnections.clear();
  await baseTenantDb.destroy();
}

export async function tenantSchemaExists(companyId: string): Promise<boolean> {
  const schemaName = getSchemaName(companyId);
  const result = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.schemata
      WHERE schema_name = ${schemaName}
    )
  `.execute(baseTenantDb);

  return result.rows[0]?.exists ?? false;
}

export async function createTenantSchema(companyId: string): Promise<void> {
  const schemaName = getSchemaName(companyId);
  await sql`SELECT setup_tenant_schema(${schemaName})`.execute(baseTenantDb);
  await reconcileTenantSchema(baseTenantDb, schemaName);
  // The provider-spine uniqueness indexes use CREATE INDEX CONCURRENTLY and
  // deliberately do not live in a tenant migration. When this deployment
  // seeds neutral defaults, provisioning must build them before returning or
  // every new workspace would be flagged on but fail readiness indefinitely.
  if (env.CHANNEL_SPINE_DEFAULT_PROVIDERS.trim()) {
    await reconcileChannelSpineConcurrentIndexes(baseTenantDb, schemaName);
  }
}

export async function dropTenantSchema(companyId: string): Promise<void> {
  const schemaName = getSchemaName(companyId);
  await clearTenantConnection(companyId);
  await sql`DROP SCHEMA IF EXISTS ${sql.ref(schemaName)} CASCADE`.execute(
    baseTenantDb,
  );
}
