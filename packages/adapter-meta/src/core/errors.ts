import type {
  ProviderActionResult,
  ProviderSendResult,
} from "@wateaminbox/shared";
import { MetaGraphError, MetaMediaError, metaRetryAfterMs } from "./graph.js";

/**
 * A failure raised before Meta is contacted.
 *
 * The request certainly never left, so these are the only outcomes that may
 * be called permanent (or, with `transient`, retried) without hearing from
 * Meta. Hosts raise them from their port implementations.
 */
export class MetaLocalFailureError extends Error {
  constructor(
    readonly code: string,
    readonly transient = false,
  ) {
    super(code);
    this.name = "MetaLocalFailureError";
  }
}

type SendFailure = Extract<
  ProviderSendResult,
  { outcome: "transient_failure" | "permanent_failure" | "uncertain" }
>;

export interface MetaFailureClassification {
  /** Prefix of every error code, e.g. `whatsapp`. */
  prefix: string;
  /** Graph error codes with a name worth showing instead of the number. */
  knownCodes?: Readonly<Record<number, string>>;
  /**
   * True while the failing request was the send itself. Before that point
   * (an upload, a lookup) nothing was sent, so a lost answer can be retried.
   */
  sendAttempted: boolean;
}

/**
 * Turn a failed send into the outcome the dispatcher acts on.
 *
 * None of Meta's send APIs takes an idempotency key. A request that got an
 * error answer was not carried out and may be failed or retried; one that
 * got no answer may have been delivered, and retrying it could deliver it
 * twice, so it is reported as uncertain.
 */
export function classifyMetaSendFailure(
  error: unknown,
  options: MetaFailureClassification,
): SendFailure {
  const { prefix } = options;
  if (error instanceof MetaLocalFailureError) {
    return {
      outcome: error.transient ? "transient_failure" : "permanent_failure",
      errorCode: error.code,
    };
  }
  if (error instanceof MetaMediaError) {
    return error.code === "unavailable"
      ? {
          outcome: "transient_failure",
          errorCode: `${prefix}_media_unavailable`,
        }
      : { outcome: "permanent_failure", errorCode: `${prefix}_media_rejected` };
  }
  if (error instanceof MetaGraphError) {
    if (error.kind === "http") {
      // The channel's own table is asked first: it can name a code that the
      // generic rules below would otherwise read as "slow down" or as a
      // dead token, and a named code is a final answer. The one exception
      // is a fault on Meta's side (HTTP 5xx), which says nothing about the
      // request whatever code comes with it; that keeps its own rule below.
      const named =
        error.code !== undefined ? options.knownCodes?.[error.code] : undefined;
      if (named && !error.serverFault) {
        return { outcome: "permanent_failure", errorCode: named };
      }
      if (error.rateLimited) {
        return {
          outcome: "transient_failure",
          errorCode: `${prefix}_rate_limited`,
          retryAfterMs: metaRetryAfterMs(error),
        };
      }
      if (error.tokenInvalid) {
        return {
          outcome: "permanent_failure",
          errorCode: `${prefix}_token_invalid`,
        };
      }
      // Meta's own fault. It answered, so nothing was sent - but only a
      // request that was not the send itself is safe to repeat blindly.
      if (error.serverFault) {
        return options.sendAttempted
          ? {
              outcome: "uncertain",
              errorCode: `${prefix}_send_outcome_unknown`,
            }
          : {
              outcome: "transient_failure",
              errorCode: `${prefix}_unavailable`,
            };
      }
      return {
        outcome: "permanent_failure",
        errorCode:
          error.code !== undefined
            ? `${prefix}_error_${error.code}`
            : `${prefix}_request_rejected`,
      };
    }
    if (!options.sendAttempted) {
      return {
        outcome: "transient_failure",
        errorCode: `${prefix}_unavailable`,
      };
    }
  }
  return options.sendAttempted
    ? { outcome: "uncertain", errorCode: `${prefix}_send_outcome_unknown` }
    : { outcome: "transient_failure", errorCode: `${prefix}_unavailable` };
}

/** The same classification, shaped for `perform`. */
export function toMetaActionFailure(
  failure: SendFailure,
): Exclude<ProviderActionResult, { outcome: "confirmed" | "accepted" }> {
  return {
    outcome: failure.outcome,
    errorCode: failure.errorCode,
    retryAfterMs: failure.retryAfterMs,
  };
}
