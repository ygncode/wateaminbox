import { createHmac } from "node:crypto";

/**
 * The only hosts a Graph request may go to.
 *
 * `graph.instagram.com` serves the Instagram API with Instagram Login; every
 * other Meta messaging API is on `graph.facebook.com`.
 */
export const META_GRAPH_ORIGINS = [
  "https://graph.facebook.com",
  "https://graph.instagram.com",
] as const;
export type MetaGraphOrigin = (typeof META_GRAPH_ORIGINS)[number];

/** Pinned so a Meta default-version change cannot alter behaviour silently. */
export const DEFAULT_META_GRAPH_VERSION = "v24.0";
const GRAPH_VERSION_PATTERN = /^v\d{1,3}\.\d{1,2}$/;
const GRAPH_PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;

/**
 * Graph error codes that mean "slow down", not "this request is wrong".
 * 4/17/32/613: app, user, page and custom rate limits. 80007: WhatsApp
 * Business Account rate limit. 130429/131056: Cloud API throughput and pair
 * rate limits.
 *
 * 131048 is deliberately absent. Meta calls it a spam rate limit, but it is
 * a restriction placed on a number whose messages were blocked or flagged,
 * and it lifts in days, not seconds: retrying it every minute only adds to
 * the count against the account.
 */
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  4, 17, 32, 613, 80007, 130429, 131056,
]);

export function isMetaGraphVersion(value: string): boolean {
  return GRAPH_VERSION_PATTERN.test(value);
}

export type MetaGraphErrorKind =
  /** No usable answer: the request may or may not have been processed. */
  | "network"
  /** Graph answered with something that is not a Graph response. */
  | "invalid_response"
  /** Graph answered with an error. The request was not carried out. */
  | "http";

export class MetaGraphError extends Error {
  readonly kind: MetaGraphErrorKind;
  readonly status?: number;
  /** Graph `error.code`. */
  readonly code?: number;
  /** Graph `error.error_subcode`. */
  readonly subcode?: number;
  /** Graph `error.type`, e.g. `OAuthException`. */
  readonly type?: string;
  /** Meta's own explanation. Never contains our credentials. */
  readonly detail?: string;
  readonly retryAfterMs?: number;

  constructor(
    kind: MetaGraphErrorKind,
    fields: {
      status?: number;
      code?: number;
      subcode?: number;
      type?: string;
      detail?: string;
      retryAfterMs?: number;
    } = {},
  ) {
    super(
      kind === "http"
        ? `Meta Graph API rejected the request (${fields.code ?? fields.status ?? "unknown"})`
        : kind === "network"
          ? "Meta Graph API is unavailable"
          : "Meta Graph API returned an invalid response",
    );
    this.name = "MetaGraphError";
    this.kind = kind;
    this.status = fields.status;
    this.code = fields.code;
    this.subcode = fields.subcode;
    this.type = fields.type;
    this.detail = fields.detail;
    this.retryAfterMs = fields.retryAfterMs;
  }

  /** Meta asked us to slow down; the same request can succeed later. */
  get rateLimited(): boolean {
    return (
      this.kind === "http" &&
      (this.status === 429 ||
        (this.code !== undefined && RATE_LIMIT_CODES.has(this.code)))
    );
  }

  /** The access token is expired, revoked or malformed. */
  get tokenInvalid(): boolean {
    return this.kind === "http" && this.code === 190;
  }

  /** Meta's side failed; nothing says the request itself is wrong. */
  get serverFault(): boolean {
    return (
      this.kind === "http" &&
      ((this.status !== undefined && this.status >= 500) ||
        this.code === 1 ||
        this.code === 2)
    );
  }
}

/** The part of `fetch` this package uses; narrow so tests can supply one. */
export type MetaFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface MetaGraphRequest {
  method?: "GET" | "POST" | "DELETE";
  /** Path below the version, e.g. `1234567890/messages`. No leading slash. */
  path: string;
  accessToken: string;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  json?: unknown;
  form?: FormData;
  timeoutMs?: number;
}

export interface MetaGraphClientOptions {
  version?: string;
  /**
   * When set, every request carries `appsecret_proof`, which Meta requires
   * for apps that turned on "Require app secret".
   */
  appSecret?: string;
  origin?: MetaGraphOrigin;
  /** Injected in tests. */
  fetch?: MetaFetch;
  timeoutMs?: number;
}

/**
 * A minimal Graph API client.
 *
 * The access token of a request travels only in the `Authorization` header,
 * never in its URL. Errors carry Meta's codes and wording but nothing we
 * sent. One call is the exception, because Meta's API leaves no choice:
 * `debug_token` (see `token.ts`) takes the token being inspected as a query
 * parameter.
 */
export class MetaGraphClient {
  readonly version: string;
  readonly origin: MetaGraphOrigin;
  readonly #appSecret?: string;
  readonly #fetch: MetaFetch;
  readonly #timeoutMs: number;

