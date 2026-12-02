import { LINE_PERSONAL_PROVIDER } from "@wateaminbox/adapter-line-personal";
import { db, type TenantDatabase } from "@wateaminbox/database";
import { Hono } from "hono";
import type { Kysely } from "kysely";
import { sql, type Transaction } from "kysely";
import { z } from "zod";
import { conflict, forbidden, notFound } from "../lib/errors.js";
import { createLogger, formatError } from "../lib/logger.js";
import { successData } from "../lib/response.js";
import { zValidator } from "../lib/validator.js";
import { authMiddleware } from "../middleware/auth.js";
import { getRouteContext } from "../middleware/context.js";
import { tenantMiddleware } from "../middleware/tenant.js";
import { createAuditLog, getClientIp } from "../services/audit.service.js";
import { canStoreChannelCredentials } from "../services/channel-credential.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "../services/channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "../services/channel-spine-readiness.service.js";
import { countUsedConnectionSlots } from "../services/connection-quota.service.js";
import {
  linePersonalIsConfigured,
  startLineSession,
  stopLineSession,
} from "../services/line-session.service.js";
import { getMaxConnections } from "../services/whatsapp/connection.js";

const logger = createLogger("LinePersonalAccounts");

/**
 * Personal LINE accounts: connect, follow the login, disconnect.
 *
 * A separate router from the channel-account routes because nothing here is
 * shared: LINE issues a QR to a live connection instead of accepting a pasted
 * credential, so the flow is create-account, poll-for-progress, and there is
 * no webhook to register, inspect or repair.
 */
export const linePersonalAccountRoutes = new Hono();
linePersonalAccountRoutes.use("/*", authMiddleware);
linePersonalAccountRoutes.use("/*", tenantMiddleware());

/**
 * Everything this route needs to be allowed to run at all.
 *
 * Fails closed for the same reasons Telegram does - workspace flags, storage
 * readiness, an encryption key - plus the deployment switch, because this
 * provider speaks a protocol LINE does not permit third-party inboxes to use.
 */
async function connectPreconditions(
  tenantDb: Kysely<TenantDatabase>,
  companyId: string,
): Promise<{ ok: true } | { ok: false; status: 404 | 503; error: string }> {
  if (!linePersonalIsConfigured()) {
    return {
      ok: false,
      status: 404,
      error: "Personal LINE accounts are not enabled on this server",
    };
  }
  const authority = await getChannelSpineWorkspaceAuthority(companyId);
  if (
    authority.writeAuthority !== "neutral" ||
    !isChannelProviderEnabled(authority, LINE_PERSONAL_PROVIDER)
  ) {
    return {
      ok: false,
      status: 404,
      error: "Personal LINE is not enabled for this workspace",
    };
  }
  if (!(await isChannelSpineTenantReady(tenantDb, companyId))) {
    return {
      ok: false,
      status: 503,
      error: "Channel storage indexes are not ready",
    };
  }
  if (!canStoreChannelCredentials()) {
    return {
      ok: false,
      status: 503,
      error: "This server has no channel credential encryption key configured",
    };
  }
  return { ok: true };
}

const connectLineSchema = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
});

/**
 * POST /line-personal - create the account and start a QR login.
 *
 * The account row comes first, because the QR is issued to a session that
 * belongs to it: the login prompt is written onto that row so any replica can
 * answer the browser, whichever replica happens to hold the connection.
 */
linePersonalAccountRoutes.post(
  "/line-personal",
  zValidator("json", connectLineSchema),
  async (c) => {
    const { tenantDb, companyId, role, user } = getRouteContext(c);
    if (role === "member") return forbidden(c);
    const preconditions = await connectPreconditions(tenantDb, companyId);
    if (!preconditions.ok) {
      return c.json({ error: preconditions.error }, preconditions.status);
    }
    const { displayName } = c.req.valid("json");

    const company = await db
      .selectFrom("companies")
      .select("schema_name")
      .where("id", "=", companyId)
      .executeTakeFirstOrThrow();
    // One account per LINE login, whatever state it is in. A second row for
    // the same phone is a second device registration, which is exactly what
    // gets an account flagged - and it also splits one conversation history
    // across two accounts. So an existing account is reused: a paused or
    // signed-out one is simply put back into a fresh login attempt.
    const existing = await tenantDb
      .selectFrom("channel_accounts")
      .select(["id", "status", "display_name"])
      .where("provider", "=", LINE_PERSONAL_PROVIDER)
      .where("archived_at", "is", null)
      .orderBy("created_at", "asc")
      .executeTakeFirst();
    if (existing?.status === "connected") {
      return conflict(c, "This LINE account is already connected");
    }
    if (existing?.status === "connecting") {
      return conflict(c, "A LINE login is already in progress");
    }

    const accountId = existing?.id ?? crypto.randomUUID();
    const recorded = await db.transaction().execute(async (trx) => {
      const tenant = trx.withSchema(
        company.schema_name,
      ) as unknown as Transaction<TenantDatabase>;
      // Same company-scoped lock as every other connect path, so a LINE login
      // cannot slip past the plan's connection ceiling while a WhatsApp spawn
      // is counting it.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}, 0))`.execute(
        trx,
      );
      if (existing) {
        // It already holds a connection slot; only a genuinely new account is
        // counted against the plan.
        await tenant
          .updateTable("channel_accounts")
          .set({
            display_name: displayName ?? existing.display_name,
            status: "connecting",
            provider_status: "login_pending",
            provider_metadata: sql`provider_metadata - 'lineLogin'`,
            connected_at: null,
            updated_at: new Date(),
          })
          .where("id", "=", accountId)
          .execute();
        return null;
      }
      const max = await getMaxConnections(companyId);
      const used = await countUsedConnectionSlots(tenant);
      if (used >= max) return { used, max };
      await tenant
        .insertInto("channel_accounts")
        .values({
          id: accountId,
          channel: "line",
          provider: LINE_PERSONAL_PROVIDER,
          display_name: displayName ?? null,
          external_account_id: null,
          external_scope_id: "line-personal",
          status: "connecting",
          provider_status: "login_pending",
          capabilities_revision: "line-personal:v1",
          provider_metadata: {},
          legacy_whatsapp_connection_id: null,
          connected_by: user.id,
          connected_at: null,
          last_sync_at: null,
          archived_at: null,
        })
        .execute();
      return null;
    });
    if (recorded) {
      return c.json(
        {
          error: "Connection limit reached for this plan",
          code: "MAX_CONNECTIONS_EXCEEDED",
          used: recorded.used,
          max: recorded.max,
        },
        402,
      );
    }

    const started = await startLineSession(
      { companyId, channelAccountId: accountId },
      { login: "qr" },
    );
    if (!started.started) {
      await tenantDb
        .updateTable("channel_accounts")
        .set({
          status: "error",
          provider_status: "session_unavailable",
          updated_at: new Date(),
        })
        .where("id", "=", accountId)
        .execute();
      return c.json(
        {
          error:
            started.reason === "lease_held_elsewhere"
              ? "This account is already being connected by another server"
              : "Could not start a LINE login",
          accountId,
        },
        503,
      );
    }

    await createAuditLog({
      companyId,
      userId: user.id,
      action: "channel_account.connect_started",
      entityType: "channel_account",
      entityId: accountId,
      details: { provider: LINE_PERSONAL_PROVIDER },
      ipAddress: getClientIp(c),
    }).catch((error: unknown) => {
      logger.warn(
        { err: formatError(error), companyId },
        "LINE connect audit record could not be written",
      );
    });

    return successData(
      c,
      {
        id: accountId,
        channel: "line",
        provider: LINE_PERSONAL_PROVIDER,
        displayName: displayName ?? null,
        status: "connecting",
      },
      201,
    );
  },
);

