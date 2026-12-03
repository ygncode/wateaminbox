import type {
  ProviderActionResult,
  ProviderSendResult,
  ResolvedCapabilities,
} from "@wateaminbox/shared";
import {
  GATEWAY_SIGNATURE_HEADER,
  GATEWAY_TIMESTAMP_HEADER,
  signGatewayRequest,
} from "./signature.js";

/** Who a paired session belongs to on the remote network. */
export interface GatewayIdentity {
  externalAccountId: string;
  displayName: string;
  username?: string;
}

export type GatewayPairingState =
  | "starting"
  | "qr"
  | "code"
  | "password"
  | "authenticated"
  | "activated"
  | "failed"
  | "expired";

export interface GatewayPairingStatus {
  state: GatewayPairingState;
  /** Text to render as a QR code while `state` is `qr`. */
  qr?: string;
  /** A short code the operator types on their device while `state` is `code`. */
  code?: string;
  expiresAt?: string;
  identity?: GatewayIdentity;
  errorCode?: string;
  /** The owner's own reminder for their password, while `state` is `password`. */
  hint?: string;
  /** The inbox account the pairing became, once `state` is `activated`. */
  accountId?: string;
  /** Codes for what the operator should know before linking. */
  notices?: string[];
}

export interface GatewaySendRequest {
  companyId: string;
  intentId: string;
  attemptKey: string;
  conversation: { externalThreadId: string; kind: string };
  messageType: string;
  textContent: string;
  replyToExternalMessageId?: string;
  attachments?: {
    url: string;
    fileName?: string;
    contentType?: string;
    byteSize?: number;
  }[];
}

export interface GatewayAttachment {
  data: Uint8Array;
  contentType: string;
  fileName?: string;
}

/**
 * Why a call to a gateway failed.
 *
 * `unreachable` means the request provably never arrived (connection refused,
 * name not found), which is the one failure that is always safe to retry.
 * `timeout` and `network` leave it unknown whether the gateway acted.
 */
export class GatewayRequestError extends Error {
  constructor(
    readonly kind: "unreachable" | "timeout" | "network" | "http",
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "GatewayRequestError";
  }
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

// Shorter than the outbound dispatcher's 30 s lease, so a slow gateway is
// reported by this client rather than discovered by lease expiry.
const SEND_TIMEOUT_MS = 25_000;
const CONTROL_TIMEOUT_MS = 20_000;
const ATTACHMENT_TIMEOUT_MS = 120_000;
/** The largest attachment this API will accept from a gateway. */
export const MAX_GATEWAY_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/** A signed HTTP client for one channel gateway. */
export class ChannelGatewayClient {
  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  async capabilities(): Promise<ResolvedCapabilities> {
    return this.json<ResolvedCapabilities>("GET", "/v1/capabilities");
  }

  async startPairing(
    companyId: string,
    accountId?: string,
  ): Promise<{ pairingId: string }> {
    return this.json("POST", "/v1/pairings", { companyId, accountId });
  }

  async pairingStatus(
    pairingId: string,
    companyId: string,
  ): Promise<GatewayPairingStatus> {
    return this.json(
      "GET",
      `/v1/pairings/${encodeURIComponent(pairingId)}?companyId=${encodeURIComponent(companyId)}`,
    );
  }

  /**
   * Hand over a secret the network asked the operator for, such as a
   * two-step verification password. It is passed through and not kept.
   */
  async submitPairingInput(
    pairingId: string,
    companyId: string,
    value: string,
  ): Promise<void> {
    await this.json(
      "POST",
      `/v1/pairings/${encodeURIComponent(pairingId)}/input`,
      { companyId, value },
    );
  }

  async cancelPairing(pairingId: string, companyId: string): Promise<void> {
    await this.json(
      "DELETE",
      `/v1/pairings/${encodeURIComponent(pairingId)}?companyId=${encodeURIComponent(companyId)}`,
    );
  }

  async claimPairing(
    pairingId: string,
    companyId: string,
  ): Promise<{ claimToken: string }> {
    return this.json(
      "POST",
      `/v1/pairings/${encodeURIComponent(pairingId)}/claim`,
      { companyId },
    );
  }

  async activatePairing(
    pairingId: string,
    input: {
      claimToken: string;
      companyId: string;
      accountId: string;
      ingressUrl: string;
      ingressSecret: string;
    },
  ): Promise<{ identity: GatewayIdentity }> {
    return this.json(
      "POST",
      `/v1/pairings/${encodeURIComponent(pairingId)}/activate`,
      input,
    );
  }

  async send(
    accountId: string,
    request: GatewaySendRequest,
  ): Promise<ProviderSendResult> {
    return this.json(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/send`,
      request,
      SEND_TIMEOUT_MS,
    );
  }

  async perform(
    accountId: string,
    request: {
      companyId: string;
      operation: string;
      conversation: { externalThreadId: string; kind: string };
      payload: Readonly<Record<string, unknown>>;
    },
  ): Promise<ProviderActionResult> {
    return this.json(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/actions`,
      request,
      SEND_TIMEOUT_MS,
    );
  }

  /**
   * Find a person the account has not talked to yet. Answers 404 when nobody
   * matches, 400 for a value or a kind of lookup the network does not take,
   * and 429 when the gateway is rationing lookups to protect the account.
   */
  async lookupContact(
    accountId: string,
    input: { companyId: string; kind: string; value: string },
  ): Promise<unknown> {
    return this.json(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/contacts/lookup`,
      input,
    );
  }

  async pause(accountId: string, companyId: string): Promise<void> {
    await this.json(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/pause`,
      { companyId },
    );
  }

