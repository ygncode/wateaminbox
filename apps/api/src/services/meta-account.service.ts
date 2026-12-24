import { type Database, db, type TenantDatabase } from "@wateaminbox/database";
import type { Channel, NormalizedChannelEvent } from "@wateaminbox/shared";
import { createHash } from "node:crypto";
import { type Kysely, sql, type Transaction } from "kysely";
import { resolveAdapterCapabilities } from "../channel-spine/application/adapter-registry.js";
import { applyNormalizedChannelEvent } from "../channel-spine/application/event-processor.js";
import {
  META_ACCESS_TOKEN_CREDENTIAL,
  metaAccountScope,
} from "../channel-spine/providers/meta/config.js";
import {
  type MetaAccountRef,
  type MetaChannelModule,
  MetaConnectError,
  type MetaConnectIdentity,
} from "../channel-spine/providers/meta/module.js";
import {
  metaApp,
  metaChannelModuleFor,
  metaChannelModules,
} from "../channel-spine/providers/meta/modules.js";
import { metaConnectFailure } from "../channel-spine/providers/meta/shared.js";
import { channelAdapterRegistry } from "../channel-spine/registry.js";
import { channelIngressBaseUrl } from "../lib/channel-ingress-url.js";
import { isUniqueViolation } from "../lib/errors.js";
import { createLogger, formatError } from "../lib/logger.js";
import {
  ChannelCredentialKeyError,
  canStoreChannelCredentials,
  readChannelCredential,
  storeChannelCredential,
} from "./channel-credential.service.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "./channel-spine-readiness.service.js";
import { countUsedConnectionSlots } from "./connection-quota.service.js";
import { getMaxConnections } from "./whatsapp/connection.js";

const logger = createLogger("MetaAccounts");
export const META_PROVIDER = "meta_cloud" as const;

/** A refusal a route answers with as it is. */
export class MetaAccountError extends Error {
  constructor(
    readonly status: 400 | 402 | 404 | 409 | 502 | 503,
    message: string,
    readonly code?: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "MetaAccountError";
  }
}

export interface MetaRequestContext {
  tenantDb: Kysely<TenantDatabase>;
  companyId: string;
  userId: string;
}

interface MetaAccountRow {
  id: string;
  channel: string;
  provider: string;
  status: string;
}

/** Where Meta must be told to deliver this deployment's webhooks. */
export function metaWebhookCallbackUrl(): string {
  return `${channelIngressBaseUrl()}/api/channel-ingress/meta`;
}

/**
 * Why a workspace cannot use the Meta channels, or null when it can.
 *
 * The same gate every spine provider has, read the same way by the provider
 * list and by every route, so the picker never offers what a route refuses.
 */
