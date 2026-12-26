import { randomBytes } from "node:crypto";
import {
  configureTelegramWebhook,
  getTelegramBotIdentity,
  removeTelegramWebhook,
} from "@wateaminbox/adapter-telegram";
import { db, type TenantDatabase } from "@wateaminbox/database";
import {
  type Channel,
  type ChannelProvider,
  isChannel,
  isChannelProvider,
} from "@wateaminbox/shared";
import { type Context, Hono } from "hono";
import { sql, type Transaction } from "kysely";
import { z } from "zod";
import { resolveAdapterCapabilities } from "../channel-spine/application/adapter-registry.js";
import { channelGateways } from "../channel-spine/providers/external-gateway/gateways.js";
import { metaChannelModules } from "../channel-spine/providers/meta/modules.js";
import { channelAdapterRegistry } from "../channel-spine/registry.js";
import { channelIngressBaseUrl } from "../lib/channel-ingress-url.js";
import { conflict, forbidden, notFound } from "../lib/errors.js";
import { createLogger, formatError } from "../lib/logger.js";
import { successData } from "../lib/response.js";
import { zValidator } from "../lib/validator.js";
import { authMiddleware } from "../middleware/auth.js";
import { getRouteContext } from "../middleware/context.js";
import { tenantMiddleware } from "../middleware/tenant.js";
import { createAuditLog, getClientIp } from "../services/audit.service.js";
import {
  ChannelAccountNotArchivedError,
  purgeArchivedChannelAccount,
} from "../services/channel-account-purge.service.js";
import {
  ChannelCredentialKeyError,
  canStoreChannelCredentials,
  readChannelCredential,
  storeChannelCredential,
} from "../services/channel-credential.service.js";
import {
  addGatewayContact,
  ChannelGatewayError,
  gatewayUnavailable,
  pauseGatewayAccount,
  removeGatewayAccount,
  resumeGatewayAccount,
} from "../services/channel-gateway.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "../services/channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "../services/channel-spine-readiness.service.js";
import { countUsedConnectionSlots } from "../services/connection-quota.service.js";
import {
  addMetaContact,
  META_PROVIDER,
  metaUnavailable,
  pauseMetaAccount,
  removeMetaAccount,
  resumeMetaAccount,
} from "../services/meta-account.service.js";
import { getMaxConnections } from "../services/whatsapp/connection.js";
import {
  ChannelTemplateError,
  listAccountTemplates,
} from "../services/whatsapp-template.service.js";
import { metaAccountError } from "./channel-meta.js";

const logger = createLogger("ChannelAccounts");

function gatewayError(c: Context, error: unknown): Response {
  if (error instanceof ChannelGatewayError) {
    return c.json(
      {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...error.details,
      },
      error.status,
    );
  }
  throw error;
}

export const channelAccountRoutes = new Hono();
channelAccountRoutes.use("/*", authMiddleware);
channelAccountRoutes.use("/*", tenantMiddleware());

channelAccountRoutes.get("/", async (c) => {
  const { tenantDb, companyId } = getRouteContext(c);
  if (
    !(await getChannelSpineWorkspaceAuthority(companyId)).neutralReadsEnabled
  ) {
    return notFound(c, "Channel accounts are not enabled for this workspace");
  }
  const accounts = await tenantDb
    .selectFrom("channel_accounts")
    .select([
      "id",
      "channel",
      "provider",
      "display_name",
      "external_account_id",
      "status",
      "provider_status",
      "provider_metadata",
      "connected_at",
      "last_sync_at",
      "created_at",
      "updated_at",
      "archived_at",
    ])
    // Archived accounts are listed too. Hiding them removed the account from
    // the connections page while its conversations stayed in the inbox, so a
    // disconnected Telegram bot left threads behind that nothing could clean
    // up - the operator could see the mess and had no way to reach it.
    // A linked-device WhatsApp account is a projection of a row in
    // `whatsapp_connections`, created by dual write and the backfill so the
    // spine has something to hang conversations off. The connections API
    // already returns the same account, so listing it here too made every
    // WhatsApp number appear twice in the inbox picker, the connections page,
    // and the broadcast wizard - as two identical entries with no way to tell
    // which was which. The spine's copy is the internal one, so it is the one
    // that stays hidden.
    .where("legacy_whatsapp_connection_id", "is", null)
    .orderBy("created_at", "asc")
    .execute();
  return successData(
    c,
    accounts.map((account) => ({
      id: account.id,
      channel: account.channel,
      provider: account.provider,
      displayName: account.display_name,
      externalAccountId: account.external_account_id,
      status: account.status,
      providerStatus: account.provider_status,
      // A bot with privacy mode on receives no ordinary group messages, so
      // its group inbox stays empty with nothing on screen to explain why.
      canReadAllGroupMessages:
        account.provider_metadata?.canReadAllGroupMessages === true,
      // The handle the provider knows this account by. It is what an operator
      // recognises and what a customer sees; the numeric account id is an
      // internal detail that happened to be the only thing on screen.
      username:
        typeof account.provider_metadata?.username === "string"
          ? account.provider_metadata.username
          : null,
      // What the account is reached at when that is not a handle: the phone
      // number of a WhatsApp Business account, say.
      displayAddress:
        typeof account.provider_metadata?.displayAddress === "string"
          ? account.provider_metadata.displayAddress
          : null,
      connectedAt: account.connected_at,
      lastSyncAt: account.last_sync_at,
      createdAt: account.created_at,
      updatedAt: account.updated_at,
      // Set once the account has been disconnected. Its threads survive until
      // the account is purged, so the operator needs to see it to clean up.
      archivedAt: account.archived_at,
    })),
  );
});

