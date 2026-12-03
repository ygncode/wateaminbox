import { createHash, randomBytes } from "node:crypto";
import { db, type TenantDatabase } from "@wateaminbox/database";
import type { Channel } from "@wateaminbox/shared";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
import { type Kysely, sql, type Transaction } from "kysely";
import { z } from "zod";
import { resolveAdapterCapabilities } from "../channel-spine/application/adapter-registry.js";
import { applyNormalizedChannelEvent } from "../channel-spine/application/event-processor.js";
import {
  type GatewayPairingStatus,
  GatewayRequestError,
} from "../channel-spine/providers/external-gateway/client.js";
import { gatewayAccountScope } from "../channel-spine/providers/external-gateway/config.js";
import {
  gatewayConversationSchema,
  gatewayEndpointSchema,
} from "../channel-spine/providers/external-gateway/normalize.js";
import { channelAdapterRegistry } from "../channel-spine/registry.js";
import {
  type ChannelGateway,
  channelGatewayFor,
} from "../channel-spine/providers/external-gateway/gateways.js";
import { gatewayIngressBaseUrl } from "../lib/channel-ingress-url.js";
import { createLogger, formatError } from "../lib/logger.js";
import { broadcastToCompany } from "../lib/realtime.js";
import {
  canStoreChannelCredentials,
  storeChannelCredential,
} from "./channel-credential.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "./channel-spine-readiness.service.js";
import { isAwaitingAcceptance } from "./conversation-acceptance.service.js";
import { countUsedConnectionSlots } from "./connection-quota.service.js";
import { getMaxConnections } from "./whatsapp/connection.js";

const logger = createLogger("ChannelGateway");
const PROVIDER = "external_gateway" as const;

/** A failure the caller should show to the operator, with its HTTP status. */
export class ChannelGatewayError extends Error {
  constructor(
    readonly status: 400 | 402 | 404 | 409 | 422 | 429 | 502 | 503,
    message: string,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ChannelGatewayError";
  }
}

export interface GatewayRequestContext {
  tenantDb: Kysely<TenantDatabase>;
  companyId: string;
  userId: string;
}

/** Why a workspace cannot use a gateway, and how a route should answer. */
export interface GatewayUnavailable {
  message: string;
  /** 404 when the workspace is not entitled; 503 when the server is not ready. */
  status: 404 | 503;
}

/**
 * Why a workspace cannot use a gateway right now, or null when it can.
 *
 * One function for the picker and for every route, so the two can never
 * disagree: a channel the picker offers is one the routes will accept.
 */
export async function gatewayUnavailable(
  tenantDb: Kysely<TenantDatabase>,
  companyId: string,
): Promise<GatewayUnavailable | null> {
  const authority = await getChannelSpineWorkspaceAuthority(companyId);
  if (authority.writeAuthority !== "neutral") {
    return {
      status: 404,
      message: "This channel is not available for this workspace yet",
    };
  }
  if (!isChannelProviderEnabled(authority, PROVIDER)) {
    return {
      status: 404,
      message: "This channel is not enabled for this workspace",
    };
  }
  if (!(await isChannelSpineTenantReady(tenantDb, companyId))) {
    return { status: 503, message: "Channel storage indexes are not ready" };
  }
  if (!canStoreChannelCredentials()) {
    return {
      status: 503,
      message:
        "This server has no channel credential encryption key configured",
    };
  }
  return null;
}

async function requireGateway(
  context: GatewayRequestContext,
  channel: string,
): Promise<ChannelGateway> {
  const gateway = channelGatewayFor(channel);
  // An unconfigured channel and a disabled workspace answer the same way, so
  // the route does not reveal which gateways a deployment runs.
  if (!gateway) throw new ChannelGatewayError(404, "Channel is not available");
  const unavailable = await gatewayUnavailable(
    context.tenantDb,
    context.companyId,
  );
  if (unavailable) {
    throw new ChannelGatewayError(unavailable.status, unavailable.message);
  }
  return gateway;
}