  async resume(
    accountId: string,
    input: { companyId: string; ingressUrl: string; ingressSecret: string },
  ): Promise<void> {
    await this.json(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/resume`,
      input,
    );
  }

  async remove(accountId: string, companyId: string): Promise<void> {
    await this.json(
      "DELETE",
      `/v1/accounts/${encodeURIComponent(accountId)}?companyId=${encodeURIComponent(companyId)}`,
    );
  }

  async fetchAttachment(
    accountId: string,
    companyId: string,
    providerAttachmentId: string,
  ): Promise<GatewayAttachment> {
    const response = await this.request(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/attachments/fetch`,
      { companyId, providerAttachmentId },
      ATTACHMENT_TIMEOUT_MS,
    );
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_GATEWAY_ATTACHMENT_BYTES) {
      throw new GatewayRequestError(
        "http",
        "gateway attachment exceeds the download limit",
        413,
        "attachment_too_large",
      );
    }
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength > MAX_GATEWAY_ATTACHMENT_BYTES) {
      throw new GatewayRequestError(
        "http",
        "gateway attachment exceeds the download limit",
        413,
        "attachment_too_large",
      );
    }
    const encodedName = response.headers.get("x-gateway-file-name");
    let fileName: string | undefined;
    if (encodedName) {
      try {
        fileName = decodeURIComponent(encodedName);
      } catch {
        fileName = undefined;
      }
    }
    return {
      data,
      contentType:
        response.headers.get("content-type") ?? "application/octet-stream",
      fileName,
    };
  }

  /**
   * Ask for the messages just before the oldest one the inbox holds in a
   * conversation. The gateway delivers them through ingress, as history,
   * before it answers.
   */
  async loadHistory(
    accountId: string,
    request: {
      companyId: string;
      conversation: { externalThreadId: string; kind: string };
      beforeExternalMessageId: string;
      limit: number;
    },
  ): Promise<{ count: number; exhausted: boolean }> {
    const result = await this.json<{ count?: unknown; exhausted?: unknown }>(
      "POST",
      `/v1/accounts/${encodeURIComponent(accountId)}/history`,
      request,
      ATTACHMENT_TIMEOUT_MS,
    );
    return {
      count: typeof result.count === "number" ? Math.max(0, result.count) : 0,
      exhausted: result.exhausted === true,
    };
  }

  /**
   * A person's profile picture as the account sees it, or `null` when they
   * have none it may see. The bytes are untrusted: the caller decides what
   * kind of image they are.
   */
  async fetchAvatar(
    accountId: string,
    companyId: string,
    /** A person by their external ID, or a group by its thread ID. */
    target: { externalId: string } | { externalThreadId: string },
    maxBytes: number,
  ): Promise<Uint8Array | null> {
    let response: Response;
    try {
      response = await this.request(
        "POST",
        `/v1/accounts/${encodeURIComponent(accountId)}/avatars/fetch`,
        { companyId, ...target },
        ATTACHMENT_TIMEOUT_MS,
      );
    } catch (error) {
      if (
        error instanceof GatewayRequestError &&
        error.kind === "http" &&
        error.code === "avatar_not_found"
      ) {
        return null;
      }
      throw error;
    }
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
      return null;
    }
    const data = new Uint8Array(await response.arrayBuffer());
    return data.byteLength > 0 && data.byteLength <= maxBytes ? data : null;
  }

  private async json<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = CONTROL_TIMEOUT_MS,
  ): Promise<T> {
    const response = await this.request(method, path, body, timeoutMs);
    try {
      return (await response.json()) as T;
    } catch {
      throw new GatewayRequestError(
        "network",
        "gateway returned a response that is not JSON",
      );
    }
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<Response> {
    const serialized = body === undefined ? "" : JSON.stringify(body);
    const { timestamp, signature } = signGatewayRequest(
      this.secret,
      method,
      path,
      serialized,
      Date.now(),
    );
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...(serialized ? { "content-type": "application/json" } : {}),
          [GATEWAY_TIMESTAMP_HEADER]: timestamp,
          [GATEWAY_SIGNATURE_HEADER]: signature,
        },
        body: serialized || undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw classifyFetchFailure(error);
    }
    if (!response.ok) {
      let code: string | undefined;
      try {
        const parsed = (await response.json()) as { error?: unknown };
        if (typeof parsed.error === "string") code = parsed.error;
      } catch {
        code = undefined;
      }
      throw new GatewayRequestError(
        "http",
        `gateway answered ${response.status}`,
        response.status,
        code,
      );
    }
    return response;
  }
}

function classifyFetchFailure(error: unknown): GatewayRequestError {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new GatewayRequestError("timeout", "gateway request timed out");
  }
  const codes = [
    (error as { code?: unknown } | null)?.code,
    (error as { cause?: { code?: unknown } } | null)?.cause?.code,
  ].filter((code): code is string => typeof code === "string");
  // Runtimes spell these differently; all of them mean no request was sent.
  const neverSent = ["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND"];
  if (codes.some((code) => neverSent.includes(code))) {
    return new GatewayRequestError("unreachable", "gateway is unreachable");
  }
  return new GatewayRequestError("network", "gateway request failed");
}