/**
 * What this workspace may connect right now, and why not when it may not.
 *
 * The picker in Settings needs this before a user commits to a provider: a
 * grid that offers Telegram and then fails at submit reads as a broken
 * product. Availability is derived from the same authority the connect route
 * enforces, so the two can never disagree, and it fails closed - an
 * unreadable or missing flag row reports every provider as unavailable.
 */
channelAccountRoutes.get("/providers", async (c) => {
  const { tenantDb, companyId } = getRouteContext(c);
  const authority = await getChannelSpineWorkspaceAuthority(companyId);
  const neutralWrites = authority.writeAuthority === "neutral";
  const storageReady = neutralWrites
    ? await isChannelSpineTenantReady(tenantDb, companyId)
    : false;
  // A provider that keeps a secret cannot be connected by a process that
  // cannot encrypt one, however the workspace is flagged.
  const canStoreSecrets = canStoreChannelCredentials();
  const providers: {
    channel: Channel;
    provider: ChannelProvider;
    available: boolean;
    unavailableReason: string | null;
  }[] = [
    {
      channel: "whatsapp",
      provider: "whatsapp_linked_device",
      // Linked device predates the spine and is connected through its own
      // QR pairing flow, which does not depend on any channel-spine flag.
      available: true,
      unavailableReason: null,
    },
    {
      channel: "telegram",
      provider: "telegram_bot",
      available:
        neutralWrites &&
        isChannelProviderEnabled(authority, "telegram_bot") &&
        storageReady &&
        canStoreSecrets,
      unavailableReason: !neutralWrites
        ? "Telegram is not available for this workspace yet"
        : !isChannelProviderEnabled(authority, "telegram_bot")
          ? "Telegram Bot is not enabled for this workspace"
          : !storageReady
            ? "Channel storage indexes are not ready"
            : !canStoreSecrets
              ? "This server has no channel credential encryption key configured"
              : null,
    },
  ];
  // One entry per gateway this deployment runs. A deployment that runs none
  // lists none, so the picker never offers a channel nothing can serve.
  if (channelGateways.size > 0) {
    const unavailable = await gatewayUnavailable(tenantDb, companyId);
    for (const gateway of channelGateways.values()) {
      providers.push({
        channel: gateway.config.channel,
        provider: "external_gateway",
        available: unavailable === null,
        unavailableReason: unavailable?.message ?? null,
      });
    }
  }
  // One entry per Meta channel, and only for a workspace that has been given
  // the Meta provider. Everyone else gets no entry at all, so their picker
  // keeps the channel on its roadmap line: a deployment that enables Meta
  // for chosen workspaces must not show the rest a tile they cannot use, and
  // one without a Meta app has nothing to offer anybody. A workspace that
  // has the provider but cannot use it yet is still told why.
  if (
    metaChannelModules.size > 0 &&
    neutralWrites &&
    isChannelProviderEnabled(authority, META_PROVIDER)
  ) {
    const unavailable = await metaUnavailable(tenantDb, companyId);
    for (const module of metaChannelModules.values()) {
      providers.push({
        channel: module.channel,
        provider: META_PROVIDER,
        available: unavailable === null,
        unavailableReason: unavailable?.message ?? null,
      });
    }
  }
  return successData(c, providers);
});