function gatewayFailure(error: unknown, action: string): ChannelGatewayError {
  if (error instanceof ChannelGatewayError) return error;
  if (error instanceof GatewayRequestError) {
    if (error.kind === "http" && error.status === 404) {
      return new ChannelGatewayError(404, "Pairing not found or expired");
    }
    if (error.kind === "http" && error.status === 429) {
      return new ChannelGatewayError(
        409,
        "Too many linking attempts. Wait a few minutes before trying again.",
        "TOO_MANY_PAIRINGS",
      );
    }
  }
  logger.warn({ err: formatError(error), action }, "Channel gateway failed");
  return new ChannelGatewayError(
    502,
    "The channel gateway could not be reached",
  );
}

/** Begin linking an account. `accountId` re-links one whose session ended. */
export async function startGatewayPairing(
  context: GatewayRequestContext,
  channel: string,
  accountId?: string,
): Promise<{ pairingId: string }> {
  const gateway = await requireGateway(context, channel);
  if (accountId) {
    const account = await context.tenantDb
      .selectFrom("channel_accounts")
      .select("id")
      .where("id", "=", accountId)
      .where("channel", "=", gateway.config.channel)
      .where("provider", "=", PROVIDER)
      .where("archived_at", "is", null)
      .executeTakeFirst();
    if (!account) throw new ChannelGatewayError(404, "Channel account");
  } else {
    // Checked before a code is shown, so an operator at their plan's limit
    // is told now and not after scanning. The binding check is the locked
    // one at the end, because two pairings can be in flight at once.
    const [used, max] = await Promise.all([
      countUsedConnectionSlots(context.tenantDb),
      getMaxConnections(context.companyId),
    ]);
    if (used >= max) throw connectionLimitReached(used, max);
  }
  try {
    return await gateway.client.startPairing(context.companyId, accountId);
  } catch (error) {
    throw gatewayFailure(error, "start_pairing");
  }
}

function connectionLimitReached(used: number, max: number) {
  return new ChannelGatewayError(
    402,
    "Connection limit reached for this plan",
    "MAX_CONNECTIONS_EXCEEDED",
    { used, max },
  );
}

/** What the operator's screen needs to drive a pairing. */
export interface GatewayPairingView {
  state:
    | "starting"
    | "qr"
    | "code"
    | "password"
    | "connected"
    | "failed"
    | "expired";
  qr?: string;
  code?: string;
  expiresAt?: string;
  errorCode?: string;
  /**
   * While `state` is `password`: the reminder the account's owner saved for
   * their own password. Plain text, shown as text.
   */
  hint?: string;
  /**
   * Codes for what the operator should know before linking, such as
   * `single_session`. The client translates the ones it knows.
   */
  notices?: string[];
  account?: {
    id: string;
    channel: string;
    provider: string;
    displayName: string;
    status: string;
  };
}

/**
 * Read a pairing, finishing it if the operator has completed their side.
 *
 * The screen polls this. Everything that turns a scanned code into a
 * connected account happens here, on the poll that first sees the pairing
 * authenticated, so there is no separate "confirm" step for an operator to
 * forget.
 */
export async function pollGatewayPairing(
  context: GatewayRequestContext,
  channel: string,
  pairingId: string,
): Promise<GatewayPairingView> {
  const gateway = await requireGateway(context, channel);
  let status: GatewayPairingStatus;
  try {
    status = await gateway.client.pairingStatus(pairingId, context.companyId);
  } catch (error) {
    throw gatewayFailure(error, "pairing_status");
  }
  switch (status.state) {
    case "qr":
      return {
        state: "qr",
        qr: status.qr,
        expiresAt: status.expiresAt,
        notices: safeCodes(status.notices),
      };
    case "code":
      return {
        state: "code",
        code: status.code,
        expiresAt: status.expiresAt,
        notices: safeCodes(status.notices),
      };
    case "password":
      return {
        state: "password",
        expiresAt: status.expiresAt,
        errorCode: safeCodes([status.errorCode])[0],
        hint: safeHint(status.hint),
        notices: safeCodes(status.notices),
      };
    case "failed":
    case "expired":
      return {
        state: status.state,
        errorCode: safeCodes([status.errorCode])[0],
      };
    case "activated":
      return activatedView(context, gateway.config.channel, status.accountId);
    case "authenticated":
      return finishPairing(context, gateway, pairingId, status);
    default:
      return { state: "starting" };
  }
}

