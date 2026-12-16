/**
 * Seeds the disposable benchmark database with a production-shaped idle
 * fixture, using the code of the API revision under test (BENCH_API_ROOT):
 *
 * - `WORKSPACES` active companies (default 53) + `DELETED` deleted ones (4),
 *   each active one provisioned with `createTenantSchema` and a
 *   `channel_spine_workspace_flags` row (write_authority = neutral, dual
 *   write/shadow/reads on, providers = the production set);
 * - the concurrent channel-spine tenant indexes built with the repository's
 *   index runner, and `isChannelSpineTenantReady` verified true everywhere;
 * - in `ACCOUNT_WORKSPACES` workspaces (default 8): a connected linked-device
 *   WhatsApp connection with contacts and history, bridged onto the spine with
 *   the real backfill, plus a connected external-gateway (LINE) account with a
 *   group and a direct conversation carrying a few messages;
 * - every queue (outbox, inbox, attachments, schedules, alerts) left empty and
 *   every avatar freshly fetched, so the API sits in its idle steady state.
 *
 * It connects only to DATABASE_URL, which run.ts points at its own container.
 */
import path from "node:path";

const apiRoot = process.env.BENCH_API_ROOT;
if (!apiRoot) throw new Error("BENCH_API_ROOT is required");
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!/@127\.0\.0\.1:\d+\//.test(databaseUrl)) {
  throw new Error("Refusing to seed anything but a loopback database");
}

const WORKSPACES = Number(process.env.BENCH_WORKSPACES ?? 53);
const DELETED = Number(process.env.BENCH_DELETED_WORKSPACES ?? 4);
const ACCOUNT_WORKSPACES = Number(process.env.BENCH_ACCOUNT_WORKSPACES ?? 8);
const WA_MESSAGES = Number(process.env.BENCH_WA_MESSAGES ?? 40);
const LINE_MESSAGES = Number(process.env.BENCH_LINE_MESSAGES ?? 10);
const PROVIDERS = (
  process.env.BENCH_PROVIDERS ??
  "telegram_bot,whatsapp_linked_device,external_gateway"
)
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean);

const apiDir = path.join(apiRoot, "apps/api");
const resolve = (specifier: string) => Bun.resolveSync(specifier, apiDir);
const database = await import(resolve("@wateaminbox/database"));
const { sql } = await import(resolve("kysely"));
const tenant = await import(
  path.join(apiDir, "src/services/tenant.service.ts")
);
const readiness = await import(
  path.join(apiDir, "src/services/channel-spine-readiness.service.ts")
);
const backfill = await import(
  path.join(
    apiDir,
    "src/channel-spine/providers/whatsapp-linked-device/backfill.ts",
  )
);
const { db, getTenantSchemaName, reconcileChannelSpineConcurrentIndexes } =
  database;

/** Deterministic UUIDs keep runs comparable (same schema names and order). */
function uuid(kind: number, index: number): string {
  const k = kind.toString(16).padStart(4, "0");
  const i = index.toString(16).padStart(12, "0");
  return `00000000-${k}-4000-8000-${i}`;
}

const ownerId = uuid(1, 1);
const revision = "idle-cpu-bench";
const started = performance.now();

await db
  .insertInto("users")
  .values({
    id: ownerId,
    email: "idle-cpu-bench@example.invalid",
    password_hash: "bench-only-not-a-hash",
    name: "Bench owner",
  })
  .execute();

const active = Array.from({ length: WORKSPACES }, (_, i) => uuid(2, i + 1));
const deleted = Array.from({ length: DELETED }, (_, i) => uuid(3, i + 1));
await db
  .insertInto("companies")
  .values([
    ...active.map((id, i) => ({
      id,
      name: `Bench workspace ${i + 1}`,
      schema_name: getTenantSchemaName(id),
      status: "active" as const,
    })),
    ...deleted.map((id, i) => ({
      id,
      name: `Deleted bench workspace ${i + 1}`,
      schema_name: getTenantSchemaName(id),
      status: "deleted" as const,
    })),
  ])
  .execute();
await db
  .insertInto("company_members")
  .values(
    active.map((id) => ({ user_id: ownerId, company_id: id, role: "owner" })),
  )
  .execute();
await db
  .insertInto("channel_spine_workspace_flags")
  .values(
    active.map((id) => ({
      company_id: id,
      dual_write_enabled: true,
      dual_write_revision: revision,
      shadow_normalization_enabled: true,
      shadow_normalization_revision: revision,
      neutral_reads_enabled: true,
      neutral_read_revision: revision,
      write_authority: "neutral" as const,
      write_authority_revision: revision,
      enabled_providers: sql`${PROVIDERS}::text[]`,
      provider_enable_revision: revision,
      revision: "1",
      created_by: ownerId,
      updated_by: ownerId,
    })),
  )
  .execute();

for (const id of active) {
  await tenant.createTenantSchema(id);
}
console.log(
  `tenant schemas: ${active.length} (${Math.round(performance.now() - started)} ms)`,
);

// The index runner, exactly as reconcile-channel-spine-indexes.ts --apply does.
let blocked = 0;
for (const id of active) {
  for (const result of await reconcileChannelSpineConcurrentIndexes(
    db,
    getTenantSchemaName(id),
  )) {
    if (result.status === "blocked") blocked++;
  }
}
if (blocked) throw new Error(`index runner blocked on ${blocked} index(es)`);

