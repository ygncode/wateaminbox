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
  type ChannelGatewayClient,
  GatewayRequestError,
  type GatewaySendRequest,
} from "./client.js";
import {
  GatewayIngressRejectedError,
  normalizeGatewayDelivery,
} from "./normalize.js";
import { verifyGatewayIngress } from "./signature.js";

const MAX_INGRESS_BYTES = 1024 * 1024;
const CAPABILITY_CACHE_MS = 60_000;

/** Where an outbound message goes on the remote network. */
export interface GatewaySendTarget {
  externalThreadId: string;
  kind: string;
}

/**
 * The application half of the adapter.
 *
 * The adapter holds no tenant database, credential or media-store knowledge.
 * Those are bound by the registry, which keeps this file testable with plain
 * fakes and keeps provider code out of the application services.
 */
export interface ExternalGatewayPorts {
  /** The secret this account's gateway signs deliveries with. */
  resolveIngressSecret(
    companyId: string,
    channelAccountId: string,
  ): Promise<string | null>;
  /** True when an error means "this process lacks the key", not "bad secret". */
  isCredentialUnavailable(error: unknown): boolean;
  resolveSendTarget(
    intent: Pick<
      OutboundMessageIntent,
      "companyId" | "channelAccountId" | "conversationId"
    >,
  ): Promise<GatewaySendTarget | null>;
  resolveAttachment(
    companyId: string,
    attachment: Record<string, unknown>,
  ): Promise<NonNullable<GatewaySendRequest["attachments"]>[number]>;
}

/**
 * A port could not do its job for a reason that is certain and local: nothing
 * was sent to the gateway, so the failure is safe to report as final.
 */
export class GatewayLocalFailureError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "GatewayLocalFailureError";
  }
}

export class GatewayIngressVerificationError extends Error {
  constructor() {
    super("gateway ingress verification failed");
    this.name = "GatewayIngressVerificationError";
  }
}

/**
 * Adapter for a channel served by an out-of-process gateway.
 *
 * The gateway owns everything specific to its network: sessions, pairing,
 * encryption, media. This adapter owns the boundary: it authenticates what
 * the gateway delivers, validates it, and translates the inbox's outbound
 * intents into gateway calls. See docs/channel-gateway-protocol.md.
 */
export class ExternalGatewayAdapter implements ChannelAdapter {
  readonly provider = "external_gateway" as const;
  #capabilities: { value: ResolvedCapabilities; at: number } | null = null;

  constructor(
    readonly channel: Channel,
    private readonly client: ChannelGatewayClient,
    private readonly ports: ExternalGatewayPorts,
    private readonly now: () => number = Date.now,
  ) {}

  async verifyAndNormalizeIngress(
    input: ProviderIngress,
  ): Promise<NormalizedChannelEvent[]> {
    let secret: string | null;
    try {
      secret = await this.ports.resolveIngressSecret(
        input.trustedContext.companyId,
        input.trustedContext.channelAccountId,
      );
    } catch (error) {
      if (this.ports.isCredentialUnavailable(error)) throw error;
      throw new GatewayIngressVerificationError();
    }
    // Authenticate before anything in the body is read as structure.
    if (
      !secret ||
      !verifyGatewayIngress(secret, input.headers, input.rawBody, this.now())
    ) {
      throw new GatewayIngressVerificationError();
    }
    if (input.rawBody.byteLength > MAX_INGRESS_BYTES) {
      throw new GatewayIngressRejectedError("gateway delivery is too large");
    }
    let body: unknown;
    try {
      body = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody),
      );
    } catch {
      throw new GatewayIngressRejectedError("gateway delivery is not JSON");
    }
    return normalizeGatewayDelivery(body, {
      companyId: input.trustedContext.companyId,
      channelAccountId: input.trustedContext.channelAccountId,
      channel: this.channel,
      receivedAt: input.receivedAt,
    });
  }

  /**
   * What the gateway says an account on its network can do.
   *
   * Cached briefly: the composer asks on every conversation open, and the
   * answer changes only when the gateway is redeployed. A gateway that cannot
   * be reached throws, which the registry turns into "nothing is available" -
   * the composer fails closed instead of offering sends that cannot leave.
   */
  async resolveCapabilities(
    _context: CapabilityContext,
  ): Promise<ResolvedCapabilities> {
    const cached = this.#capabilities;
    if (cached && this.now() - cached.at < CAPABILITY_CACHE_MS) {
      return cached.value;
    }
    const value = await this.client.capabilities();
    if (
      typeof value?.version !== "string" ||
      !Array.isArray(value.messageTypes)
    ) {
      throw new Error("gateway capabilities are malformed");
    }
    // A gateway cannot be asked to block a customer, so it is never allowed
    // to claim that it can.
    const capabilities: ResolvedCapabilities = {
      ...value,
      blocking: {
        provider: false,
        providerStopsInbound: false,
        reportsRemoteBlock: value.blocking?.reportsRemoteBlock === true,
      },
    };
    this.#capabilities = { value: capabilities, at: this.now() };
    return capabilities;
  }

  async send(intent: OutboundMessageIntent): Promise<ProviderSendResult> {
    let request: GatewaySendRequest;
    try {
      const target = await this.ports.resolveSendTarget(intent);
      if (!target) {
        return {
          outcome: "permanent_failure",
          errorCode: "gateway_conversation_unavailable",
        };
      }
      const payload = intent.normalizedPayload;
      const attachments = Array.isArray(payload.attachments)
        ? payload.attachments.filter(
            (entry): entry is Record<string, unknown> =>
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as { storageUri?: unknown }).storageUri ===
                "string",
          )
        : [];
      request = {
        companyId: intent.companyId,
        intentId: intent.id,
        attemptKey: intent.attemptKey,
        conversation: target,
        messageType:
          typeof payload.messageType === "string"
            ? payload.messageType
            : "text",
        textContent:
          typeof payload.textContent === "string" ? payload.textContent : "",
        ...(typeof payload.replyToExternalMessageId === "string"
          ? { replyToExternalMessageId: payload.replyToExternalMessageId }
          : {}),
        ...(attachments.length
          ? {
              attachments: await Promise.all(
                attachments.map((entry) =>
                  this.ports.resolveAttachment(intent.companyId, entry),
                ),
              ),
            }
          : {}),
      };
    } catch (error) {
      // Nothing has been sent yet, so these are final and certain.
      if (error instanceof GatewayLocalFailureError) {
        return { outcome: "permanent_failure", errorCode: error.code };
      }
      return {
        outcome: "transient_failure",
        errorCode: "gateway_send_preparation_failed",
        retryAfterMs: 10_000,
      };
    }
    try {
      return normalizeSendResult(
        await this.client.send(intent.channelAccountId, request),
      );
    } catch (error) {
      return classifyGatewayFailure(error);
    }
  }

  async perform(action: ChannelActionIntent): Promise<ProviderActionResult> {
    // A customer block is a workspace decision the gateway has no part in.
    if (
      action.operation === "endpoint.block" ||
      action.operation === "endpoint.unblock"
    ) {
      return {
        outcome: "unsupported",
        errorCode: "gateway_action_unsupported",
      };
    }
    let target: GatewaySendTarget | null;
    try {
      target = await this.ports.resolveSendTarget(action);
    } catch {
      return {
        outcome: "transient_failure",
        errorCode: "gateway_action_preparation_failed",
        retryAfterMs: 10_000,
      };
    }
    if (!target) {
      return {
        outcome: "permanent_failure",
        errorCode: "gateway_conversation_unavailable",
      };
    }
    try {
      const result = await this.client.perform(action.channelAccountId, {
        companyId: action.companyId,
        operation: action.operation,
        conversation: target,
        payload: action.payload,
      });
      return normalizeActionResult(result);
    } catch (error) {
      return classifyGatewayFailure(error);
    }
  }
}