/** Keep only short machine codes; nothing a gateway sends is shown as prose. */
function safeCodes(values: readonly unknown[] | undefined): string[] {
  return (values ?? [])
    .filter(
      (value): value is string =>
        typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value),
    )
    .slice(0, 8);
}

/**
 * A password hint is the one piece of prose a gateway may pass on: the
 * account owner wrote it for themselves. It is cut short and stripped of
 * control characters, and the client renders it as text.
 */
function safeHint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = Array.from(value)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .slice(0, 120)
    .join("")
    .trim();
  return cleaned || undefined;
}

/**
 * Pass on the secret a network asked the operator for during pairing.
 *
 * The value is a credential of the account being linked (a two-step
 * verification password). It goes to the gateway and nowhere else: it is not
 * logged, stored or echoed, and errors never include it.
 */
export async function submitGatewayPairingInput(
  context: GatewayRequestContext,
  channel: string,
  pairingId: string,
  value: string,
): Promise<void> {
  const gateway = await requireGateway(context, channel);
  try {
    await gateway.client.submitPairingInput(
      pairingId,
      context.companyId,
      value,
    );
  } catch (error) {
    if (error instanceof GatewayRequestError && error.kind === "http") {
      if (error.code === "input_rejected") {
        throw new ChannelGatewayError(
          422,
          "That password was not accepted",
          "PAIRING_INPUT_REJECTED",
        );
      }
      if (error.code === "input_limited") {
        throw new ChannelGatewayError(
          429,
          "Too many attempts. Start linking again.",
          "PAIRING_INPUT_LIMITED",
        );
      }
      if (error.code === "input_not_expected") {
        throw new ChannelGatewayError(
          409,
          "This pairing is not waiting for a password",
          "PAIRING_INPUT_NOT_EXPECTED",
        );
      }
    }
    throw gatewayFailure(error, "pairing_input");
  }
}

async function activatedView(
  context: GatewayRequestContext,
  channel: Channel,
  accountId: string | undefined,
): Promise<GatewayPairingView> {
  // Read through the caller's tenant connection, so an account ID the
  // gateway reports can only ever resolve inside the caller's workspace.
  const account = accountId
    ? await context.tenantDb
        .selectFrom("channel_accounts")
        .select(["id", "channel", "provider", "display_name", "status"])
        .where("id", "=", accountId)
        .where("channel", "=", channel)
        .where("provider", "=", PROVIDER)
        .executeTakeFirst()
    : undefined;
  if (!account) return { state: "starting" };
  return {
    state: "connected",
    account: {
      id: account.id,
      channel: account.channel,
      provider: account.provider,
      displayName: account.display_name ?? "",
      status: account.status,
    },
  };
}