interface LineLoginMetadata {
  kind?: string;
  qrUrl?: string | null;
  pincode?: string | null;
  issuedAt?: string | null;
  error?: string | null;
  code?: string | null;
}

/**
 * GET /:id/line-login - what the phone should be shown, right now.
 *
 * Read from the account row rather than from process memory: the request may
 * land on the replica that is not holding the session, and a login prompt that
 * only exists on one of them would make the dialog look broken half the time.
 */
linePersonalAccountRoutes.get("/:id/line-login", async (c) => {
  const { tenantDb } = getRouteContext(c);
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select([
      "id",
      "display_name",
      "status",
      "provider_status",
      "provider_metadata",
    ])
    .where("id", "=", c.req.param("id"))
    .where("provider", "=", LINE_PERSONAL_PROVIDER)
    .where("archived_at", "is", null)
    .executeTakeFirst();
  if (!account) return notFound(c, "LINE account");

  const login = (account.provider_metadata?.lineLogin ??
    {}) as LineLoginMetadata;
  const status =
    account.status === "connected"
      ? ("connected" as const)
      : account.status === "error"
        ? ("error" as const)
        : login.qrUrl
          ? ("qr" as const)
          : login.pincode
            ? ("pin" as const)
            : ("pending" as const);
  return successData(c, {
    status,
    // The PIN step supersedes the QR: once the phone has been scanned, the
    // code is spent and offering it again invites a second scan that fails.
    qrUrl: status === "qr" ? (login.qrUrl ?? null) : null,
    qrIssuedAt: status === "qr" ? (login.issuedAt ?? null) : null,
    pincode: status === "pin" ? (login.pincode ?? null) : null,
    error: status === "error" ? (login.error ?? null) : null,
    displayName: account.display_name,
  });
});

/**
 * POST /:id/line-login/restart - abandon this attempt and issue a fresh code.
 *
 * A QR lives for a couple of minutes; without this the only way past an
 * expired one would be to delete the account and start over.
 */
linePersonalAccountRoutes.post("/:id/line-login/restart", async (c) => {
  const { tenantDb, companyId, role } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "status"])
    .where("id", "=", c.req.param("id"))
    .where("provider", "=", LINE_PERSONAL_PROVIDER)
    .where("archived_at", "is", null)
    .executeTakeFirst();
  if (!account) return notFound(c, "LINE account");
  if (account.status === "connected") {
    return conflict(c, "This LINE account is already connected");
  }
  const preconditions = await connectPreconditions(tenantDb, companyId);
  if (!preconditions.ok) {
    return c.json({ error: preconditions.error }, preconditions.status);
  }
  // A restart abandons the device the previous attempt registered; leaving it
  // behind is how an account's device list fills with dead entries.
  await stopLineSession(companyId, account.id, { logout: true });
  await tenantDb
    .updateTable("channel_accounts")
    .set({
      status: "connecting",
      provider_status: "login_pending",
      provider_metadata: sql`provider_metadata - 'lineLogin'`,
      updated_at: new Date(),
    })
    .where("id", "=", account.id)
    .execute();
  const started = await startLineSession(
    { companyId, channelAccountId: account.id },
    { login: "qr" },
  );
  if (!started.started) {
    return c.json({ error: "Could not start a LINE login" }, 503);
  }
  return successData(c, {
    status: "pending" as const,
    qrUrl: null,
    qrIssuedAt: null,
    pincode: null,
    error: null,
    displayName: null,
  });
});