const SEND_OUTCOMES = new Set([
  "accepted",
  "confirmed",
  "transient_failure",
  "permanent_failure",
  "uncertain",
]);

function normalizeSendResult(result: ProviderSendResult): ProviderSendResult {
  const outcome = (result as { outcome?: unknown } | null)?.outcome;
  if (typeof outcome !== "string" || !SEND_OUTCOMES.has(outcome)) {
    // The gateway answered, so it may have sent. Never guess "failed".
    return { outcome: "uncertain", errorCode: "gateway_result_malformed" };
  }
  if (outcome === "accepted" || outcome === "confirmed") {
    const success = result as Extract<
      ProviderSendResult,
      { outcome: "accepted" | "confirmed" }
    >;
    return {
      outcome,
      ...(typeof success.externalMessageId === "string"
        ? { externalMessageId: success.externalMessageId }
        : {}),
      ...(typeof success.externalIdentityScope === "string"
        ? { externalIdentityScope: success.externalIdentityScope }
        : {}),
    };
  }
  const failed = result as Extract<ProviderSendResult, { errorCode: string }>;
  return {
    outcome,
    errorCode:
      typeof failed.errorCode === "string" && failed.errorCode
        ? failed.errorCode
        : "gateway_send_failed",
    ...(typeof failed.retryAfterMs === "number" && failed.retryAfterMs > 0
      ? { retryAfterMs: failed.retryAfterMs }
      : {}),
  } as ProviderSendResult;
}

function normalizeActionResult(
  result: ProviderActionResult,
): ProviderActionResult {
  const outcome = (result as { outcome?: unknown } | null)?.outcome;
  if (outcome === "confirmed" || outcome === "accepted") return { outcome };
  if (
    outcome === "unsupported" ||
    outcome === "transient_failure" ||
    outcome === "permanent_failure" ||
    outcome === "uncertain"
  ) {
    const failed = result as Extract<
      ProviderActionResult,
      { errorCode: string }
    >;
    return {
      outcome,
      errorCode:
        typeof failed.errorCode === "string" && failed.errorCode
          ? failed.errorCode
          : "gateway_action_failed",
      ...(typeof failed.retryAfterMs === "number" && failed.retryAfterMs > 0
        ? { retryAfterMs: failed.retryAfterMs }
        : {}),
    };
  }
  return { outcome: "uncertain", errorCode: "gateway_result_malformed" };
}

/**
 * Classify a failed call to the gateway.
 *
 * Only a request that provably never arrived is retried. A timeout or a
 * dropped connection leaves it unknown whether the gateway sent the message,
 * and the dispatcher never retries "uncertain" - a duplicate message to a
 * customer is worse than one an operator has to resend by hand.
 */
function classifyGatewayFailure(error: unknown): {
  outcome: "transient_failure" | "permanent_failure" | "uncertain";
  errorCode: string;
  retryAfterMs?: number;
} {
  if (error instanceof GatewayRequestError) {
    if (error.kind === "unreachable") {
      return {
        outcome: "transient_failure",
        errorCode: "gateway_unreachable",
        retryAfterMs: 15_000,
      };
    }
    // The gateway refused the request before acting on it.
    if (error.kind === "http" && error.status === 401) {
      return {
        outcome: "transient_failure",
        errorCode: "gateway_signature_rejected",
        retryAfterMs: 60_000,
      };
    }
    if (error.kind === "http" && error.status === 400) {
      return {
        outcome: "permanent_failure",
        errorCode: "gateway_request_rejected",
      };
    }
  }
  return { outcome: "uncertain", errorCode: "gateway_send_outcome_unknown" };
}
