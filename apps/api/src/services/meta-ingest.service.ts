import {
  type MetaRoutedDelivery,
  type MetaSkippedItem,
  sanitizeMetaValue,
} from "@wateaminbox/adapter-meta";
import { db, type TenantDatabase } from "@wateaminbox/database";
import {
  assertNormalizedChannelEvent,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import type { Kysely } from "kysely";
import {
  applyNormalizedChannelEvent,
  isDeterministicChannelEventFailure,
  reserveNormalizedChannelEvents,
} from "../channel-spine/application/event-processor.js";
import type { MetaChannelModule } from "../channel-spine/providers/meta/module.js";
import { createLogger, formatError } from "../lib/logger.js";
import { wakeChannelEventRetry } from "./channel-poller.js";
import {
  getChannelSpineWorkspaceAuthority,
  isChannelProviderEnabled,
} from "./channel-spine-authority.service.js";
import { isChannelSpineTenantReady } from "./channel-spine-readiness.service.js";
import {
  META_PROVIDER,
  META_TOKEN_INVALID_STATUS,
} from "./meta-account.service.js";
import { getTenantConnection } from "./tenant.service.js";

const logger = createLogger("MetaIngest");

/**
 * How long after it was written a `pending` binding still means "being
 * connected right now".
 *
 * Meta may deliver the moment the app is subscribed, a few hundred
 * milliseconds before the binding goes `active`. A delivery in that gap is
 * answered 503 so Meta sends it again, instead of being acknowledged and
 * lost. An older `pending` binding is a connect that never finished; asking
 * Meta to retry for it would only earn failures against the whole app.
 */
export const PENDING_BINDING_GRACE_MS = 2 * 60_000;

/**
 * How long one webhook request spends applying events before it answers.
 *
 * Every event is durably reserved first, so the answer never depends on
 * this: what is not applied in time is applied by the event retry poller
 * moments later. Meta asks for an answer within seconds and resends a
 * delivery it gave up waiting for.
 */
export const META_APPLY_BUDGET_MS = 4_000;

/**
 * The budget in effect. Tests raise it: they assert on what a delivery
 * stored as soon as the webhook has answered, and a loaded CI machine must
 * not turn that into a race with the retry poller.
 */
export const metaIngestSettings = { applyBudgetMs: META_APPLY_BUDGET_MS };

/**
 * How far ahead a reserved event is scheduled for the retry poller. Longer
 * than the apply budget, so the poller does not race the request that is
 * about to apply the same events itself.
 */
const RESERVATION_RETRY_DELAY_MS = 10_000;

/** What became of one account's share of a delivery. */
export type MetaDeliveryOutcome =
  /** Nothing to store here: unknown, paused, disabled or deleted. */
  | "dropped"
  /** Everything storable is durable (applied, or queued for retry). */
  | "stored"
  /** A fault that passes. Meta must send the delivery again. */
  | "retry";

interface ResolvedRoute {
  companyId: string;
  channelAccountId: string;
  tenantDb: Kysely<TenantDatabase>;
}

type RouteResolution =
  | { outcome: "dropped"; reason: string }
  | { outcome: "retry"; reason: string }
  | { outcome: "route"; route: ResolvedRoute };

/**
 * One webhook request's work, shared across every delivery in it.
 *
 * A batch of a thousand statuses for one number must not read the binding,
 * the workspace flags, the readiness marker and the account a thousand
 * times, so each asset is resolved once per request. Never reused across
 * requests: a pause must take effect on the next delivery.
 */
export class MetaIngestRequest {
  readonly #routes = new Map<string, Promise<RouteResolution>>();
  readonly #skipped = new Map<string, number>();
  readonly #deadline: number;
  #eventsStored = 0;
  #eventsDeferred = 0;
  #eventsRejected = 0;

  readonly #readAuthority: typeof getChannelSpineWorkspaceAuthority;

  constructor(
    readonly receivedAt: string,
    budgetMs: number = metaIngestSettings.applyBudgetMs,
    /** Injected in tests, to stand in for a database that cannot answer. */
    readAuthority: typeof getChannelSpineWorkspaceAuthority = getChannelSpineWorkspaceAuthority,
  ) {
    this.#deadline = Date.now() + budgetMs;
    this.#readAuthority = readAuthority;
  }

  /** Count something in the delivery that was not turned into an event. */
  skip(channel: string, skipped: MetaSkippedItem): void {
    const key = `${channel}:${skipped.item}:${skipped.reason}`;
    this.#skipped.set(key, (this.#skipped.get(key) ?? 0) + 1);
  }

  /** One log line for everything this request skipped. Never per item. */
  report(): void {
    if (this.#eventsDeferred > 0) wakeChannelEventRetry();
    if (this.#skipped.size === 0 && this.#eventsRejected === 0) return;
    logger.warn(
      {
        skipped: Object.fromEntries(this.#skipped),
        eventsStored: this.#eventsStored,
        eventsDeferred: this.#eventsDeferred,
        eventsRejected: this.#eventsRejected,
      },
      "Meta webhook delivery had items that were not stored",
    );
  }

  /**
   * Hand one account's share of a delivery to the event inbox.
   *
   * Never throws. Deterministic failures (an event PostgreSQL will never
   * take, a contract violation) are logged and dropped: asking Meta to send
   * the same bytes again fails the same way, and Meta disables a
   * subscription that keeps failing. Only an availability fault asks for a
   * redelivery.
   */
  async deliver(
    module: MetaChannelModule,
    delivery: MetaRoutedDelivery,
  ): Promise<MetaDeliveryOutcome> {
    let resolution: RouteResolution;
    try {
      resolution = await this.#route(module, delivery.externalAccountId);
    } catch (error) {
      // The lookups are plain reads; a failure here is the database.
      logger.error(
        { err: formatError(error), channel: module.channel },
        "Meta webhook delivery could not be routed",
      );
      return "retry";
    }
    if (resolution.outcome !== "route") {
      if (resolution.outcome === "retry") {
        logger.warn(
          { channel: module.channel, reason: resolution.reason },
          "Meta webhook delivery deferred to a redelivery",
        );
      } else {
        this.skip(module.channel, {
          item: "delivery",
          reason: resolution.reason,
        });
      }
      return resolution.outcome;
    }
    const { route } = resolution;
    const onSkip = (skipped: MetaSkippedItem) =>
      this.skip(module.channel, skipped);

    // What the normalizer needs from the workspace. It only reads the
    // database, so a failure here is a fault that passes (a restart, a lost
    // connection - which the driver raises without any error code): the
    // delivery is asked for again, never dropped.
    let prepared: Awaited<
      ReturnType<NonNullable<MetaChannelModule["prepareNormalization"]>>
    > = {};
    if (module.prepareNormalization) {
      try {
        prepared = await module.prepareNormalization(route, delivery);
      } catch (error) {
        if (isDeterministicChannelEventFailure(error)) {
          logger.warn(
            { err: formatError(error), companyId: route.companyId },
            "Meta webhook delivery could not be prepared and was dropped",
          );
          onSkip({ item: "delivery", reason: "preparation_failed" });
          return "dropped";
        }
        logger.error(
          { err: formatError(error), companyId: route.companyId },
          "Meta webhook delivery could not be prepared",
        );
        return "retry";
      }
    }
    let events: NormalizedChannelEvent[];
    try {
      events = module.adapter.normalizeDelivery(delivery, {
        companyId: route.companyId,
        channelAccountId: route.channelAccountId,
        receivedAt: this.receivedAt,
        onSkip,
        ...prepared,
      });
    } catch (error) {
      // Pure code over the delivery's own bytes: it throws the same way on
      // every redelivery.
      logger.warn(
        {
          err: formatError(error),
          companyId: route.companyId,
          channel: module.channel,
        },
        "Meta webhook delivery could not be normalized",
      );
      onSkip({ item: "delivery", reason: "normalization_failed" });
      return "dropped";
    }
    const outcome = await storeMetaEvents(route.tenantDb, events, {
      companyId: route.companyId,
      channel: module.channel,
      deadline: this.#deadline,
      onStored: (applied) => {
        this.#eventsStored += 1;
        if (!applied) this.#eventsDeferred += 1;
      },
      onRejected: () => {
        this.#eventsRejected += 1;
      },
    });
    if (outcome === "retry" || !module.reserveDeliveryFollowUp) return outcome;
    // What the channel applies itself, after the answer (echoes, receipts):
    // written durably here, before the delivery is acknowledged.
    try {
      await module.reserveDeliveryFollowUp(route.tenantDb, delivery, {
        companyId: route.companyId,
        channelAccountId: route.channelAccountId,
        receivedAt: this.receivedAt,
      });
      return "stored";
    } catch (error) {
      // Dropped only when the same bytes are certain to fail the same way:
      // data the database will never take, or a fault in this code. Anything
      // else - including a driver error that carries no code at all - is a
      // fault that passes, and Meta is asked to send the delivery again.
      if (
        isDeterministicChannelEventFailure(error) ||
        isProgrammingError(error)
      ) {
        logger.error(
          {
            err: formatError(error),
            companyId: route.companyId,
            channel: module.channel,
          },
          "Meta webhook follow-up work could not be reserved and was dropped",
        );
        onSkip({ item: "follow_up", reason: "reservation_failed" });
        return outcome;
      }
      logger.error(
        { err: formatError(error), companyId: route.companyId },
        "Meta webhook follow-up work could not be reserved",
      );
      return "retry";
    }
  }

  #route(
    module: MetaChannelModule,
    externalAccountId: string,
  ): Promise<RouteResolution> {
    const key = `${module.channel}:${externalAccountId}`;
    let resolution = this.#routes.get(key);
    if (!resolution) {
      resolution = resolveRoute(module, externalAccountId, this.#readAuthority);
      this.#routes.set(key, resolution);
      // A failed lookup is not remembered: the next delivery asks again.
      resolution.catch(() => this.#routes.delete(key));
    }
    return resolution;
  }
}

async function resolveRoute(
  module: MetaChannelModule,
  externalAccountId: string,
  readAuthority: typeof getChannelSpineWorkspaceAuthority,
): Promise<RouteResolution> {
  const binding = await db
    .selectFrom("channel_external_bindings as binding")
    .leftJoin("companies as company", "company.id", "binding.company_id")
    .select([
      "binding.id",
      "binding.company_id",
      "binding.channel_account_id",
      "binding.state",
      "binding.updated_at",
      "company.status as company_status",
    ])
    .where("binding.provider", "=", META_PROVIDER)
    .where("binding.channel", "=", module.channel)
    .where("binding.external_account_id", "=", externalAccountId)
    .where("binding.state", "!=", "released")
    .executeTakeFirst();
  // An asset nobody here has connected.
  if (!binding) return { outcome: "dropped", reason: "asset_not_connected" };
  if (!binding.company_status || binding.company_status === "deleted") {
    // The workspace is gone and nothing can be written to it. Its claim on
    // the asset is given up here too, so another workspace can connect it.
    await db
      .updateTable("channel_external_bindings")
      .set({
        state: "released",
        released_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", binding.id)
      .where("state", "!=", "released")
      .execute();
    return { outcome: "dropped", reason: "workspace_deleted" };
  }
  // A suspended workspace keeps its accounts (it may come back) but takes in
  // nothing while suspended. Acknowledged, not retried: a suspension lasts
  // far longer than Meta's retry window.
  if (binding.company_status !== "active") {
    return { outcome: "dropped", reason: "workspace_suspended" };
  }
  if (binding.state === "paused") {
    return { outcome: "dropped", reason: "account_paused" };
  }
  if (binding.state === "pending") {
    return Date.now() - new Date(binding.updated_at).getTime() <
      PENDING_BINDING_GRACE_MS
      ? { outcome: "retry", reason: "account_activating" }
      : { outcome: "dropped", reason: "account_not_activated" };
  }

  const authority = await readAuthority(binding.company_id);
  // The flags could not be read. That is not "this workspace is off".
  if (authority.source === "unavailable") {
    return { outcome: "retry", reason: "authority_unavailable" };
  }
  if (
    authority.writeAuthority !== "neutral" ||
    !isChannelProviderEnabled(authority, META_PROVIDER)
  ) {
    return { outcome: "dropped", reason: "provider_not_enabled" };
  }
  const tenantDb = getTenantConnection(binding.company_id);
  // Not ready is a state that passes; let Meta send it again.
  if (!(await isChannelSpineTenantReady(tenantDb, binding.company_id))) {
    return { outcome: "retry", reason: "tenant_not_ready" };
  }
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select([
      "id",
      "channel",
      "provider",
      "status",
      "provider_status",
      "archived_at",
      "external_account_id",
    ])
    .where("id", "=", binding.channel_account_id)
    .executeTakeFirst();
  // The binding is the route; the account row must agree with it in every
  // respect before a single event is written to this workspace.
  if (
    !account ||
    account.archived_at ||
    account.provider !== META_PROVIDER ||
    account.channel !== module.channel ||
    account.external_account_id !== externalAccountId
  ) {
    return { outcome: "dropped", reason: "account_mismatch" };
  }
  // An account whose token Meta stopped accepting cannot send, but Meta
  // still delivers to it; customers' messages are kept while the operator
  // replaces the token.
  const receiving =
    account.status === "connected" ||
    (account.status === "error" &&
      account.provider_status === META_TOKEN_INVALID_STATUS);
  if (!receiving)
    return { outcome: "dropped", reason: "account_not_connected" };
  return {
    outcome: "route",
    route: {
      companyId: binding.company_id,
      channelAccountId: account.id,
      tenantDb,
    },
  };
}

/**
 * A fault in this code rather than in anything it talks to. The language
 * raises these for a bug (a property of `undefined`, an invalid length); a
 * database or network failure is never one of them.
 */
function isProgrammingError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  );
}

export interface StoreMetaEventsOptions {
  companyId: string;
  channel: string;
  /** `Date.now()` after which events are left to the retry poller. */
  deadline?: number;
  onStored?: (applied: boolean) => void;
  onRejected?: () => void;
}

/**
 * Make a delivery's events durable, then apply as many as time allows.
 *
 * Reserve first, in one statement: once that commits the delivery can be
 * acknowledged whatever happens next. Applying follows in delivery order
 * until the deadline; the rest is picked up by the event retry poller.
 */
export async function storeMetaEvents(
  tenantDb: Kysely<TenantDatabase>,
  rawEvents: readonly NormalizedChannelEvent[],
  options: StoreMetaEventsOptions,
): Promise<MetaDeliveryOutcome> {
  const reject = (event: NormalizedChannelEvent, error: unknown) => {
    options.onRejected?.();
    logger.error(
      {
        err: formatError(error),
        companyId: options.companyId,
        channel: options.channel,
        eventId: event.eventId,
        kind: event.kind,
      },
      "Meta webhook event cannot be stored and was dropped",
    );
  };
  // The last line of defence against text PostgreSQL rejects, for a string a
  // channel module read without the shared helper.
  const events: NormalizedChannelEvent[] = [];
  for (const raw of rawEvents) {
    const event = sanitizeMetaValue(raw);
    try {
      assertNormalizedChannelEvent(event);
      events.push(event);
    } catch (error) {
      reject(raw, error);
    }
  }
  if (events.length === 0) return rawEvents.length === 0 ? "dropped" : "stored";

  const notBefore = new Date(Date.now() + RESERVATION_RETRY_DELAY_MS);
  // The events that are new to the inbox. One that is already there (Meta
  // sent the delivery twice) keeps its stored form and its place in the
  // queue: it was applied, or the retry poller will apply it. Applying this
  // copy over it could only make things worse - what a delivery normalizes
  // to can depend on what the workspace knew at the time.
  const fresh: NormalizedChannelEvent[] = [];
  const reserve = async (batch: readonly NormalizedChannelEvent[]) => {
    const inserted = await reserveNormalizedChannelEvents(
      tenantDb,
      batch,
      notBefore,
    );
    for (const event of batch) {
      if (inserted.has(event.eventId)) fresh.push(event);
    }
  };
  try {
    await reserve(events);
  } catch (error) {
    if (!isDeterministicChannelEventFailure(error)) {
      logger.error(
        { err: formatError(error), companyId: options.companyId },
        "Meta webhook events could not be reserved",
      );
      return "retry";
    }
    // One event in the batch is unstorable. Find it; keep the others.
    for (const event of events) {
      try {
        await reserve([event]);
      } catch (single) {
        if (!isDeterministicChannelEventFailure(single)) {
          logger.error(
            { err: formatError(single), companyId: options.companyId },
            "Meta webhook events could not be reserved",
          );
          return "retry";
        }
        reject(event, single);
      }
    }
  }
  for (const event of fresh) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      options.onStored?.(false);
      continue;
    }
    try {
      await applyNormalizedChannelEvent(tenantDb, event, { reserved: true });
      options.onStored?.(true);
    } catch {
      // Reserved, so the failure is recorded on the row and the retry
      // poller owns it from here (a status that overtook its message, say).
      options.onStored?.(false);
    }
  }
  return "stored";
}
