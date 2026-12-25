import type {
  MetaChannelAdapter,
  MetaNormalizationContext,
  MetaRoutedDelivery,
  MetaWebhookObject,
} from "@wateaminbox/adapter-meta";
import type { TenantDatabase } from "@wateaminbox/database";
import type { Channel } from "@wateaminbox/shared";
import type { Kysely, Transaction } from "kysely";
import type { z } from "zod";

/**
 * A refusal to connect, already worded for the operator.
 *
 * Thrown by a channel module's hooks. `message` is shown as it is, so it
 * must say what to do and must never contain a credential.
 */
export class MetaConnectError extends Error {
  constructor(
    readonly status: 400 | 409 | 502 | 503,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "MetaConnectError";
  }
}

/** What a channel module learned about the asset being connected. */
export interface MetaConnectIdentity {
  /**
   * The ID webhooks name this account by, and the key of its global binding:
   * a WhatsApp phone number ID, a Page ID, an Instagram account ID.
   */
  externalAccountId: string;
  /**
   * The provider-side webhook subscription this account depends on, when
   * several accounts can share one: every number of a WhatsApp Business
   * Account shares the account's subscription, and a Page's Messenger and
   * Instagram accounts share the Page's app installation. The key is
   * compared across channels, so channels that share a subscription must
   * return the same key (`metaPageSubscriptionKey`). The subscription is
   * removed only when the last account using it goes. Omit when each
   * account has its own.
   */
  subscriptionKey?: string;
  /** The name the account is listed under unless the operator gave one. */
  displayName: string;
  /** The token to store, encrypted, as this account's credential. */
  accessToken: string;
  /**
   * Stored on the account. Two keys are read by the account list:
   * `username` (shown as `@username`) and `displayAddress` (shown as it is,
   * e.g. a phone number). Never put a secret here.
   */
  providerMetadata: Record<string, unknown>;
}

/** A connected account, as the lifecycle hooks see it. */
export interface MetaAccountRef {
  companyId: string;
  channelAccountId: string;
  externalAccountId: string;
  subscriptionKey: string | null;
  providerMetadata: Record<string, unknown>;
}

export interface MetaAttachmentRequest extends MetaAccountRef {
  accessToken: string;
  /** `message_attachments.provider_attachment_id`, as the normalizer set it. */
  providerAttachmentId: string;
  maxBytes: number;
}

export interface MetaAvatarRequest extends MetaAccountRef {
  accessToken: string;
  /** The endpoint's `external_id`. */
  externalId: string;
  maxBytes: number;
}

/** The result of looking a person up to start a conversation with them. */
export interface MetaContactMatch {
  endpoint: {
    externalId: string;
    identityScope: string;
    endpointKind: string;
    displayName?: string;
    addressDisplay?: string;
    normalizedAddress?: string;
  };
  conversation: {
    externalThreadId: string;
    clientThreadKey: string;
    kind: "direct";
  };
}

/**
 * Everything the application needs to know about one Meta channel.
 *
 * The generic code (connect, pause, resume, remove, the webhook, attachment
 * and avatar queues) is written once against this interface. A channel adds
 * one file that builds its module and one line in `modules.ts`.
 */
export interface MetaChannelModule {
  readonly channel: Channel;
  /** The webhook `object` whose deliveries this channel reads. */
  readonly webhookObject: MetaWebhookObject;
  readonly adapter: MetaChannelAdapter;
  /** Stored as the account's `capabilities_revision`. */
  readonly capabilitiesRevision: string;
  /**
   * The connect request body. Validated before any hook runs. Keep every
   * field bounded: this is unauthenticated-shaped input from a form.
   */
  readonly connectSchema: z.ZodType<Record<string, unknown>>;

  /**
   * Check the pasted IDs and token against the Graph API and describe the
   * asset. Throw {@link MetaConnectError} for anything the operator can fix;
   * any other error is reported as "Meta could not be reached".
   */
  resolveIdentity(input: Record<string, unknown>): Promise<MetaConnectIdentity>;

  /**
   * A last check inside the transaction that creates the account, for rules
   * that need the workspace's own data (WhatsApp refuses a number that is
   * already linked as a device). Throw {@link MetaConnectError} to refuse.
   */
  beforeBind?(
    tenant: Transaction<TenantDatabase>,
    identity: MetaConnectIdentity,
  ): Promise<void>;

  /**
   * Look up what the normalizer needs from the workspace before it reads a
   * delivery (WhatsApp: which stored customer each identifier in the
   * delivery belongs to). The result is merged into the normalization
   * context. Omit when the channel needs nothing. A database failure may
   * be thrown as it is; the delivery is then retried.
   */
  prepareNormalization?(
    route: {
      companyId: string;
      channelAccountId: string;
      tenantDb: Kysely<TenantDatabase>;
    },
    delivery: MetaRoutedDelivery,
  ): Promise<Partial<Pick<MetaNormalizationContext, "identities">>>;

  /** Subscribe the app to this asset's webhooks. Idempotent. */
  subscribe(account: MetaAccountRef, accessToken: string): Promise<void>;

  /**
   * Remove the webhook subscription. Called only when no other connected
   * account shares `subscriptionKey`. A failure is logged, not fatal:
   * deliveries for an unbound asset are dropped by the webhook anyway.
   */
  unsubscribe(account: MetaAccountRef, accessToken: string): Promise<void>;

  /** Reserve additional durable work before acknowledging a routed delivery. */
  reserveDeliveryFollowUp?(
    tenantDb: Kysely<TenantDatabase>,
    delivery: MetaRoutedDelivery,
    context: MetaNormalizationContext,
  ): Promise<void>;

  /** Download one inbound attachment's bytes. */
  downloadAttachment(
    request: MetaAttachmentRequest,
  ): Promise<{ data: Uint8Array; contentType?: string; fileName?: string }>;

  /**
   * A person's profile picture, or null when they have none. Omit when the
   * channel cannot provide one (WhatsApp does not).
   */
  fetchAvatar?(request: MetaAvatarRequest): Promise<Uint8Array | null>;

  /**
   * Find someone this account has not talked to yet, to start a conversation
   * with them. Omit when the channel cannot initiate. Throw
   * {@link MetaConnectError} for input the operator can fix.
   */
  lookupContact?(
    account: MetaAccountRef,
    lookup: { kind: "handle" | "phone"; value: string },
    tenantDb: Kysely<TenantDatabase>,
  ): Promise<MetaContactMatch>;
}