let messages = 0;
for (let w = 0; w < Math.min(ACCOUNT_WORKSPACES, active.length); w++) {
  const companyId = active[w];
  const tenantDb = tenant.getTenantConnection(companyId);
  const connectionId = uuid(4, w + 1);
  const phone = `6012${String(1000000 + w)}`;
  await tenantDb
    .insertInto("whatsapp_connections")
    .values({
      id: connectionId,
      name: `Bench phone ${w + 1}`,
      phone_number: phone,
      jid: `${phone}@s.whatsapp.net`,
      status: "connected",
      connected_at: new Date(),
    })
    .execute();
  await tenantDb
    .insertInto("whatsapp_connection_sessions")
    .values({
      whatsapp_connection_id: connectionId,
      status: "connected",
      connected_at: new Date(),
    })
    .execute();
  const contactIds = Array.from({ length: 5 }, (_, c) =>
    uuid(5, w * 100 + c + 1),
  );
  await tenantDb
    .insertInto("contacts")
    .values(
      contactIds.map((id, c) => ({
        id,
        whatsapp_connection_id: connectionId,
        jid: `6019${w}${String(100000 + c)}@s.whatsapp.net`,
        phone_number: `6019${w}${String(100000 + c)}`,
        push_name: `Contact ${c + 1}`,
      })),
    )
    .execute();
  const base = Date.parse("2026-12-01T00:00:00Z");
  await tenantDb
    .insertInto("messages")
    .values(
      Array.from({ length: WA_MESSAGES }, (_, m) => ({
        whatsapp_connection_id: connectionId,
        contact_id: contactIds[m % contactIds.length],
        message_id: `BENCH${w}M${m}`,
        from_me: m % 3 === 0,
        message_type: "text",
        content: `bench message ${m}`,
        status: "read",
        timestamp: new Date(base + (w * 1000 + m) * 60_000),
      })),
    )
    .execute();
  messages += WA_MESSAGES;
  const result = await backfill.backfillLinkedDeviceTenant(
    tenantDb,
    companyId,
    250,
  );
  if (result.blockedRows > 0) {
    throw new Error(
      `backfill blocked ${result.blockedRows} row(s) in ${companyId}`,
    );
  }

  // Second account: a connected LINE external-gateway account.
  const lineAccountId = uuid(6, w + 1);
  await tenantDb
    .insertInto("channel_accounts")
    .values({
      id: lineAccountId,
      channel: "line",
      provider: "external_gateway",
      display_name: `Bench LINE ${w + 1}`,
      external_account_id: `line-bench-${w + 1}`,
      external_scope_id: "line",
      status: "connected",
      connected_at: new Date(),
    })
    .execute();
  const groupId = uuid(7, w * 10 + 1);
  const directId = uuid(7, w * 10 + 2);
  await tenantDb
    .insertInto("conversations")
    .values([
      {
        id: groupId,
        channel_account_id: lineAccountId,
        external_thread_id: `line-group-${w}`,
        client_thread_key: `line:line-group-${w}:root`,
        kind: "group",
        subject: "Bench group",
      },
      {
        id: directId,
        channel_account_id: lineAccountId,
        external_thread_id: `line-user-${w}`,
        client_thread_key: `line:line-user-${w}:root`,
        kind: "direct",
      },
    ])
    .execute();
  await tenantDb
    .insertInto("messages")
    .values(
      Array.from({ length: LINE_MESSAGES }, (_, m) => ({
        whatsapp_connection_id: null,
        contact_id: null,
        channel_account_id: lineAccountId,
        conversation_id: m % 2 ? groupId : directId,
        message_id: null,
        from_me: false,
        message_type: "text",
        content: `bench line message ${m}`,
        timestamp: new Date(base + (w * 1000 + m) * 60_000),
      })),
    )
    .execute();
  messages += LINE_MESSAGES;
  // Steady state: every avatar was fetched recently, so the 60 s avatar sweep
  // claims nothing (production's TTL is 24 h).
  await sql`UPDATE ${sql.table(`${getTenantSchemaName(companyId)}.conversations`)}
    SET avatar_fetched_at = now()`.execute(tenantDb);
  await sql`UPDATE ${sql.table(`${getTenantSchemaName(companyId)}.contact_endpoints`)}
    SET avatar_fetched_at = now()`.execute(tenantDb);
}

let notReady = 0;
for (const id of active) {
  if (
    !(await readiness.isChannelSpineTenantReady(
      tenant.getTenantConnection(id),
      id,
    ))
  ) {
    notReady++;
  }
}
if (notReady)
  throw new Error(`${notReady} workspace(s) are not channel-spine ready`);

await sql`VACUUM ANALYZE`.execute(db);
console.log(
  JSON.stringify({
    seeded: true,
    activeWorkspaces: active.length,
    deletedWorkspaces: deleted.length,
    accountWorkspaces: Math.min(ACCOUNT_WORKSPACES, active.length),
    messages,
    providers: PROVIDERS,
    allReady: true,
    ms: Math.round(performance.now() - started),
  }),
);
await tenant.shutdownTenantConnections();
await db.destroy();
process.exit(0);