  constructor(options: MetaGraphClientOptions = {}) {
    const version = options.version ?? DEFAULT_META_GRAPH_VERSION;
    if (!isMetaGraphVersion(version)) {
      throw new Error("Invalid Meta Graph API version");
    }
    const origin = options.origin ?? "https://graph.facebook.com";
    if (!META_GRAPH_ORIGINS.includes(origin)) {
      throw new Error("Invalid Meta Graph API origin");
    }
    this.version = version;
    this.origin = origin;
    this.#appSecret = options.appSecret || undefined;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async request<T = unknown>(input: MetaGraphRequest): Promise<T> {
    if (!isUsableMetaAccessToken(input.accessToken)) {
      throw new MetaGraphError("http", {
        status: 401,
        code: 190,
        type: "OAuthException",
        detail: "The access token is missing or malformed",
      });
    }
    if (
      !GRAPH_PATH_PATTERN.test(input.path) ||
      input.path.split("/").some((part) => part === ".." || part === ".")
    ) {
      throw new Error("Invalid Meta Graph API path");
    }
    const url = new URL(`${this.origin}/${this.version}/${input.path}`);
    for (const [name, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    if (this.#appSecret) {
      url.searchParams.set(
        "appsecret_proof",
        createHmac("sha256", this.#appSecret)
          .update(input.accessToken)
          .digest("hex"),
      );
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${input.accessToken}`,
      accept: "application/json",
    };
    let body: BodyInit | undefined;
    if (input.form) {
      body = input.form;
    } else if (input.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(input.json);
    }
    let response: Response;
    try {
      response = await this.#fetch(url.toString(), {
        method: input.method ?? (body ? "POST" : "GET"),
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(input.timeoutMs ?? this.#timeoutMs),
      });
    } catch {
      throw new MetaGraphError("network");
    }
    let parsed: unknown;
    try {
      const text = await readLimitedText(response, MAX_RESPONSE_BYTES);
      parsed = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      // A 5xx with an HTML body is still an answer: Meta did not accept it.
      if (!response.ok) {
        throw new MetaGraphError("http", {
          status: response.status,
          retryAfterMs: retryAfterMs(response),
        });
      }
      throw new MetaGraphError("invalid_response", { status: response.status });
    }
    const graphError = readGraphError(parsed);
    if (!response.ok || graphError) {
      throw new MetaGraphError("http", {
        status: response.status,
        code: graphError?.code,
        subcode: graphError?.subcode,
        type: graphError?.type,
        detail: graphError?.detail,
        retryAfterMs: retryAfterMs(response),
      });
    }
    if (parsed === null || typeof parsed !== "object") {
      throw new MetaGraphError("invalid_response", { status: response.status });
    }
    return parsed as T;
  }
}

/** A token Graph could plausibly accept; keeps junk out of a header. */
export function isUsableMetaAccessToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 20 &&
    value.length <= 1024 &&
    /^[A-Za-z0-9_|.-]+$/.test(value)
  );
}

/** A Graph object ID: a decimal number, as a string. */
export function isMetaObjectId(value: unknown): value is string {
  return typeof value === "string" && /^\d{5,32}$/.test(value);
}

/** Retry delay for a rate-limited request, bounded both ways. */
export function metaRetryAfterMs(error: MetaGraphError): number {
  return Math.min(
    MAX_RETRY_AFTER_MS,
    Math.max(1_000, error.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS),
  );
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function readGraphError(
  value: unknown,
): { code?: number; subcode?: number; type?: string; detail?: string } | null {
  if (!value || typeof value !== "object") return null;
  const error = (value as { error?: unknown }).error;
  if (!error || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  const data =
    record.error_data && typeof record.error_data === "object"
      ? (record.error_data as Record<string, unknown>)
      : {};
  const detail = [record.message, data.details]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" - ")
    .slice(0, 500);
  return {
    code: typeof record.code === "number" ? record.code : undefined,
    subcode:
      typeof record.error_subcode === "number"
        ? record.error_subcode
        : undefined,
    type: typeof record.type === "string" ? record.type : undefined,
    detail: detail || undefined,
  };
}

async function readLimitedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const data = await readLimitedBody(response, maxBytes);
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

/** Read a response body, refusing to buffer more than `maxBytes`. */
export async function readLimitedBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new MetaMediaError("too_large");
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export type MetaMediaErrorCode =
  /** Larger than the caller allows. Never improves with a retry. */
  | "too_large"
  /** Not a URL this deployment will fetch, or gone for good. */
  | "invalid"
  /** A fault that may pass. */
  | "unavailable";

/**
 * A media download that did not produce bytes.
 *
 * The messages are part of the contract: the host's attachment queue treats
 * "exceeds the download limit" and "invalid file" as permanent.
 */
export class MetaMediaError extends Error {
  constructor(readonly code: MetaMediaErrorCode) {
    super(
      code === "too_large"
        ? "Meta media exceeds the download limit"
        : code === "invalid"
          ? "Meta media is an invalid file reference"
          : "Meta media service is unavailable",
    );
    this.name = "MetaMediaError";
  }
}