async function finishPairing(
  context: GatewayRequestContext,
  gateway: ChannelGateway,
  pairingId: string,
  status: GatewayPairingStatus,
): Promise<GatewayPairingView> {
  const identity = status.identity;
  if (!identity?.externalAccountId) {
    return { state: "failed", errorCode: "identity_missing" };
  }
  // Several API processes may be polling this pairing. Only the one holding
  // the gateway's claim writes the account; the rest keep waiting and see
  // "activated" on a later poll.
  let claimToken: string;
  try {
    ({ claimToken } = await gateway.client.claimPairing(
      pairingId,
      context.companyId,
    ));
  } catch (error) {
    if (
      error instanceof GatewayRequestError &&
      error.kind === "http" &&
      error.status === 409
    ) {
      return { state: "starting" };
    }
    throw gatewayFailure(error, "claim_pairing");
  }

  const channel = gateway.config.channel;
  const routeKey = randomBytes(32).toString("base64url");
  const ingressSecret = randomBytes(32).toString("base64url");
  const routeKeyHash = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(routeKey)),
  ).toString("hex");
  let capabilitiesRevision = `gateway:${channel}`;
  try {
    capabilitiesRevision = (await gateway.client.capabilities()).version;
  } catch {
    // The revision is informational; a gateway that cannot answer this will
    // fail activation below, which is the failure that matters.
  }

  const company = await db
    .selectFrom("companies")
    .select("schema_name")
    .where("id", "=", context.companyId)
    .executeTakeFirstOrThrow();

  // The account and its route are made live before the gateway is told to
  // start, so the first event the session emits has somewhere to land. If
  // activation then fails, the account is marked as failed below.
  const result = await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    // The same company-scoped lock every other connect path takes, so a
    // pairing serializes against a WhatsApp spawn and a Telegram connect.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${context.companyId}, 0))`.execute(
      trx,
    );
    const existing = await tenant
      .selectFrom("channel_accounts")
      .select(["id", "display_name"])
      .where("channel", "=", channel)
      .where("provider", "=", PROVIDER)
      .where("external_scope_id", "=", gatewayAccountScope(channel))
      .where("external_account_id", "=", identity.externalAccountId)
      .where("archived_at", "is", null)
      .executeTakeFirst();
    if (!existing) {
      const max = await getMaxConnections(context.companyId);
      const used = await countUsedConnectionSlots(tenant);
      if (used >= max) return { limit: { used, max } } as const;
    }
    const accountId = existing?.id ?? crypto.randomUUID();
    const displayName =
      existing?.display_name ?? (identity.displayName || "Account");
    const providerMetadata = identity.username
      ? { username: identity.username }
      : {};
    await trx
      .updateTable("channel_ingress_routes")
      .set({ state: "revoked", revoked_at: new Date(), updated_at: new Date() })
      .where("company_id", "=", context.companyId)
      .where("channel_account_id", "=", accountId)
      .where("state", "!=", "revoked")
      .execute();
    if (existing) {
      await tenant
        .updateTable("channel_accounts")
        .set({
          status: "connected",
          provider_status: null,
          provider_metadata: providerMetadata,
          capabilities_revision: capabilitiesRevision,
          connected_at: new Date(),
          updated_at: new Date(),
        })
        .where("id", "=", accountId)
        .execute();
    } else {
      await tenant
        .insertInto("channel_accounts")
        .values({
          id: accountId,
          channel,
          provider: PROVIDER,
          display_name: displayName,
          external_account_id: identity.externalAccountId,
          external_scope_id: gatewayAccountScope(channel),
          status: "connected",
          provider_status: null,
          capabilities_revision: capabilitiesRevision,
          provider_metadata: providerMetadata,
          legacy_whatsapp_connection_id: null,
          connected_by: context.userId,
          connected_at: new Date(),
          last_sync_at: null,
          archived_at: null,
        })
        .execute();
    }
    await storeChannelCredential(
      tenant,
      context.companyId,
      accountId,
      "gateway_ingress_secret",
      ingressSecret,
    );
    await trx
      .insertInto("channel_ingress_routes")
      .values({
        provider: PROVIDER,
        route_key_hash: routeKeyHash,
        company_id: context.companyId,
        channel_account_id: accountId,
        state: "active",
        revoked_at: null,
      })
      .execute();
    return { accountId, displayName } as const;
  });

  if ("limit" in result && result.limit) {
    // Nothing was written, and the pairing is released so the gateway does
    // not keep a session for an account that will never exist.
    await gateway.client
      .cancelPairing(pairingId, context.companyId)
      .catch(() => undefined);
    throw connectionLimitReached(result.limit.used, result.limit.max);
  }
  const { accountId, displayName } = result as {
    accountId: string;
    displayName: string;
  };

  try {
    await gateway.client.activatePairing(pairingId, {
      claimToken,
      companyId: context.companyId,
      accountId,
      ingressUrl: ingressUrlFor(routeKey),
      ingressSecret,
    });
  } catch (error) {
    await markActivationFailed(context, company.schema_name, accountId);
    throw gatewayFailure(error, "activate_pairing");
  }
  return {
    state: "connected",
    account: {
      id: accountId,
      channel,
      provider: PROVIDER,
      displayName,
      status: "connected",
    },
  };
}

