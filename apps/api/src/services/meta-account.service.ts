import { sanitizeMetaValue } from "@wateaminbox/adapter-meta";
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

export {
  META_TOKEN_INVALID_STATUS,
  markMetaTokenInvalid,
} from "../channel-spine/providers/meta/shared.js";
import { channelAdapterRegistry } from "../channel-spine/registry.js";
import { metaIngressBaseUrl } from "../lib/channel-ingress-url.js";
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
  return `${metaIngressBaseUrl()}/api/channel-ingress/meta`;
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

/**
 * Run `work` while holding the lock of one provider-side webhook
 * subscription.
 *
 * Several accounts can share a subscription (every number of a WhatsApp
 * Business Account does), and it is switched on by one Graph call and off by
 * another. Unserialised, "is anyone else still using it?" followed by the
 * DELETE can interleave with a sibling's subscribe, leaving that sibling
 * shown as connected and receiving nothing. The lock is held across the
 * Graph call on purpose: the call is bounded by the Graph client's timeout,
 * and this runs only when an operator connects, pauses or removes an
 * account.
 */
async function withSubscriptionLock<T>(
  ref: Pick<MetaAccountRef, "subscriptionKey" | "externalAccountId">,
  work: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  const key = subscriptionLockKey(ref);
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 3))`.execute(
      trx,
    );
    return work(trx);
  });
}

/**
 * Not per channel: Messenger and Instagram on one Facebook Page share the
 * Page's app installation (key `page:<pageId>`), and a change made through
 * one must be serialised with a change made through the other.
 */
function subscriptionLockKey(
  ref: Pick<MetaAccountRef, "subscriptionKey" | "externalAccountId">,
): string {
  return `meta-subscription:${ref.subscriptionKey ?? ref.externalAccountId}`;
}

/**
 * The same lock, taken only if it is free. `busy` means another request is
 * subscribing or unsubscribing this very subscription right now.
 */
async function trySubscriptionLock<T>(
  ref: Pick<MetaAccountRef, "subscriptionKey" | "externalAccountId">,
  work: (trx: Transaction<Database>) => Promise<T>,
): Promise<{ busy: true } | { busy: false; value: T }> {
  const key = subscriptionLockKey(ref);
  return db.transaction().execute(async (trx) => {
    const lock = await sql<{
      locked: boolean;
    }>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 3)) AS locked`.execute(
      trx,
    );
    if (!lock.rows[0]?.locked) return { busy: true as const };
    return { busy: false as const, value: await work(trx) };
  });
}

