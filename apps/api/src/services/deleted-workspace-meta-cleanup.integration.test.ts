import { expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import { env } from "../lib/env.js";
import { storeChannelCredential } from "./channel-credential.service.js";
import { runDeletedWorkspaceMetaCleanupCycle } from "./deleted-workspace-meta-cleanup.service.js";
import {
  clearTenantConnection,
  createTenantSchema,
  getSchemaName,
  getTenantConnection,
} from "./tenant.service.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

/**
 * This process has no Meta app configured. The rest of the cleanup is tested
 * with one, in `routes/channel-meta-reliability.integration.test.ts`.
 */
integration(
  "a token stored before Meta was switched off is still erased, without calling anyone",
  async () => {
    expect(env.META_APP_ID).toBeFalsy();
    const companyId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const schemaName = getSchemaName(companyId);
    const realFetch = globalThis.fetch;
    let requests = 0;
    try {
      await db
        .insertInto("companies")
        .values({
          id: companyId,
          name: "Meta off",
          schema_name: schemaName,
          status: "deleted",
        })
        .execute();
      await createTenantSchema(companyId);
      const tenantDb = getTenantConnection(companyId);
      await tenantDb
        .insertInto("channel_accounts")
        .values({
          id: accountId,
          channel: "whatsapp",
          provider: "meta_cloud",
          display_name: "Number",
          external_account_id: accountId,
          external_scope_id: "test",
          status: "connected",
          provider_status: null,
          capabilities_revision: "test",
          provider_metadata: {},
          legacy_whatsapp_connection_id: null,
          connected_by: null,
          connected_at: new Date(),
          last_sync_at: null,
          archived_at: null,
        })
        .execute();
      await storeChannelCredential(
        tenantDb,
        companyId,
        accountId,
        "meta_access_token",
        "not-a-real-token",
      );
      await db
        .insertInto("channel_external_bindings")
        .values({
          provider: "meta_cloud",
          channel: "whatsapp",
          external_account_id: accountId,
          subscription_key: null,
          company_id: companyId,
          channel_account_id: accountId,
          state: "active",
          released_at: null,
        })
        .execute();

      globalThis.fetch = (async () => {
        requests += 1;
        throw new Error("unexpected request");
      }) as unknown as typeof fetch;
      await runDeletedWorkspaceMetaCleanupCycle();

      const binding = await db
        .selectFrom("channel_external_bindings")
        .select("state")
        .where("company_id", "=", companyId)
        .executeTakeFirstOrThrow();
      expect(binding.state).toBe("released");
      expect(
        await tenantDb
          .selectFrom("channel_account_credentials")
          .select("channel_account_id")
          .execute(),
      ).toHaveLength(0);
      expect(requests).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      await clearTenantConnection(companyId);
      await sql
        .raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
        .execute(db);
      await db.deleteFrom("companies").where("id", "=", companyId).execute();
    }
  },
  60_000,
);