function ingressUrlFor(routeKey: string): string {
  return `${gatewayIngressBaseUrl()}/api/channel-ingress/${PROVIDER}/${routeKey}`;
}

async function markActivationFailed(
  context: GatewayRequestContext,
  schemaName: string,
  accountId: string,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      schemaName,
    ) as unknown as Transaction<TenantDatabase>;
    await trx
      .updateTable("channel_ingress_routes")
      .set({ state: "revoked", revoked_at: new Date(), updated_at: new Date() })
      .where("company_id", "=", context.companyId)
      .where("channel_account_id", "=", accountId)
      .where("state", "!=", "revoked")
      .execute();
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "error",
        provider_status: "gateway_activation_failed",
        connected_at: null,
        updated_at: new Date(),
      })
      .where("id", "=", accountId)
      .execute();
  });
}

export async function cancelGatewayPairing(
  context: GatewayRequestContext,
  channel: string,
  pairingId: string,
): Promise<void> {
  const gateway = channelGatewayFor(channel);
  if (!gateway) throw new ChannelGatewayError(404, "Channel is not available");
  try {
    await gateway.client.cancelPairing(pairingId, context.companyId);
  } catch (error) {
    throw gatewayFailure(error, "cancel_pairing");
  }
}

export interface GatewayAccountRef {
  id: string;
  channel: string;
  status: string;
}

function requireConfiguredGateway(account: GatewayAccountRef): ChannelGateway {
  const gateway = channelGatewayFor(account.channel);
  if (!gateway) {
    throw new ChannelGatewayError(
      503,
      "The gateway for this channel is not configured on this server",
    );
  }
  return gateway;
}

async function revokeRoutes(
  executor: Pick<typeof db, "updateTable">,
  companyId: string,
  accountId: string,
): Promise<void> {
  await executor
    .updateTable("channel_ingress_routes")
    .set({ state: "revoked", revoked_at: new Date(), updated_at: new Date() })
    .where("company_id", "=", companyId)
    .where("channel_account_id", "=", accountId)
    .where("state", "!=", "revoked")
    .execute();
}

/**
 * Stop delivery without giving up the link.
 *
 * Gateway-first and fail-closed, like the Telegram pause: the session is
 * stopped before the account is recorded as paused, so a row never claims to
 * be paused while events still arrive.
 */
export async function pauseGatewayAccount(
  context: GatewayRequestContext,
  account: GatewayAccountRef,
): Promise<void> {
  const gateway = requireConfiguredGateway(account);
  try {
    await gateway.client.pause(account.id, context.companyId);
  } catch (error) {
    // A gateway that no longer knows the account has nothing left to stop.
    if (
      !(
        error instanceof GatewayRequestError &&
        error.kind === "http" &&
        error.status === 404
      )
    ) {
      throw gatewayFailure(error, "pause_account");
    }
  }
  const company = await db
    .selectFrom("companies")
    .select("schema_name")
    .where("id", "=", context.companyId)
    .executeTakeFirstOrThrow();
  await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    await revokeRoutes(trx, context.companyId, account.id);
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "disabled",
        provider_status: null,
        connected_at: null,
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .execute();
  });
}

/**
 * Put a paused account back to work.
 *
 * The route key is stored only as a hash, so the old delivery URL cannot be
 * rebuilt; resuming mints a fresh key and secret and hands them to the
 * gateway. A session the remote network has ended cannot be resumed at all,
 * and the caller is told to pair again.
 */