async function accountRef(
  context: Pick<MetaRequestContext, "tenantDb" | "companyId">,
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
 * provider-side subscription, in any workspace that still exists and on
 * any channel: a Page's installation serves its Messenger account and its
 * Instagram account alike.
 */
async function subscriptionStillNeeded(
  database: Kysely<Database>,
  ref: MetaAccountRef,
): Promise<boolean> {
  if (!ref.subscriptionKey) return false;
  const other = await database
    .selectFrom("channel_external_bindings as binding")
    .innerJoin("companies as company", "company.id", "binding.company_id")
    .select("binding.id")
    .where("binding.provider", "=", META_PROVIDER)
    .where("binding.subscription_key", "=", ref.subscriptionKey)
    .where("binding.state", "in", ["pending", "active"])
    .where("company.status", "!=", "deleted")
    .where((eb) =>
      eb.not(
        eb.and([
          eb("binding.company_id", "=", ref.companyId),
          eb("binding.channel_account_id", "=", ref.channelAccountId),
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
  try {
    // Not waited for. Whoever holds the lock is subscribing or unsubscribing
    // this subscription and reads the bindings as they are now, this
    // account's change included: a sibling that connects needs the
    // subscription kept, and an activation that lost a race to this very
    // request takes the subscription down itself. Waiting would only make a
    // pause or a removal as slow as someone else's call to Meta.
    const outcome = await trySubscriptionLock(ref, async (trx) => {
      // Read under the lock: a sibling that is connecting has either written
      // its binding already (and is counted here) or will subscribe again
      // once this returns.
      if (await subscriptionStillNeeded(trx, ref)) return true;
      // This very account may have been resumed while the caller waited.
      const own = await trx
        .selectFrom("channel_external_bindings")
        .select("id")
        .where("company_id", "=", ref.companyId)
        .where("channel_account_id", "=", ref.channelAccountId)
        .where("state", "in", ["pending", "active"])
        .executeTakeFirst();
      if (own) return true;
      if (!accessToken) return false;
      await module.unsubscribe(ref, accessToken);
      return true;
    });
    return outcome.busy ? false : outcome.value;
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

/** Answered when another request changed the account while this one ran. */
function lostRace(): MetaAccountError {
  return new MetaAccountError(
    409,
    "This account was changed by someone else while it was being connected. Check its state and try again.",
    "META_ACCOUNT_STATE_CHANGED",
  );
}

/**
 * Refuse to give a deleted workspace an account.
 *
 * The row stays share-locked until the transaction ends, so a deletion is
 * either seen here or happens after this binding is committed, where the
 * release of the workspace's accounts finds it. Suspension is not a deletion
 * and is not refused here.
 */
async function lockLiveWorkspace(
  trx: Transaction<Database>,
  companyId: string,
): Promise<boolean> {
  const company = await trx
    .selectFrom("companies")
    .select("status")
    .where("id", "=", companyId)
    .forShare()
    .executeTakeFirst();
  return Boolean(company) && company?.status !== "deleted";
}

function workspaceGone(): MetaAccountError {
  return new MetaAccountError(404, "This workspace no longer exists");
}

interface ReleasedBinding {
  channel: string;
  ref: MetaAccountRef;
  /** For the unsubscribe call; no longer stored. Null when unreadable. */
  accessToken: string | null;
}

/**
 * Give up one binding of a deleted workspace and erase its token, together.
 *
 * One transaction on purpose: a live binding is the only record that a
 * deleted workspace still has something to clean up, so it must not be
 * released while the token is still stored. The caller holds the asset lock.
 * Answers null when there is nothing to do: already released, or the
 * workspace is not deleted.
 */
async function releaseBindingOfDeletedWorkspace(
  trx: Transaction<Database>,
  bindingId: string,
): Promise<ReleasedBinding | null> {
  const binding = await trx
    .selectFrom("channel_external_bindings as binding")
    .innerJoin("companies as company", "company.id", "binding.company_id")
    .select([
      "binding.channel",
      "binding.external_account_id",
      "binding.subscription_key",
      "binding.company_id",
      "binding.channel_account_id",
      "company.schema_name",
    ])
    .where("binding.id", "=", bindingId)
    .where("binding.state", "!=", "released")
    .where("company.status", "=", "deleted")
    .forUpdate("binding")
    .executeTakeFirst();
  if (!binding) return null;
  const accountId = binding.channel_account_id;
  let accessToken: string | null = null;
  let providerMetadata: MetaAccountRef["providerMetadata"] = {};
  // A workspace whose schema was dropped still gives up its claim.
  const stored = await sql<{ present: boolean }>`
    SELECT to_regclass(format('%I.channel_account_credentials', ${binding.schema_name}::text)) IS NOT NULL
      AS present`.execute(trx);
  if (stored.rows[0]?.present) {
    const tenant = tenantOf(trx, binding.schema_name);
    try {
      accessToken = await readChannelCredential(
        tenant,
        binding.company_id,
        accountId,
        META_ACCESS_TOKEN_CREDENTIAL,
      );
    } catch {
      // A token no key opens is erased all the same. A failed query is not
      // hidden by this: it aborts the transaction, so the next statement
      // throws and everything is retried.
    }
    await tenant
      .deleteFrom("channel_account_credentials")
      .where("channel_account_id", "=", accountId)
      .execute();
    const account = await tenant
      .updateTable("channel_accounts")
      .set({
        status: "disabled",
        provider_status: "workspace_deleted",
        connected_at: null,
        updated_at: new Date(),
      })
      .where("id", "=", accountId)
      .where("archived_at", "is", null)
      .returning("provider_metadata")
      .executeTakeFirst();
    providerMetadata = account?.provider_metadata ?? {};
  }
  await trx
    .updateTable("channel_external_bindings")
    .set({ state: "released", released_at: new Date(), updated_at: new Date() })
    .where("id", "=", bindingId)
    .execute();
  return {
    channel: binding.channel,
    ref: {
      companyId: binding.company_id,
      channelAccountId: accountId,
      externalAccountId: binding.external_account_id,
      subscriptionKey: binding.subscription_key,
      providerMetadata,
    },
    accessToken,
  };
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

  const takenOver: ReleasedBinding[] = [];
  const accountId = await db.transaction().execute(async (trx) => {
    const tenant = tenantOf(trx, schemaName);
    // Taken unconditionally: it serializes the slot count against every
    // other connect in the workspace, and two connects of the same asset
    // against each other.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${context.companyId}, 0))`.execute(
      trx,
    );
    await lockExternalAsset(trx, module.channel, identity.externalAccountId);
    if (!(await lockLiveWorkspace(trx, context.companyId))) {
      throw workspaceGone();
    }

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
    let bound = await trx
      .selectFrom("channel_external_bindings as binding")
      .innerJoin("companies as company", "company.id", "binding.company_id")
      .select([
        "binding.id",
        "binding.company_id",
        "binding.channel_account_id",
        "company.status as company_status",
      ])
      .where("binding.provider", "=", META_PROVIDER)
      .where("binding.channel", "=", module.channel)
      .where("binding.external_account_id", "=", identity.externalAccountId)
      .where("binding.state", "!=", "released")
      .executeTakeFirst();
    if (
      bound &&
      bound.company_id !== context.companyId &&
      bound.company_status === "deleted"
    ) {
      // Held by a workspace that was deleted: nobody can disconnect it
      // there any more, so it is not a claim. Its token goes with it.
      const released = await releaseBindingOfDeletedWorkspace(trx, bound.id);
      if (released) takenOver.push(released);
      bound = undefined;
    }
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

  for (const released of takenOver) {
    // A no-op when both accounts depend on the same subscription, which is
    // the usual case: the new binding already counts as a user of it.
    await unsubscribeIfLast(module, released.ref, released.accessToken);
  }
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

/**
 * Ask Meta to deliver, then let deliveries in. Shared by connect and resume.
 *
 * The caller left the account `connecting` and its binding `pending`. Only
 * that exact state is promoted: an operator who paused or removed the
 * account while Meta was being asked keeps what they did, and this request
 * answers 409 instead of quietly switching delivery back on.
 */
async function activate(
  context: MetaRequestContext,
  module: MetaChannelModule,
  accountId: string,
  accessToken: string,
  schemaName: string,
): Promise<void> {
  const ref = await accountRef(context, accountId);
  const stillPending = (trx: Transaction<Database>) =>
    trx
      .selectFrom("channel_external_bindings")
      .select("id")
      .where("company_id", "=", context.companyId)
      .where("channel_account_id", "=", accountId)
      .where("state", "=", "pending")
      .executeTakeFirst();
  let subscribeError: unknown;
  let raced = false;
  await withSubscriptionLock(ref, async (trx) => {
    // Paused or removed before Meta was even asked: nothing to switch on.
    if (!(await stillPending(trx))) {
      raced = true;
      return;
    }
    try {
      await module.subscribe(ref, accessToken);
    } catch (error) {
      subscribeError = error;
      return;
    }
    await lockExternalAsset(trx, module.channel, ref.externalAccountId);
    // Deleted while Meta was being asked: the release of the workspace's
    // accounts takes the binding and the subscription down.
    if (!(await lockLiveWorkspace(trx, context.companyId))) throw lostRace();
    const tenant = tenantOf(trx, schemaName);
    const connected = await tenant
      .updateTable("channel_accounts")
      .set({
        status: "connected",
        provider_status: null,
        connected_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", accountId)
      .where("status", "=", "connecting")
      .where("archived_at", "is", null)
      .executeTakeFirst();
    const activated =
      Number(connected.numUpdatedRows ?? 0n) === 0
        ? null
        : await trx
            .updateTable("channel_external_bindings")
            .set({ state: "active", updated_at: new Date() })
            .where("company_id", "=", context.companyId)
            .where("channel_account_id", "=", accountId)
            .where("state", "=", "pending")
            .executeTakeFirst();
    if (!activated || Number(activated.numUpdatedRows ?? 0n) === 0) {
      // Rolls the account update back with it.
      throw lostRace();
    }
  }).catch((error) => {
    if (error instanceof MetaAccountError) {
      raced = true;
      return;
    }
    throw error;
  });
  if (raced) {
    // Whoever changed the account owns its state now. If that left nothing
    // using the subscription this request just (re)created, take it down.
    await unsubscribeIfLast(module, ref, accessToken);
    throw lostRace();
  }
  if (subscribeError !== undefined) {
    await db.transaction().execute(async (trx) => {
      await tenantOf(trx, schemaName)
        .updateTable("channel_accounts")
        .set({
          status: "error",
          provider_status: "webhook_subscription_failed",
          updated_at: new Date(),
        })
        .where("id", "=", accountId)
        .where("status", "=", "connecting")
        .where("archived_at", "is", null)
        .execute();
      // No longer "being connected": a delivery for this asset is dropped,
      // not held for a redelivery, and the account stops counting as a user
      // of a shared subscription. Resume and reconnect both start from here.
      await trx
        .updateTable("channel_external_bindings")
        .set({ state: "paused", updated_at: new Date() })
        .where("company_id", "=", context.companyId)
        .where("channel_account_id", "=", accountId)
        .where("state", "=", "pending")
        .execute();
    });
    const failure = metaConnectFailure(subscribeError);
    logger.warn(
      {
        err: formatError(subscribeError),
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
    await lockExternalAsset(trx, account.channel, ref.externalAccountId);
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
      .where("archived_at", "is", null)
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
      "The stored access token is unavailable. Connect this account again with a new access token; its conversations are kept.",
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
    if (!(await lockLiveWorkspace(trx, context.companyId))) {
      throw workspaceGone();
    }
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
    // Only an account that is still there and still not connected: a
    // removal or another resume that got in first is not undone.
    const resumed = await tenantOf(trx, schemaName)
      .updateTable("channel_accounts")
      .set({
        status: "connecting",
        provider_status: null,
        updated_at: new Date(),
      })
      .where("id", "=", account.id)
      .where("archived_at", "is", null)
      .where("status", "!=", "connected")
      .executeTakeFirst();
    if (Number(resumed.numUpdatedRows ?? 0n) === 0) throw lostRace();
    await trx
      .updateTable("channel_external_bindings")
      .set({ state: "pending", updated_at: new Date() })
      .where("id", "=", bound.id)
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
    if (ref)
      await lockExternalAsset(trx, account.channel, ref.externalAccountId);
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
  // JSON-clean, so a retried event has the fingerprint it was stored with.
  const { endpoint, conversation } = sanitizeMetaValue(match);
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

/**
 * Give up everything a deleted workspace holds at Meta.
 *
 * Deleting a workspace is a soft delete: its schema stays, so nothing
 * cascades. Left alone, its bindings would keep routing customers' messages
 * into a workspace nobody can open, and would refuse the same number or Page
 * to every other workspace with "disconnect it there first" - which is no
 * longer possible. So the bindings are released and the tokens erased here;
 * unsubscribing is best effort, as it is for a removal.
 *
 * Safe to repeat and to run concurrently. Never throws: the workspace is
 * already deleted. A binding that could not be released keeps its token and
 * stays live, which is what makes the deleted-workspace sweep try it again.
 * Does nothing for a workspace that is not deleted.
 */
export async function releaseMetaAccountsOfCompany(
  companyId: string,
): Promise<void> {
  try {
    const bindings = await db
      .selectFrom("channel_external_bindings")
      .select(["id", "channel", "external_account_id"])
      .where("provider", "=", META_PROVIDER)
      .where("company_id", "=", companyId)
      .where("state", "!=", "released")
      .execute();
    for (const binding of bindings) {
      let released: ReleasedBinding | null;
      try {
        released = await db.transaction().execute(async (trx) => {
          await lockExternalAsset(
            trx,
            binding.channel,
            binding.external_account_id,
          );
          return releaseBindingOfDeletedWorkspace(trx, binding.id);
        });
      } catch (error) {
        logger.error(
          { err: formatError(error), companyId, bindingId: binding.id },
          "Could not release a deleted workspace's Meta account; it will be retried",
        );
        continue;
      }
      // Only after the token is gone: Meta being unreachable must not keep
      // it stored.
      const module = released && metaChannelModuleFor(released.channel);
      if (released && module) {
        await unsubscribeIfLast(module, released.ref, released.accessToken);
      }
    }
  } catch (error) {
    logger.error(
      { err: formatError(error), companyId },
      "Could not release a deleted workspace's Meta accounts",
    );
  }
}

/**
 * Deleted workspaces that still hold a Meta binding, and so a stored token.
 *
 * `deleteCompany` releases its own. This finds the rest: a workspace whose
 * status was set to `deleted` by something other than this API, and one
 * whose release failed or was cut short by a restart.
 */
export async function deletedWorkspacesHoldingMetaAccounts(): Promise<
  string[]
> {
  const rows = await db
    .selectFrom("channel_external_bindings as binding")
    .innerJoin("companies as company", "company.id", "binding.company_id")
    .select("binding.company_id")
    .distinct()
    .where("binding.provider", "=", META_PROVIDER)
    .where("binding.state", "!=", "released")
    .where("company.status", "=", "deleted")
    .execute();
  return rows.map((row) => row.company_id);
}

function fromConnectError(error: MetaConnectError): MetaAccountError {
  return new MetaAccountError(error.status, error.message, error.code);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