export async function metaUnavailable(
  tenantDb: Kysely<TenantDatabase>,
  companyId: string,
): Promise<{ status: 404 | 503; message: string } | null> {
  if (!metaApp || metaChannelModules.size === 0) {
    return {
      status: 404,
      message: "This channel is not set up on this server",
    };
  }
  const authority = await getChannelSpineWorkspaceAuthority(companyId);
  if (authority.writeAuthority !== "neutral") {
    return {
      status: 404,
      message: "This channel is not available for this workspace yet",
    };
  }
  if (!isChannelProviderEnabled(authority, META_PROVIDER)) {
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

async function requireModule(
  context: MetaRequestContext,
  channel: string,
): Promise<MetaChannelModule> {
  const module = metaChannelModuleFor(channel);
  // An unconfigured deployment and a disabled workspace answer the same way.
  if (!module) throw new MetaAccountError(404, "Channel is not available");
  const unavailable = await metaUnavailable(
    context.tenantDb,
    context.companyId,
  );
  if (unavailable) {
    throw new MetaAccountError(unavailable.status, unavailable.message);
  }
  return module;
}

async function schemaNameOf(companyId: string): Promise<string> {
  return (
    await db
      .selectFrom("companies")
      .select("schema_name")
      .where("id", "=", companyId)
      .executeTakeFirstOrThrow()
  ).schema_name;
}

function tenantOf(
  trx: Transaction<Database>,
  schemaName: string,
): Transaction<TenantDatabase> {
  return trx.withSchema(schemaName) as unknown as Transaction<TenantDatabase>;
}

/** Serializes every claim on one external asset, across workspaces. */
async function lockExternalAsset(
  trx: Transaction<Database>,
  channel: string,
  externalAccountId: string,
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`meta:${channel}:${externalAccountId}`}, 2))`.execute(
    trx,
  );
}

async function accountRef(
  context: MetaRequestContext,
  accountId: string,
): Promise<MetaAccountRef> {
  const [account, binding] = await Promise.all([
    context.tenantDb
      .selectFrom("channel_accounts")
      .select(["external_account_id", "provider_metadata"])
      .where("id", "=", accountId)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("channel_external_bindings")
      .select("subscription_key")
      .where("company_id", "=", context.companyId)
      .where("channel_account_id", "=", accountId)
      .where("state", "!=", "released")
      .executeTakeFirst(),
  ]);
  if (!account.external_account_id) {
    throw new MetaAccountError(409, "This account has no provider identity");
  }
  return {
    companyId: context.companyId,
    channelAccountId: accountId,
    externalAccountId: account.external_account_id,
    subscriptionKey: binding?.subscription_key ?? null,
    providerMetadata: account.provider_metadata ?? {},
  };
}

/**
 * Whether any other connected account still depends on the same
 * provider-side subscription, in any workspace.
 */
async function subscriptionStillNeeded(
  channel: string,
  ref: MetaAccountRef,
): Promise<boolean> {
  if (!ref.subscriptionKey) return false;
  const other = await db
    .selectFrom("channel_external_bindings")
    .select("id")
    .where("provider", "=", META_PROVIDER)
    .where("channel", "=", channel)
    .where("subscription_key", "=", ref.subscriptionKey)
    .where("state", "in", ["pending", "active"])
    .where((eb) =>
      eb.not(
        eb.and([
          eb("company_id", "=", ref.companyId),
          eb("channel_account_id", "=", ref.channelAccountId),
        ]),
      ),
    )
    .executeTakeFirst();
  return Boolean(other);
}

/** Stop Meta delivering for an account, when nothing else needs it. */
async function unsubscribeIfLast(
  module: MetaChannelModule,
  ref: MetaAccountRef,
  accessToken: string | null,
): Promise<boolean> {
  if (await subscriptionStillNeeded(module.channel, ref)) return true;
  if (!accessToken) return false;
  try {
    await module.unsubscribe(ref, accessToken);
    return true;
  } catch (error) {
    // Not fatal: the binding is already inactive, so whatever Meta still
    // delivers for this asset is acknowledged and dropped.
    logger.warn(
      {
        err: formatError(error),
        companyId: ref.companyId,
        channelAccountId: ref.channelAccountId,
      },
      "Meta webhook subscription could not be removed",
    );
    return false;
  }
}

export interface ConnectedMetaAccount {
  id: string;
  channel: Channel;
  provider: typeof META_PROVIDER;
  displayName: string;
  externalAccountId: string;
  displayAddress: string | null;
  username: string | null;
  status: "connected";
}

/**
 * Connect one Meta asset with credentials the operator pasted.
 *
 * The order matters. The identity is confirmed with Meta first; then the
 * account, its encrypted token and its global binding are written in one
 * transaction under the workspace's connection-slot lock; only then is Meta
 * asked to deliver, and the binding goes live last. A failure at any step
 * leaves nothing that receives or sends.
 */
export async function connectMetaAccount(
  context: MetaRequestContext,
  channel: string,
  rawInput: unknown,
  displayNameOverride?: string,
): Promise<ConnectedMetaAccount> {
  const module = await requireModule(context, channel);
  const parsed = module.connectSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new MetaAccountError(
      400,
      "Some of the details are missing or not in the expected format.",
      "META_INPUT_INVALID",
      {
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      },
    );
  }
  let identity: MetaConnectIdentity;
  try {
    identity = await module.resolveIdentity(parsed.data);
  } catch (error) {
    throw fromConnectError(metaConnectFailure(error));
  }
  const displayName = displayNameOverride?.trim() || identity.displayName;
  const scope = metaAccountScope(module.channel);
  const schemaName = await schemaNameOf(context.companyId);

  const accountId = await db.transaction().execute(async (trx) => {
    const tenant = tenantOf(trx, schemaName);
    // Taken unconditionally: it serializes the slot count against every
    // other connect in the workspace, and two connects of the same asset
    // against each other.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${context.companyId}, 0))`.execute(
      trx,
    );
    await lockExternalAsset(trx, module.channel, identity.externalAccountId);

    const existing = await tenant
      .selectFrom("channel_accounts")
      .select(["id", "status"])
      .where("channel", "=", module.channel)
      .where("provider", "=", META_PROVIDER)
      .where("external_scope_id", "=", scope)
      .where("external_account_id", "=", identity.externalAccountId)
      .where("archived_at", "is", null)
      .executeTakeFirst();
    if (existing?.status === "connected") {
      throw new MetaAccountError(
        409,
        "This account is already connected to this workspace",
        "META_ACCOUNT_ALREADY_CONNECTED",
      );
    }
    // The global rule: one asset, one account, in any workspace. Which
    // workspace holds it is not disclosed.
    const bound = await trx
      .selectFrom("channel_external_bindings")
      .select(["id", "company_id", "channel_account_id"])
      .where("provider", "=", META_PROVIDER)
      .where("channel", "=", module.channel)
      .where("external_account_id", "=", identity.externalAccountId)
      .where("state", "!=", "released")
      .executeTakeFirst();
    if (
      bound &&
      (bound.company_id !== context.companyId ||
        bound.channel_account_id !== existing?.id)
    ) {
      throw new MetaAccountError(
        409,
        "This account is already connected to another workspace. Disconnect it there first.",
        "META_ACCOUNT_BOUND_ELSEWHERE",
      );
    }
    if (!existing) {
      const max = await getMaxConnections(context.companyId);
      const used = await countUsedConnectionSlots(tenant);
      if (used >= max) {
        throw new MetaAccountError(
          402,
          "Connection limit reached for this plan",
          "MAX_CONNECTIONS_EXCEEDED",
          { used, max },
        );
      }
    }
    try {
      await module.beforeBind?.(tenant, identity);
    } catch (error) {
      if (error instanceof MetaConnectError) throw fromConnectError(error);
      throw error;
    }

    const id = existing?.id ?? crypto.randomUUID();
    if (existing) {
      await tenant
        .updateTable("channel_accounts")
        .set({
          display_name: displayName,
          status: "connecting",
          provider_status: null,
          provider_metadata: identity.providerMetadata,
          capabilities_revision: module.capabilitiesRevision,
          updated_at: new Date(),
        })
        .where("id", "=", id)
        .execute();
    } else {
      await tenant
        .insertInto("channel_accounts")
        .values({
          id,
          channel: module.channel,
          provider: META_PROVIDER,
          display_name: displayName,
          external_account_id: identity.externalAccountId,
          external_scope_id: scope,
          status: "connecting",
          provider_status: null,
          capabilities_revision: module.capabilitiesRevision,
          provider_metadata: identity.providerMetadata,
          legacy_whatsapp_connection_id: null,
          connected_by: context.userId,
          connected_at: null,
          last_sync_at: null,
          archived_at: null,
        })
        .execute();
    }
    await storeChannelCredential(
      tenant,
      context.companyId,
      id,
      META_ACCESS_TOKEN_CREDENTIAL,
      identity.accessToken,
    );
    if (bound) {
      await trx
        .updateTable("channel_external_bindings")
        .set({
          state: "pending",
          subscription_key: identity.subscriptionKey ?? null,
          updated_at: new Date(),
        })
        .where("id", "=", bound.id)
        .execute();
    } else {
      try {
        await trx
          .insertInto("channel_external_bindings")
          .values({
            provider: META_PROVIDER,
            channel: module.channel,
            external_account_id: identity.externalAccountId,
            subscription_key: identity.subscriptionKey ?? null,
            company_id: context.companyId,
            channel_account_id: id,
            state: "pending",
            released_at: null,
          })
          .execute();
      } catch (error) {
        // The advisory lock makes this unreachable; the index is the
        // guarantee if it ever is not.
        if (isUniqueViolation(error)) {
          throw new MetaAccountError(
            409,
            "This account is already connected to another workspace. Disconnect it there first.",
            "META_ACCOUNT_BOUND_ELSEWHERE",
          );
        }
        throw error;
      }
    }
    return id;
  });

  await activate(context, module, accountId, identity.accessToken, schemaName);
  return {
    id: accountId,
    channel: module.channel,
    provider: META_PROVIDER,
    displayName,
    externalAccountId: identity.externalAccountId,
    displayAddress: stringOrNull(identity.providerMetadata.displayAddress),
    username: stringOrNull(identity.providerMetadata.username),
    status: "connected",
  };
}