export async function resumeGatewayAccount(
  context: GatewayRequestContext,
  account: GatewayAccountRef,
): Promise<void> {
  const gateway = requireConfiguredGateway(account);
  const unavailable = await gatewayUnavailable(
    context.tenantDb,
    context.companyId,
  );
  if (unavailable) {
    throw new ChannelGatewayError(unavailable.status, unavailable.message);
  }
  const routeKey = randomBytes(32).toString("base64url");
  const ingressSecret = randomBytes(32).toString("base64url");
  const routeKeyHash = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(routeKey)),
  ).toString("hex");
  const company = await db
    .selectFrom("companies")
    .select("schema_name")
    .where("id", "=", context.companyId)
    .executeTakeFirstOrThrow();
  await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    await revokeRoutes(trx, context.companyId, account.id);
    await storeChannelCredential(
      tenant,
      context.companyId,
      account.id,
      "gateway_ingress_secret",
      ingressSecret,
    );
    await trx
      .insertInto("channel_ingress_routes")
      .values({
        provider: PROVIDER,
        route_key_hash: routeKeyHash,
        company_id: context.companyId,
        channel_account_id: account.id,
        state: "active",
        revoked_at: null,
      })
      .execute();
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "connected",
        provider_status: null,
        connected_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .execute();
  });
  try {
    await gateway.client.resume(account.id, {
      companyId: context.companyId,
      ingressUrl: ingressUrlFor(routeKey),
      ingressSecret,
    });
  } catch (error) {
    const needsPairing =
      error instanceof GatewayRequestError &&
      error.kind === "http" &&
      (error.status === 409 || error.status === 404);
    await db.transaction().execute(async (trx) => {
      const tenant = trx.withSchema(
        company.schema_name,
      ) as unknown as Transaction<TenantDatabase>;
      await revokeRoutes(trx, context.companyId, account.id);
      await tenant
        .updateTable("channel_accounts")
        .set({
          status: needsPairing ? "error" : "disabled",
          provider_status: needsPairing ? "session_ended:needs_pairing" : null,
          connected_at: null,
          updated_at: new Date(),
        })
        .where("id", "=", account.id)
        .execute();
    });
    if (needsPairing) {
      throw new ChannelGatewayError(
        409,
        "This account's session has ended. Link it again to reconnect.",
        "NEEDS_PAIRING",
      );
    }
    throw gatewayFailure(error, "resume_account");
  }
}

/**
 * Unlink the account and archive it.
 *
 * Returns whether the gateway confirmed the unlink. Removal never waits on
 * the gateway: an operator must always be able to remove an account, even
 * one whose gateway is down, and the revoked route stops its events here.
 */
