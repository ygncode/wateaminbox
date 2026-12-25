import type {
  CapabilityContext,
  Channel,
  ChannelActionIntent,
  ChannelAdapter,
  NormalizedChannelEvent,
  OutboundMessageIntent,
  ProviderActionResult,
  ProviderIngress,
  ProviderSendResult,
  ResolvedCapabilities,
} from "@wateaminbox/shared";
import {
  META_SIGNATURE_HEADER,
  MetaIngressVerificationError,
  metaHeaderValue,
  verifyMetaSignature,
} from "./signature.js";
import {
  type MetaRoutedDelivery,
  type MetaSkipReporter,
  type MetaWebhookEntry,
  type MetaWebhookObject,
  MetaWebhookPayloadError,
  parseMetaWebhook,
} from "./webhook.js";

/**
 * The person an identifier in a delivery belongs to, as the host already
 * files them.
 *
 * Some channels name one person by more than one identifier (WhatsApp: a
 * phone number and a business-scoped user ID, either of which may be absent
 * from a given webhook). The host owns the record of which identifiers are
 * the same person; a normalizer only asks.
 */
export interface MetaResolvedIdentity {
  /** The `externalId` of the person's endpoint, and their thread's ID. */
  externalId: string;
  /** Their phone number in international digits, when the host knows it. */
  phone?: string;
}

export interface MetaNormalizationContext {
  companyId: string;
  channelAccountId: string;
  receivedAt: string;
  /**
   * Told about every item of the delivery that was not turned into an
   * event, so the host can count and log it. Optional: without it a
   * normalizer still skips, it just cannot say so.
   */
  onSkip?: MetaSkipReporter;
  /**
   * Identities the host resolved for this delivery, by every identifier that
   * names the person. Absent for an identifier the host has never seen.
   */
  identities?: ReadonlyMap<string, MetaResolvedIdentity>;
}

/**
 * `normalizedPayload` key under which a host records, in order, the provider
 * message IDs of the parts of a send that were delivered before a later
 * part failed (a caption sent ahead of its file, the first pieces of a long
 * text). A transport that sends in parts reads it and skips that many, so a
 * person's Retry does not deliver them to the customer a second time.
 */
export const META_DELIVERED_PARTS_KEY = "deliveredPartMessageIds";

/** How many parts of this send an earlier attempt already delivered. */
export function metaDeliveredPartCount(
  payload: Readonly<Record<string, unknown>>,
): number {
  const parts = payload[META_DELIVERED_PARTS_KEY];
  return Array.isArray(parts)
    ? parts.filter((part) => typeof part === "string" && part).length
    : 0;
}

export interface MetaOutboundTransport {
  send(intent: OutboundMessageIntent): Promise<ProviderSendResult>;
  perform(action: ChannelActionIntent): Promise<ProviderActionResult>;
}

/**
 * What a Meta channel adapter needs from its host.
 *
 * The package holds no tenant database, credential or storage knowledge;
 * everything that needs one arrives through these functions.
 */
export interface MetaAdapterDependencies {
  /** The Meta app secret deliveries are signed with. Null when unconfigured. */
  resolveAppSecret: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
  /**
   * The external ID (see {@link MetaRoutedDelivery}) of one account. Used by
   * `verifyAndNormalizeIngress` to keep only that account's share of a
   * delivery. Without it nothing is normalized through that method.
   */
  resolveExternalAccountId?: (context: {
    companyId: string;
    channelAccountId: string;
  }) => Promise<string | null | undefined>;
  outboundTransport?: MetaOutboundTransport;
}

/**
 * Shared behaviour of the WhatsApp, Messenger and Instagram adapters.
 *
 * Meta delivers every account's events to one callback URL per app, so the
 * usual "one route per account" ingress does not apply. A host verifies the
 * signature once, then uses {@link splitEntry} to find which account each
 * part of the delivery belongs to and {@link normalizeDelivery} to turn that
 * part into events. `verifyAndNormalizeIngress` does the same for a single
 * known account, which is what the adapter contract and its conformance
 * suite expect.
 */
export abstract class MetaChannelAdapter implements ChannelAdapter {
  readonly provider = "meta_cloud" as const;
  abstract readonly channel: Channel;
  /** The webhook `object` this adapter reads. */
  abstract readonly webhookObject: MetaWebhookObject;

  readonly #dependencies: MetaAdapterDependencies;

  constructor(dependencies: MetaAdapterDependencies) {
    this.#dependencies = dependencies;
  }

  /**
   * Split one webhook entry into the accounts it concerns. Never throws.
   * Parts that are not read at all are reported through `report`.
   */
  abstract splitEntry(
    entry: MetaWebhookEntry,
    report?: MetaSkipReporter,
  ): MetaRoutedDelivery[];

  /** Normalize one account's share of an entry. */
  abstract normalizeDelivery(
    delivery: MetaRoutedDelivery,
    context: MetaNormalizationContext,
  ): NormalizedChannelEvent[];

  abstract resolveCapabilities(
    context: CapabilityContext,
  ): Promise<ResolvedCapabilities>;

  async verifyAndNormalizeIngress(
    input: ProviderIngress,
  ): Promise<NormalizedChannelEvent[]> {
    const appSecret = await this.#dependencies.resolveAppSecret();
    if (
      !verifyMetaSignature(
        input.rawBody,
        metaHeaderValue(input.headers, META_SIGNATURE_HEADER),
        appSecret,
      )
    ) {
      throw new MetaIngressVerificationError();
    }
    const envelope = parseMetaWebhook(input.rawBody);
    if (envelope.object !== this.webhookObject) {
      throw new MetaWebhookPayloadError("Meta webhook is for another product");
    }
    // The payload chooses which of its parts are read only by matching an
    // identity the host already holds for this account.
    const externalAccountId =
      await this.#dependencies.resolveExternalAccountId?.(input.trustedContext);
    if (!externalAccountId) return [];
    const events: NormalizedChannelEvent[] = [];
    for (const entry of envelope.entries) {
      for (const delivery of this.splitEntry(entry)) {
        if (delivery.externalAccountId !== externalAccountId) continue;
        events.push(
          ...this.normalizeDelivery(delivery, {
            ...input.trustedContext,
            receivedAt: input.receivedAt,
          }),
        );
      }
    }
    return events;
  }

  async send(intent: OutboundMessageIntent): Promise<ProviderSendResult> {
    const transport = this.#dependencies.outboundTransport;
    if (!transport) {
      return { outcome: "permanent_failure", errorCode: "adapter_not_wired" };
    }
    return transport.send(intent);
  }

  async perform(action: ChannelActionIntent): Promise<ProviderActionResult> {
    // None of the three products is asked to block a person here; the
    // workspace's own suppression is what stops them. Answered before any
    // transport work so the caller records "not supported", not a failure.
    if (
      action.operation === "endpoint.block" ||
      action.operation === "endpoint.unblock"
    ) {
      return { outcome: "unsupported", errorCode: "meta_block_unsupported" };
    }
    const transport = this.#dependencies.outboundTransport;
    if (!transport) {
      return { outcome: "permanent_failure", errorCode: "adapter_not_wired" };
    }
    return transport.perform(action);
  }
}