/** Ask Meta to deliver, then let deliveries in. Shared by connect and resume. */
async function activate(
  context: MetaRequestContext,
  module: MetaChannelModule,
  accountId: string,
  accessToken: string,
  schemaName: string,
): Promise<void> {
  const ref = await accountRef(context, accountId);
  try {
    await module.subscribe(ref, accessToken);
  } catch (error) {
    await context.tenantDb
      .updateTable("channel_accounts")
      .set({
        status: "error",
        provider_status: "webhook_subscription_failed",
        updated_at: new Date(),
      })
      .where("id", "=", accountId)
      .execute();
    const failure = metaConnectFailure(error);
    logger.warn(
      {
        err: formatError(error),
        companyId: context.companyId,
        channelAccountId: accountId,
      },
      "Meta webhook subscription failed",
    );
    throw new MetaAccountError(
      failure.status === 400 ? 502 : failure.status,
      failure.status === 400
        ? "Meta refused to subscribe this app to the account's webhooks. Check the access token's permissions, then try again."
        : failure.message,
      "META_SUBSCRIPTION_FAILED",
      { accountId },
    );
  }
  await db.transaction().execute(async (trx) => {
    const tenant = tenantOf(trx, schemaName);
    await tenant
      .updateTable("channel_accounts")
      .set({
        status: "connected",
        provider_status: null,
        connected_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", accountId)
      .execute();
    await trx
      .updateTable("channel_external_bindings")
      .set({ state: "active", updated_at: new Date() })
      .where("company_id", "=", context.companyId)
      .where("channel_account_id", "=", accountId)
      .where("state", "in", ["pending", "paused"])
      .execute();
  });
}

async function readToken(
  context: MetaRequestContext,
  accountId: string,
  tolerateMissingKey: boolean,
): Promise<string | null> {
  try {
    return await readChannelCredential(
      context.tenantDb,
      context.companyId,
      accountId,
      META_ACCESS_TOKEN_CREDENTIAL,
    );
  } catch (error) {
    if (!(error instanceof ChannelCredentialKeyError)) throw error;
    if (!tolerateMissingKey) {
      throw new MetaAccountError(503, "Channel credentials are unavailable");
    }
    logger.warn(
      {
        err: formatError(error),
        companyId: context.companyId,
        channelAccountId: accountId,
      },
      "Removing a Meta account whose credentials cannot be read",
    );
    return null;
  }
}

function requireKnownModule(account: MetaAccountRow): MetaChannelModule | null {
  return metaChannelModuleFor(account.channel) ?? null;
}

/**
 * Stop delivery without giving up the account.
 *
 * The binding is paused first, so from this moment anything Meta delivers
 * for the asset is dropped; the token stays encrypted at rest and the
 * account keeps its conversations, its slot and its name.
 */
export async function pauseMetaAccount(
  context: MetaRequestContext,
  account: MetaAccountRow,
): Promise<void> {
  if (account.status === "disabled") {
    throw new MetaAccountError(409, "Channel account is already disconnected");
  }
  const schemaName = await schemaNameOf(context.companyId);
  const ref = await accountRef(context, account.id);
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("channel_external_bindings")
      .set({ state: "paused", updated_at: new Date() })
      .where("company_id", "=", context.companyId)
      .where("channel_account_id", "=", account.id)
      .where("state", "in", ["pending", "active"])
      .execute();
    await tenantOf(trx, schemaName)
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
  const module = requireKnownModule(account);
  if (module) {
    await unsubscribeIfLast(
      module,
      ref,
      await readToken(context, account.id, true),
    );
  }
}

/** Put a paused (or failed) account back to work with its stored token. */
export async function resumeMetaAccount(
  context: MetaRequestContext,
  account: MetaAccountRow,
): Promise<void> {
  if (account.status === "connected") {
    throw new MetaAccountError(409, "Channel account is already connected");
  }
  const module = await requireModule(context, account.channel);
  const accessToken = await readToken(context, account.id, false);
  if (!accessToken) {
    throw new MetaAccountError(
      409,
      "The stored access token is unavailable. Remove this account and connect it again.",
    );
  }
  const schemaName = await schemaNameOf(context.companyId);
  const tenantAccount = await context.tenantDb
    .selectFrom("channel_accounts")
    .select("external_account_id")
    .where("id", "=", account.id)
    .executeTakeFirstOrThrow();
  const externalAccountId = tenantAccount.external_account_id;
  if (!externalAccountId) {
    throw new MetaAccountError(409, "This account has no provider identity");
  }
  await db.transaction().execute(async (trx) => {
    await lockExternalAsset(trx, module.channel, externalAccountId);
    const bound = await trx
      .selectFrom("channel_external_bindings")
      .select(["id", "company_id", "channel_account_id"])
      .where("provider", "=", META_PROVIDER)
      .where("channel", "=", module.channel)
      .where("external_account_id", "=", externalAccountId)
      .where("state", "!=", "released")
      .executeTakeFirst();
    if (
      !bound ||
      bound.company_id !== context.companyId ||
      bound.channel_account_id !== account.id
    ) {
      // An account always holds its binding until it is removed, so this is
      // a row another workspace took after an inconsistency. Never taken
      // back silently.
      throw new MetaAccountError(
        409,
        "This account is connected elsewhere now. Remove it here and connect it again.",
        "META_ACCOUNT_BOUND_ELSEWHERE",
      );
    }
    await trx
      .updateTable("channel_external_bindings")
      .set({ state: "pending", updated_at: new Date() })
      .where("id", "=", bound.id)
      .execute();
    await tenantOf(trx, schemaName)
      .updateTable("channel_accounts")
      .set({
        status: "connecting",
        provider_status: null,
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .execute();
  });
  await activate(context, module, account.id, accessToken, schemaName);
}

/**
 * Remove an account: release its binding, erase its token, archive it.
 *
 * Never refused for a provider-side reason. Removal is the one action an
 * operator still needs when the token is dead or the key that sealed it is
 * gone, and the released binding already stops every delivery.
 */
export async function removeMetaAccount(
  context: MetaRequestContext,
  account: MetaAccountRow,
): Promise<{ unsubscribed: boolean }> {
  const schemaName = await schemaNameOf(context.companyId);
  const accessToken = await readToken(context, account.id, true);
  let ref: MetaAccountRef | null = null;
  try {
    ref = await accountRef(context, account.id);
  } catch {
    ref = null;
  }
  await db.transaction().execute(async (trx) => {
    const tenant = tenantOf(trx, schemaName);
    await trx
      .updateTable("channel_external_bindings")
      .set({
        state: "released",
        released_at: new Date(),
        updated_at: new Date(),
      })
      .where("company_id", "=", context.companyId)
      .where("channel_account_id", "=", account.id)
      .where("state", "!=", "released")
      .execute();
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
  const module = requireKnownModule(account);
  const unsubscribed =
    module && ref ? await unsubscribeIfLast(module, ref, accessToken) : false;
  return { unsubscribed };
}

/**
 * Open a conversation with someone the account has not talked to yet.
 *
 * Nothing is sent. The person is recorded exactly as if they had written
 * first - an endpoint, a direct conversation and their place in it - through
 * the same processor a delivery goes through.
 */
export async function addMetaContact(
  context: MetaRequestContext,
  account: MetaAccountRow,
  lookup: { kind: "handle" | "phone"; value: string },
): Promise<{ conversationId: string; displayName: string | null }> {
  if (account.status !== "connected") {
    throw new MetaAccountError(409, "This account is not connected");
  }
  const module = await requireModule(context, account.channel);
  const capabilities = await resolveAdapterCapabilities(
    channelAdapterRegistry,
    module.channel,
    META_PROVIDER,
    {
      companyId: context.companyId,
      channelAccountId: account.id,
      now: new Date().toISOString(),
    },
  );
  const kinds = Array.isArray(capabilities.constraints.contactLookup)
    ? capabilities.constraints.contactLookup
    : [];
  if (
    !module.lookupContact ||
    !capabilities.outboundInitiation ||
    !kinds.includes(lookup.kind)
  ) {
    throw new MetaAccountError(
      400,
      "This channel cannot start a conversation that way",
    );
  }
  let match;
  try {
    match = await module.lookupContact(
      await accountRef(context, account.id),
      lookup,
      context.tenantDb,
    );
  } catch (error) {
    throw fromConnectError(metaConnectFailure(error));
  }
  const receivedAt = new Date().toISOString();
  const event = (
    kind: NormalizedChannelEvent["kind"],
    payload: unknown,
  ): NormalizedChannelEvent =>
    ({
      contractVersion: 1,
      // Derived from the content, so adding the same person twice is a no-op.
      eventId: `contact-add:${kind}:${createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex")
        .slice(0, 32)}`,
      companyId: context.companyId,
      channelAccountId: account.id,
      channel: module.channel,
      provider: META_PROVIDER,
      kind,
      receivedAt,
      payload,
    }) as unknown as NormalizedChannelEvent;
  const { endpoint, conversation } = match;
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
    throw new MetaAccountError(502, "The conversation could not be opened");
  }
  return {
    conversationId: created.id,
    displayName: endpoint.displayName ?? endpoint.addressDisplay ?? null,
  };
}

function fromConnectError(error: MetaConnectError): MetaAccountError {
  return new MetaAccountError(error.status, error.message, error.code);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