export async function removeGatewayAccount(
  context: GatewayRequestContext,
  account: GatewayAccountRef,
): Promise<{ unlinked: boolean }> {
  let unlinked = false;
  const gateway = channelGatewayFor(account.channel);
  if (gateway) {
    try {
      await gateway.client.remove(account.id, context.companyId);
      unlinked = true;
    } catch (error) {
      logger.warn(
        {
          err: formatError(error),
          companyId: context.companyId,
          channelAccountId: account.id,
        },
        "Removing a channel account whose gateway did not confirm the unlink",
      );
    }
  }
  const company = await db
    .selectFrom("companies")
    .select("schema_name")
    .where("id", "=", context.companyId)
    .executeTakeFirstOrThrow();
  await db.transaction().execute(async (trx) => {
    const tenant = trx.withSchema(
      company.schema_name,
    ) as unknown as Transaction<TenantDatabase>;
    await revokeRoutes(trx, context.companyId, account.id);
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "archived",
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
  return { unlinked };
}

const contactMatchSchema = z.object({
  endpoint: gatewayEndpointSchema,
  conversation: gatewayConversationSchema,
  // `pending` when the network needs the person to accept first. The gateway
  // has then already asked them (a friend request, say).
  reachability: z.enum(["reachable", "pending"]).optional(),
});

/** The ways a gateway says a person can be looked up. */
export type ContactLookupKind = "handle" | "phone";

/**
 * Start a conversation with someone the account has not talked to yet.
 *
 * The gateway finds the person on its network; the inbox then records them
 * exactly as if they had written first: an endpoint, a direct conversation
 * and their place in it. Nothing is sent. The operator's first message does
 * that, and it is that message which opens the conversation's first case.
 */
export async function addGatewayContact(
  context: GatewayRequestContext,
  account: GatewayAccountRef,
  lookup: { kind: ContactLookupKind; value: string },
): Promise<{
  conversationId: string;
  displayName: string | null;
  awaitingAcceptance: boolean;
}> {
  if (account.status !== "connected") {
    throw new ChannelGatewayError(409, "This account is not connected");
  }
  const gateway = requireConfiguredGateway(account);
  const unavailable = await gatewayUnavailable(
    context.tenantDb,
    context.companyId,
  );
  if (unavailable) {
    throw new ChannelGatewayError(unavailable.status, unavailable.message);
  }
  // What the picker offered is not trusted: the channel itself must say it
  // can start conversations, and by this kind of lookup.
  const capabilities = await resolveAdapterCapabilities(
    channelAdapterRegistry,
    gateway.config.channel,
    PROVIDER,
    {
      companyId: context.companyId,
      channelAccountId: account.id,
      now: new Date().toISOString(),
    },
  );
  const kinds = Array.isArray(capabilities.constraints.contactLookup)
    ? capabilities.constraints.contactLookup
    : [];
  if (!capabilities.outboundInitiation || !kinds.includes(lookup.kind)) {
    throw new ChannelGatewayError(
      400,
      "This channel cannot start a conversation that way",
    );
  }

  let found: unknown;
  try {
    found = await gateway.client.lookupContact(account.id, {
      companyId: context.companyId,
      kind: lookup.kind,
      value: lookup.value,
    });
  } catch (error) {
    if (error instanceof GatewayRequestError && error.kind === "http") {
      if (error.status === 404 && error.code === "contact_not_found") {
        throw new ChannelGatewayError(
          404,
          "No one on this channel matches that",
          "CONTACT_NOT_FOUND",
        );
      }
      if (error.status === 400) {
        throw new ChannelGatewayError(
          400,
          "That does not look like a valid value for this channel",
          "LOOKUP_INVALID",
        );
      }
      if (error.status === 429) {
        throw new ChannelGatewayError(
          429,
          "Too many lookups. Wait a few minutes before trying again.",
          "LOOKUP_LIMITED",
        );
      }
    }
    throw gatewayFailure(error, "lookup_contact");
  }
  const match = contactMatchSchema.safeParse(found);
  if (!match.success || match.data.conversation.kind !== "direct") {
    logger.warn(
      { companyId: context.companyId, channelAccountId: account.id },
      "Channel gateway returned a contact match this API will not use",
    );
    throw new ChannelGatewayError(
      502,
      "The channel gateway returned an unusable answer",
    );
  }
  const { endpoint, conversation, reachability } = match.data;

  // Applied through the same processor a delivery goes through, so the
  // endpoint, the conversation and the participant are created (or found)
  // by the one piece of code that owns those tables. The IDs are derived
  // from the content, which makes adding the same person twice a no-op.
  const receivedAt = new Date().toISOString();
  const event = (
    kind: NormalizedChannelEvent["kind"],
    payload: unknown,
  ): NormalizedChannelEvent =>
    ({
      contractVersion: 1,
      eventId: `contact-add:${kind}:${createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex")
        .slice(0, 32)}`,
      companyId: context.companyId,
      channelAccountId: account.id,
      channel: gateway.config.channel,
      provider: PROVIDER,
      kind,
      receivedAt,
      payload,
    }) as unknown as NormalizedChannelEvent;
  for (const next of [
    event("endpoint.upsert", {
      endpoint,
      verificationState: "provider_verified",
    }),
    event("conversation.upsert", { conversation }),
    event("participant.upsert", {
      conversation,
      endpoint,
      participantKind: "external",
      role: "member",
      isSelf: false,
    }),
    // Recorded with the contact, so the conversation is locked from the
    // moment it exists and never has a window in which it can be written to.
    ...(reachability
      ? [event("endpoint.state", { endpoint, reachability })]
      : []),
  ]) {
    await applyNormalizedChannelEvent(context.tenantDb, next);
  }

  const created = await context.tenantDb
    .selectFrom("conversations")
    .select("id")
    .where("channel_account_id", "=", account.id)
    .where("client_thread_key", "=", conversation.clientThreadKey)
    .where("archived_at", "is", null)
    .executeTakeFirst();
  if (!created) {
    throw new ChannelGatewayError(502, "The conversation could not be opened");
  }
  return {
    conversationId: created.id,
    displayName: endpoint.displayName ?? null,
    awaitingAcceptance: await isAwaitingAcceptance(
      context.tenantDb,
      created.id,
    ),
  };
}

/** Requests for older history in flight, by conversation. */
const historyInFlight = new Set<string>();

/**
 * Ask a gateway channel for the messages before the oldest one held.
 *
 * `requestedId` is whatever the screen calls the thread: a channel
 * conversation, or the customer row a direct one is filed under. Returns
 * `null` when it is neither on a gateway, so the caller can go on to treat it
 * as a WhatsApp contact.
 *
 * The work runs after this returns, as WhatsApp's does: the screen is told
 * with `history:loaded`, which it already waits for. Announcing before the
 * request has answered would race the screen's own timeout.
 */
export async function requestGatewayHistory(
  context: GatewayRequestContext,
  requestedId: string,
): Promise<{ queued: true; alreadyPending: boolean } | null> {
  const conversation = await context.tenantDb
    .selectFrom("conversations as conversation")
    .innerJoin(
      "channel_accounts as account",
      "account.id",
      "conversation.channel_account_id",
    )
    .select([
      "conversation.id",
      "conversation.kind",
      "conversation.external_thread_id",
      "conversation.legacy_contact_id",
      "account.id as account_id",
      "account.channel",
      "account.status as account_status",
    ])
    .where("account.provider", "=", PROVIDER)
    .where("conversation.archived_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("conversation.id", "=", requestedId),
        eb.and([
          eb("conversation.legacy_contact_id", "=", requestedId),
          eb("conversation.kind", "=", "direct"),
        ]),
      ]),
    )
    .orderBy("conversation.last_message_at", "desc")
    .executeTakeFirst();
  if (!conversation) return null;
  const gateway = channelGatewayFor(conversation.channel);
  if (!gateway || !conversation.external_thread_id) {
    throw new ChannelGatewayError(409, "Older messages are not available here");
  }
  if (conversation.account_status !== "connected") {
    throw new ChannelGatewayError(409, "This account is not connected");
  }
  const oldest = await context.tenantDb
    .selectFrom("messages")
    .select("external_message_id")
    .where("conversation_id", "=", conversation.id)
    .where("external_message_id", "is not", null)
    .orderBy("timestamp", "asc")
    .orderBy("created_at", "asc")
    .executeTakeFirst();
  if (!oldest?.external_message_id) {
    throw new ChannelGatewayError(
      409,
      "An existing message is required to load older history",
    );
  }
  const key = `${context.companyId}:${conversation.id}`;
  if (historyInFlight.has(key)) return { queued: true, alreadyPending: true };
  historyInFlight.add(key);

  const announce = async (
    status: "available" | "exhausted" | "unavailable" | "failed",
    messageCount: number,
  ) => {
    if (conversation.legacy_contact_id && status !== "failed") {
      // Remembered on the customer row, where the thread reads it back, so
      // "beginning of conversation" survives a reload.
      await context.tenantDb
        .updateTable("contacts")
        .set({
          remote_history_status: status,
          remote_history_updated_at: new Date(),
        })
        .where("id", "=", conversation.legacy_contact_id)
        .execute();
    }
    await broadcastToCompany(context.companyId, "history:loaded", {
      conversationId: requestedId,
      messageCount,
      status,
    });
  };
  void (async () => {
    try {
      const result = await gateway.client.loadHistory(conversation.account_id, {
        companyId: context.companyId,
        conversation: {
          externalThreadId: conversation.external_thread_id as string,
          kind: conversation.kind,
        },
        beforeExternalMessageId: oldest.external_message_id as string,
        limit: 50,
      });
      await announce(
        result.exhausted ? "exhausted" : "available",
        result.count,
      );
    } catch (error) {
      const unsupported =
        error instanceof GatewayRequestError &&
        error.kind === "http" &&
        error.code === "history_unsupported";
      if (!unsupported) {
        logger.warn(
          { err: formatError(error), conversationId: conversation.id },
          "Loading older history from a gateway failed",
        );
      }
      await announce(unsupported ? "unavailable" : "failed", 0).catch(
        () => undefined,
      );
    } finally {
      historyInFlight.delete(key);
    }
  })();
  return { queued: true, alreadyPending: false };
}
