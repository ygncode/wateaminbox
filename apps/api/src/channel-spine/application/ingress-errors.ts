/**
 * An authenticated delivery whose content this deployment will not act on.
 *
 * Distinct from a failed signature. The sender proved who it is, so answering
 * "unauthorized" would be wrong and, for a sender that stops delivering when
 * it is refused, harmful: one malformed event would take a healthy account
 * offline. The ingress route answers 422 instead, which tells the sender to
 * drop this delivery and carry on.
 */
export class ChannelIngressPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelIngressPayloadError";
  }
}