const connectTelegramSchema = z.object({
  botToken: z.string().regex(/^\d{5,16}:[A-Za-z0-9_-]{30,128}$/),
  displayName: z.string().trim().min(1).max(100).optional(),
});

channelAccountRoutes.post(
  "/telegram-bot",
  zValidator("json", connectTelegramSchema),
  async (c) => {
    const { tenantDb, companyId, role, user } = getRouteContext(c);
    if (role === "member") return forbidden(c);
    const authority = await getChannelSpineWorkspaceAuthority(companyId);
    if (
      authority.writeAuthority !== "neutral" ||
      !isChannelProviderEnabled(authority, "telegram_bot")
    ) {
      return notFound(c, "Telegram Bot is not enabled for this workspace");
    }
    if (!(await isChannelSpineTenantReady(tenantDb, companyId))) {
      return c.json({ error: "Channel storage indexes are not ready" }, 503);
    }
    // Checked before Telegram is contacted, so a misconfigured server never
    // registers a webhook it could not have stored the secret for.
    if (!canStoreChannelCredentials()) {
      return c.json(
        {
          error:
            "This server has no channel credential encryption key configured",
        },
        503,
      );
    }
    const { botToken, displayName } = c.req.valid("json");
    let identity;
    try {
      identity = await getTelegramBotIdentity(botToken);
    } catch {
      return c.json({ error: "Telegram rejected the bot credential" }, 400);
    }

    const existingAccount = await tenantDb
      .selectFrom("channel_accounts")
      .select(["id", "status"])
      .where("channel", "=", "telegram")
      .where("provider", "=", "telegram_bot")
      .where("external_scope_id", "=", "telegram-bot")
      .where("external_account_id", "=", String(identity.id))
      .where("archived_at", "is", null)
      .executeTakeFirst();
    if (existingAccount?.status === "connected") {
      return c.json({ error: "Telegram bot is already connected" }, 409);
    }

    const company = await db
      .selectFrom("companies")
      .select("schema_name")
      .where("id", "=", companyId)
      .executeTakeFirstOrThrow();
    const accountId = existingAccount?.id ?? crypto.randomUUID();
    const routeKey = randomBytes(32).toString("base64url");
    const webhookSecret = randomBytes(32).toString("base64url");
    const routeHash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(routeKey),
    );
    const limitReached = await db.transaction().execute(async (trx) => {
      const tenant = trx.withSchema(
        company.schema_name,
      ) as unknown as Transaction<TenantDatabase>;
      // The plan sells connection slots, not WhatsApp slots. Reusing the same
      // ceiling here keeps a workspace from adding channel accounts outside
      // the plan it pays for. Reconnecting an account that already exists does
      // not consume a new slot, so only a genuinely new account is counted.
      //
      // The count and the insert must be one step: checked outside this
      // transaction, two concurrent connects both saw the same count and both
      // inserted (#379). spawnConnection takes this same company-scoped lock,
      // so a Telegram connect also serializes against a WhatsApp spawn.
      if (!existingAccount) {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}, 0))`.execute(
          trx,
        );
        const max = await getMaxConnections(companyId);
        const used = await countUsedConnectionSlots(tenant);
        if (used >= max) return { used, max };
      }
      if (existingAccount) {
        await trx
          .updateTable("channel_ingress_routes")
          .set({
            state: "revoked",
            revoked_at: new Date(),
            updated_at: new Date(),
          })
          .where("company_id", "=", companyId)
          .where("channel_account_id", "=", accountId)
          .where("state", "!=", "revoked")
          .execute();
        await tenant
          .updateTable("channel_accounts")
          .set({
            display_name: displayName ?? identity.first_name,
            status: "connecting",
            provider_status: null,
            provider_metadata: {
              ...(identity.username ? { username: identity.username } : {}),
              canReadAllGroupMessages:
                identity.can_read_all_group_messages === true,
            },
            updated_at: new Date(),
          })
          .where("id", "=", accountId)
          .execute();
      } else {
        await tenant
          .insertInto("channel_accounts")
          .values({
            id: accountId,
            channel: "telegram",
            provider: "telegram_bot",
            display_name: displayName ?? identity.first_name,
            external_account_id: String(identity.id),
            external_scope_id: "telegram-bot",
            status: "connecting",
            provider_status: null,
            capabilities_revision: "telegram-bot:v1",
            provider_metadata: {
              ...(identity.username ? { username: identity.username } : {}),
              // Recorded at connect so the UI can tell the operator their
              // group inbox will stay empty until privacy mode is off.
              canReadAllGroupMessages:
                identity.can_read_all_group_messages === true,
            },
            legacy_whatsapp_connection_id: null,
            connected_by: user.id,
            connected_at: null,
            last_sync_at: null,
            archived_at: null,
          })
          .execute();
      }
      await storeChannelCredential(
        tenant,
        companyId,
        accountId,
        "telegram_bot_token",
        botToken,
      );
      await storeChannelCredential(
        tenant,
        companyId,
        accountId,
        "telegram_webhook_secret",
        webhookSecret,
      );
      await trx
        .insertInto("channel_ingress_routes")
        .values({
          provider: "telegram_bot",
          route_key_hash: Buffer.from(routeHash).toString("hex"),
          company_id: companyId,
          channel_account_id: accountId,
          state: "pending",
          revoked_at: null,
        })
        .execute();
      return null;
    });
    // Returned rather than thrown so the transaction commits nothing; it
    // keeps the route's established 402 contract, which the generic
    // MaxConnectionsExceededError (a 429) would not.
    if (limitReached) {
      return c.json(
        {
          error: "Connection limit reached for this plan",
          code: "MAX_CONNECTIONS_EXCEEDED",
          used: limitReached.used,
          max: limitReached.max,
        },
        402,
      );
    }

    const webhookUrl = `${channelIngressBaseUrl()}/api/channel-ingress/telegram_bot/${routeKey}`;
    try {
      await configureTelegramWebhook(botToken, webhookUrl, webhookSecret);
    } catch {
      const tenantDb = getRouteContext(c).tenantDb;
      await tenantDb
        .updateTable("channel_accounts")
        .set({
          status: "error",
          provider_status: "webhook_configuration_failed",
        })
        .where("id", "=", accountId)
        .execute();
      return c.json(
        { error: "Telegram webhook configuration failed", accountId },
        502,
      );
    }

    await db.transaction().execute(async (trx) => {
      const tenant = trx.withSchema(
        company.schema_name,
      ) as unknown as Transaction<TenantDatabase>;
      await tenant
        .updateTable("channel_accounts")
        .set({
          status: "connected",
          connected_at: new Date(),
          updated_at: new Date(),
        })
        .where("id", "=", accountId)
        .execute();
      await trx
        .updateTable("channel_ingress_routes")
        .set({ state: "active", updated_at: new Date() })
        .where("company_id", "=", companyId)
        .where("channel_account_id", "=", accountId)
        .where("state", "=", "pending")
        .execute();
    });
    return successData(
      c,
      {
        id: accountId,
        channel: "telegram",
        provider: "telegram_bot",
        displayName: displayName ?? identity.first_name,
        username: identity.username ?? null,
        status: "connected",
      },
      201,
    );
  },
);

/**
 * Stop delivery without giving up the account.
 *
 * Unlinking erases the bot token, so the only way back is to fetch it from
 * BotFather again - too much ceremony for "mute this bot over the weekend".
 * Pausing removes the webhook and revokes the ingress route, so Telegram
 * stops sending and a leaked URL stops being honoured, while the credential
 * stays encrypted at rest and the account keeps its conversations, its slot,
 * and its name.
 *
 * Webhook-first and fail-closed, like unlink: the account is marked on its way
 * down before Telegram is asked, and a refusal puts it back rather than
 * leaving a row that claims to be paused while updates still arrive.
 */
channelAccountRoutes.post("/:id/disconnect", async (c) => {
  const { tenantDb, companyId, role, user } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "channel", "provider", "status", "archived_at"])
    .where("id", "=", c.req.param("id"))
    .executeTakeFirst();
  if (!account || account.archived_at) return notFound(c, "Channel account");
  if (account.provider === "external_gateway") {
    if (account.status === "disabled") {
      return conflict(c, "Channel account is already disconnected");
    }
    try {
      await pauseGatewayAccount(
        { tenantDb, companyId, userId: user.id },
        account,
      );
    } catch (error) {
      return gatewayError(c, error);
    }
    return c.json({ success: true });
  }
  if (account.provider === META_PROVIDER) {
    try {
      await pauseMetaAccount({ tenantDb, companyId, userId: user.id }, account);
    } catch (error) {
      return metaAccountError(c, error);
    }
    return c.json({ success: true });
  }
  if (account.provider !== "telegram_bot") {
    return c.json({ error: "Use the provider-specific disconnect flow" }, 400);
  }
  if (account.status === "disabled") {
    return conflict(c, "Channel account is already disconnected");
  }
  const botToken = await readChannelCredential(
    tenantDb,
    companyId,
    account.id,
    "telegram_bot_token",
  );
  if (!botToken)
    return c.json({ error: "Channel credential unavailable" }, 503);
  const previousStatus = account.status;
  await tenantDb
    .updateTable("channel_accounts")
    .set({ status: "disabled", provider_status: "webhook_removal_pending" })
    .where("id", "=", account.id)
    .execute();
  try {
    await removeTelegramWebhook(botToken);
  } catch {
    await tenantDb
      .updateTable("channel_accounts")
      .set({
        status: previousStatus,
        provider_status: "webhook_removal_failed",
      })
      .where("id", "=", account.id)
      .execute();
    return c.json({ error: "Telegram webhook removal failed" }, 502);
  }
  await db.transaction().execute(async (trx) => {
    const company = await trx
      .selectFrom("companies")
      .select("schema_name")
      .where("id", "=", companyId)
      .executeTakeFirstOrThrow();
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    await trx
      .updateTable("channel_ingress_routes")
      .set({ state: "revoked", revoked_at: new Date(), updated_at: new Date() })
      .where("company_id", "=", companyId)
      .where("channel_account_id", "=", account.id)
      .where("state", "!=", "revoked")
      .execute();
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "disabled",
        // Cleared, not left at the in-flight value: a paused account is at
        // rest, and a row still reading "removal pending" reads as stuck.
        provider_status: null,
        connected_at: null,
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .execute();
  });
  return c.json({ success: true });
});

/**
 * Put a paused bot back to work.
 *
 * This is the connect flow without the parts that only apply to a new
 * account: no identity call, no quota check (a paused account never released
 * its slot), no new row. What it does repeat is the rotation - the stored
 * route key is a one-way hash, so the old webhook URL cannot be rebuilt even
 * in principle, and resuming mints a fresh key and secret. Rotating is the
 * only option available and also the better one: a URL that leaked while the
 * account was paused never becomes live again.
 */
channelAccountRoutes.post("/:id/resume", async (c) => {
  const { tenantDb, companyId, role, user } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "channel", "provider", "status", "archived_at"])
    .where("id", "=", c.req.param("id"))
    .executeTakeFirst();
  if (!account || account.archived_at) return notFound(c, "Channel account");
  if (account.provider === "external_gateway") {
    if (account.status === "connected") {
      return conflict(c, "Channel account is already connected");
    }
    try {
      await resumeGatewayAccount(
        { tenantDb, companyId, userId: user.id },
        account,
      );
    } catch (error) {
      return gatewayError(c, error);
    }
    return c.json({ success: true });
  }
  if (account.provider === META_PROVIDER) {
    try {
      await resumeMetaAccount(
        { tenantDb, companyId, userId: user.id },
        account,
      );
    } catch (error) {
      return metaAccountError(c, error);
    }
    return c.json({ success: true });
  }
  if (account.provider !== "telegram_bot") {
    return c.json({ error: "Use the provider-specific connect flow" }, 400);
  }
  if (account.status === "connected") {
    return conflict(c, "Channel account is already connected");
  }
  const authority = await getChannelSpineWorkspaceAuthority(companyId);
  if (
    authority.writeAuthority !== "neutral" ||
    !isChannelProviderEnabled(authority, "telegram_bot")
  ) {
    return notFound(c, "Telegram Bot is not enabled for this workspace");
  }
  // Resuming stores a fresh webhook secret, so a server that cannot encrypt
  // one must say so before Telegram is told about a route we cannot honour.
  if (!canStoreChannelCredentials()) {
    return c.json(
      {
        error:
          "This server has no channel credential encryption key configured",
      },
      503,
    );
  }
  const botToken = await readChannelCredential(
    tenantDb,
    companyId,
    account.id,
    "telegram_bot_token",
  );
  // An account paused before the credential outlived the pause, or one whose
  // keyring has since changed, cannot be resumed - only unlinked and
  // reconnected with the token again. Say that rather than throwing.
  if (!botToken) {
    return c.json(
      {
        error:
          "The stored bot token is unavailable. Unlink this account and connect the bot again.",
      },
      409,
    );
  }

  const company = await db
    .selectFrom("companies")
    .select("schema_name")
    .where("id", "=", companyId)
    .executeTakeFirstOrThrow();
  const routeKey = randomBytes(32).toString("base64url");
  const webhookSecret = randomBytes(32).toString("base64url");
  const routeHash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(routeKey),
  );
  await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    await trx
      .updateTable("channel_ingress_routes")
      .set({ state: "revoked", revoked_at: new Date(), updated_at: new Date() })
      .where("company_id", "=", companyId)
      .where("channel_account_id", "=", account.id)
      .where("state", "!=", "revoked")
      .execute();
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "connecting",
        provider_status: null,
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .execute();
    await storeChannelCredential(
      tenant,
      companyId,
      account.id,
      "telegram_webhook_secret",
      webhookSecret,
    );
    await trx
      .insertInto("channel_ingress_routes")
      .values({
        provider: "telegram_bot",
        route_key_hash: Buffer.from(routeHash).toString("hex"),
        company_id: companyId,
        channel_account_id: account.id,
        state: "pending",
        revoked_at: null,
      })
      .execute();
  });

  const webhookUrl = `${channelIngressBaseUrl()}/api/channel-ingress/telegram_bot/${routeKey}`;
  try {
    await configureTelegramWebhook(botToken, webhookUrl, webhookSecret);
  } catch {
    await tenantDb
      .updateTable("channel_accounts")
      .set({ status: "error", provider_status: "webhook_configuration_failed" })
      .where("id", "=", account.id)
      .execute();
    return c.json({ error: "Telegram webhook configuration failed" }, 502);
  }

  await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "connected",
        connected_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .execute();
    await trx
      .updateTable("channel_ingress_routes")
      .set({ state: "active", updated_at: new Date() })
      .where("company_id", "=", companyId)
      .where("channel_account_id", "=", account.id)
      .where("state", "=", "pending")
      .execute();
  });
  return c.json({ success: true });
});

const renameChannelAccountSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
});

/**
 * PATCH /channel-accounts/:id - rename the account.
 *
 * The display name is ours, not the provider's: Telegram hands back the bot's
 * own first_name at connect time, which is what the bot is called in Telegram
 * and rarely what the workspace calls the inbox it feeds. A linked WhatsApp
 * number has been renameable since it shipped, and an inbox that lets you
 * name one of its two accounts reads as an oversight rather than a rule.
 *
 * Only the name moves. Nothing here touches the provider, the credential, or
 * the ingress route, so a rename cannot fail halfway and leave the account in
 * a state the provider disagrees with.
 */
channelAccountRoutes.patch(
  "/:id",
  zValidator("json", renameChannelAccountSchema),
  async (c) => {
    const { tenantDb, role } = getRouteContext(c);
    if (role === "member") return forbidden(c);
    const { displayName } = c.req.valid("json");
    const account = await tenantDb
      .selectFrom("channel_accounts")
      .select(["id", "archived_at"])
      .where("id", "=", c.req.param("id"))
      .executeTakeFirst();
    // An archived account is gone as far as the workspace is concerned; it is
    // listed nowhere and renaming it would only edit history.
    if (!account || account.archived_at) return notFound(c, "Channel account");
    const updated = await tenantDb
      .updateTable("channel_accounts")
      .set({ display_name: displayName, updated_at: new Date() })
      .where("id", "=", account.id)
      .returning([
        "id",
        "channel",
        "provider",
        "display_name",
        "external_account_id",
        "status",
        "provider_status",
        "provider_metadata",
        "connected_at",
        "last_sync_at",
        "created_at",
        "updated_at",
      ])
      .executeTakeFirstOrThrow();
    return successData(c, {
      id: updated.id,
      channel: updated.channel,
      provider: updated.provider,
      displayName: updated.display_name,
      externalAccountId: updated.external_account_id,
      status: updated.status,
      providerStatus: updated.provider_status,
      canReadAllGroupMessages:
        updated.provider_metadata?.canReadAllGroupMessages === true,
      connectedAt: updated.connected_at,
      lastSyncAt: updated.last_sync_at,
      createdAt: updated.created_at,
      updatedAt: updated.updated_at,
    });
  },
);

channelAccountRoutes.delete("/:id", async (c) => {
  const { tenantDb, companyId, role, user } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "channel", "provider", "status", "archived_at"])
    .where("id", "=", c.req.param("id"))
    .executeTakeFirst();
  if (!account || account.archived_at) return notFound(c, "Channel account");
  if (account.provider === "external_gateway") {
    const { unlinked } = await removeGatewayAccount(
      { tenantDb, companyId, userId: user.id },
      account,
    );
    // Reported under the same name the Telegram path uses, so the client
    // has one field to check: false means the account is gone here but the
    // remote side was not told, and the operator should sign it out there.
    return c.json({ success: true, webhookRemoved: unlinked });
  }
  if (account.provider === META_PROVIDER) {
    const { unsubscribed } = await removeMetaAccount(
      { tenantDb, companyId, userId: user.id },
      account,
    );
    // False means the account is gone here but Meta still holds the app's
    // webhook subscription for the asset; its deliveries are dropped.
    return c.json({ success: true, webhookRemoved: unsubscribed });
  }
  if (account.provider !== "telegram_bot") {
    return c.json({ error: "Use the provider-specific disconnect flow" }, 400);
  }
  // An unreadable credential must not trap the account here. Removal is the
  // one action an operator still needs when the key that sealed a token is
  // gone, and refusing it leaves the workspace unable to disconnect or to
  // connect a replacement - the account becomes permanent.
  let botToken: string | null = null;
  try {
    botToken = await readChannelCredential(
      tenantDb,
      companyId,
      account.id,
      "telegram_bot_token",
    );
  } catch (error) {
    if (!(error instanceof ChannelCredentialKeyError)) throw error;
    logger.warn(
      { err: formatError(error), companyId, channelAccountId: account.id },
      "Removing a Telegram account whose credentials cannot be read",
    );
  }
  await tenantDb
    .updateTable("channel_accounts")
    .set({ status: "disabled", provider_status: "webhook_removal_pending" })
    .where("id", "=", account.id)
    .execute();
  // Without a token there is nothing to call Telegram with, so the webhook is
  // left registered on their side and reported rather than silently assumed
  // gone. Its deliveries stop at the ingress route revoked below.
  let webhookRemoved = false;
  if (botToken) {
    try {
      await removeTelegramWebhook(botToken);
      webhookRemoved = true;
    } catch {
      await tenantDb
        .updateTable("channel_accounts")
        .set({ status: "connected", provider_status: "webhook_removal_failed" })
        .where("id", "=", account.id)
        .execute();
      return c.json({ error: "Telegram webhook removal failed" }, 502);
    }
  }
  const company = await db
    .selectFrom("companies")
    .select("schema_name")
    .where("id", "=", companyId)
    .executeTakeFirstOrThrow();
  await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    await trx
      .updateTable("channel_ingress_routes")
      .set({ state: "revoked", revoked_at: new Date(), updated_at: new Date() })
      .where("company_id", "=", companyId)
      .where("channel_account_id", "=", account.id)
      .where("state", "!=", "revoked")
      .execute();
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "archived",
        // The removal did succeed to reach this line, so the in-flight flag
        // set on the way in has to come back off; left behind, an archived
        // row reads as permanently mid-operation.
        provider_status: null,
        archived_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .execute();
    await tenant
      .deleteFrom("channel_account_credentials")
      .where("channel_account_id", "=", account.id)
      .execute();
  });
  return c.json({
    success: true,
    // False when the credential could not be read: the account is gone from
    // this workspace, but the operator still has to revoke the bot's webhook
    // (or the whole bot) with the provider.
    webhookRemoved,
  });
});

const addChannelContactSchema = z.object({
  kind: z.enum(["handle", "phone"]),
  value: z.string().trim().min(1).max(64),
});

/**
 * POST /channel-accounts/:id/contacts - start a conversation with someone
 * this account has not talked to yet.
 *
 * The channel-neutral counterpart of adding a WhatsApp contact by phone
 * number. What "finding someone" means belongs to the channel: its
 * capabilities say whether a conversation can be started at all and by what
 * kind of lookup. Nothing is sent here; the conversation is opened so the
 * operator can write the first message.
 */
channelAccountRoutes.post(
  "/:id/contacts",
  zValidator("json", addChannelContactSchema),
  async (c) => {
    const { tenantDb, companyId, user, permissions } = getRouteContext(c);
    // Opening a conversation is the first half of sending into it.
    if (!permissions.can_send_messages) return forbidden(c);
    const account = await tenantDb
      .selectFrom("channel_accounts")
      .select(["id", "channel", "provider", "status", "archived_at"])
      .where("id", "=", c.req.param("id"))
      .executeTakeFirst();
    if (!account || account.archived_at) return notFound(c, "Channel account");
    if (account.provider === META_PROVIDER) {
      try {
        const contact = await addMetaContact(
          { tenantDb, companyId, userId: user.id },
          account,
          c.req.valid("json"),
        );
        return successData(c, contact, 201);
      } catch (error) {
        return metaAccountError(c, error);
      }
    }
    if (account.provider !== "external_gateway") {
      return c.json(
        { error: "This channel cannot start a conversation that way" },
        400,
      );
    }
    try {
      const contact = await addGatewayContact(
        { tenantDb, companyId, userId: user.id },
        account,
        c.req.valid("json"),
      );
      return successData(c, contact, 201);
    } catch (error) {
      return gatewayError(c, error);
    }
  },
);

channelAccountRoutes.post("/:id/purge", async (c) => {
  const { tenantDb, role, companyId, user } = getRouteContext(c);
  if (role === "member") return forbidden(c);
  try {
    const accountId = c.req.param("id");
    const purged = await purgeArchivedChannelAccount(tenantDb, accountId);
    // The deletion has committed and cannot be retried, so a failed audit
    // write must not be reported as a failed purge; it is loud in the logs
    // instead. The separation is recorded because the merge history that
    // would explain it went with the contacts it described.
    if (purged.separatedContacts.length > 0) {
      try {
        await createAuditLog({
          companyId,
          userId: user.id,
          action: "contact.separated_by_purge",
          entityType: "channel_account",
          entityId: accountId,
          details: {
            separatedCount: purged.separatedContacts.length,
            separated: purged.separatedContacts,
          },
          ipAddress: getClientIp(c),
        });
      } catch (error) {
        logger.error(
          { accountId, err: formatError(error) },
          "Channel account purge committed but its audit record could not be written",
        );
      }
    }
    return successData(c, purged);
  } catch (error) {
    if (error instanceof ChannelAccountNotArchivedError) {
      return conflict(c, error.message);
    }
    throw error;
  }
});

/**
 * GET /channel-accounts/:id/templates - the approved message templates of an
 * account whose channel uses them (WhatsApp Business Platform).
 *
 * A template is the only thing such an account may send to a customer who
 * has not written in the last 24 hours, so anyone who may send messages may
 * read the list. It is fetched from the provider and cached briefly.
 */
channelAccountRoutes.get("/:id/templates", async (c) => {
  const { tenantDb, companyId, permissions } = getRouteContext(c);
  if (!permissions.can_send_messages) return forbidden(c);
  const authority = await getChannelSpineWorkspaceAuthority(companyId);
  if (
    authority.writeAuthority !== "neutral" ||
    !isChannelProviderEnabled(authority, META_PROVIDER)
  ) {
    return notFound(c, "Channel account");
  }
  const accountId = c.req.param("id");
  if (!z.string().uuid().safeParse(accountId).success) {
    return notFound(c, "Channel account");
  }
  try {
    const templates = await listAccountTemplates(
      tenantDb,
      companyId,
      accountId,
    );
    c.header("Cache-Control", "private, max-age=30");
    c.header("Vary", "X-Company-Id");
    return successData(c, templates);
  } catch (error) {
    if (error instanceof ChannelTemplateError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    throw error;
  }
});

channelAccountRoutes.get("/:id/capabilities", async (c) => {
  const { tenantDb, companyId } = getRouteContext(c);
  if (
    !(await getChannelSpineWorkspaceAuthority(companyId)).neutralReadsEnabled
  ) {
    return notFound(
      c,
      "Channel capabilities are not enabled for this workspace",
    );
  }
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "channel", "provider"])
    .where("id", "=", c.req.param("id"))
    .where("archived_at", "is", null)
    .executeTakeFirst();
  if (
    !account ||
    !isChannel(account.channel) ||
    !isChannelProvider(account.provider)
  ) {
    return notFound(c, "Channel account not found");
  }
  // Some capabilities depend on the conversation, not only the account: a
  // Meta channel accepts free-form messages only while its messaging window
  // is open. Naming a conversation asks what can be sent there right now.
  const conversationId = c.req.query("conversationId");
  if (conversationId !== undefined) {
    const conversation = z.string().uuid().safeParse(conversationId).success
      ? await tenantDb
          .selectFrom("conversations")
          .select("id")
          .where("id", "=", conversationId)
          .where("channel_account_id", "=", account.id)
          .executeTakeFirst()
      : undefined;
    if (!conversation) return notFound(c, "Conversation");
  }
  const capabilities = await resolveAdapterCapabilities(
    channelAdapterRegistry,
    account.channel,
    account.provider,
    {
      companyId,
      channelAccountId: account.id,
      ...(conversationId ? { conversationId } : {}),
      now: new Date().toISOString(),
    },
  );
  // A conversation's answer changes the moment the customer writes, so it
  // is not cached; the account's own answer is stable.
  c.header(
    "Cache-Control",
    conversationId ? "private, no-store" : "private, max-age=30",
  );
  c.header("Vary", "X-Company-Id");
  return successData(c, capabilities);
});
