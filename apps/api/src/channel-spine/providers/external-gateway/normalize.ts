import {
  assertNormalizedChannelEvent,
  type Channel,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import { z } from "zod";
import { ChannelIngressPayloadError } from "../../application/ingress-errors.js";

/**
 * Validation of what a gateway delivers.
 *
 * A gateway is trusted to speak for its network and for nothing else. These
 * schemas are the boundary: every field the inbox will act on is checked, and
 * a field a gateway has no business setting is dropped rather than trusted.
 *
 * - The tenant, account, channel and provider never come from the body. They
 *   are taken from the route the delivery arrived on.
 * - `storageUri` is stripped from attachments. It names an object in this
 *   deployment's media store, and accepting one from outside would let a
 *   gateway attach another workspace's file to a message.
 * - `sentByUserId` and `workspaceUserId` are stripped. They name workspace
 *   users, which a gateway cannot know and must not be able to assert.
 */

const text = (max: number) => z.string().min(1).max(max);
const optionalText = (max: number) => z.string().max(max).optional();
const metadata = z.record(z.string(), z.unknown()).optional();
const timestamp = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), "not a timestamp");

/** A person, bot or group as a gateway names it. */
export const gatewayEndpointSchema = z.object({
  externalId: text(256),
  identityScope: text(128),
  endpointKind: text(64),
  normalizedAddress: optionalText(320),
  addressDisplay: optionalText(320),
  displayName: optionalText(512),
});

/** A thread as a gateway names it. */
export const gatewayConversationSchema = z.object({
  externalThreadId: optionalText(512),
  clientThreadKey: text(600),
  kind: z.enum(["direct", "group", "thread"]),
  subject: optionalText(1024),
});

const endpoint = gatewayEndpointSchema;
const conversation = gatewayConversationSchema;

const attachment = z.object({
  ordinal: z.number().int().min(0).max(255),
  kind: text(64),
  // Opaque to the inbox. A gateway may seal what it needs to fetch the file
  // later into this reference, so it is allowed to be long.
  providerAttachmentId: optionalText(2000),
  fileName: optionalText(1024),
  contentType: optionalText(255),
  byteSize: z.number().int().min(0).optional(),
  status: z.enum(["pending", "failed", "deleted"]),
  errorCode: optionalText(128),
  providerMetadata: metadata,
});

const messageIdentity = {
  externalMessageId: text(512),
  externalIdentityScope: text(600),
};

// Typed loosely on purpose. Left to inference, the checker builds the union
// of every schema's output and compares it with the event union member by
// member, which does not terminate in useful time. Each schema is still
// exact; only the map's type is erased.
const payloadSchemas: Readonly<Record<string, z.ZodType<unknown>>> = {
  // The only statuses a gateway may report. Everything else about an
  // account's lifecycle is decided by an operator through the API: a gateway
  // that could set "archived" or "disabled" could take an account away.
  "account.status": z.object({
    status: z.enum(["connected", "error"]),
    providerStatus: optionalText(255),
  }),
  "endpoint.upsert": z.object({
    endpoint,
    verificationState: z.enum([
      "unverified",
      "provider_verified",
      "user_verified",
      "invalid",
    ]),
    providerMetadata: metadata,
  }),
  "conversation.upsert": z.object({
    conversation,
    providerStatus: optionalText(255),
    providerMetadata: metadata,
  }),
  "participant.upsert": z.object({
    conversation,
    endpoint: endpoint.optional(),
    participantKind: z.enum(["external", "account"]),
    role: text(64),
    isSelf: z.boolean(),
    joinedAt: timestamp.optional(),
    providerMetadata: metadata,
  }),
  "participant.remove": z.object({
    conversation,
    endpoint: endpoint.optional(),
    leftAt: timestamp.optional(),
    isSelf: z.boolean().optional(),
  }),
  "message.upsert": z.object({
    conversation,
    ...messageIdentity,
    direction: z.enum(["inbound", "outbound", "system"]),
    sender: endpoint.optional(),
    normalizedType: text(64),
    subject: optionalText(1024),
    textContent: z.string().max(100_000).optional(),
    replyToExternalMessageId: optionalText(512),
    attachments: z.array(attachment).max(32).optional(),
    historySync: z.boolean().optional(),
    providerMetadata: metadata,
  }),
  "message.edit": z.object({
    conversation,
    ...messageIdentity,
    textContent: z.string().max(100_000).optional(),
    providerMetadata: metadata,
  }),
  "message.delete": z.object({
    conversation,
    ...messageIdentity,
    providerMetadata: metadata,
  }),
  "reaction.upsert": z.object({
    conversation,
    messageExternalId: text(512),
    messageIdentityScope: text(600),
    externalReactionId: optionalText(512),
    externalEventScope: optionalText(600),
    reactor: endpoint,
    emoji: text(64),
  }),
  "reaction.delete": z.object({
    conversation,
    messageExternalId: text(512),
    messageIdentityScope: text(600),
    externalReactionId: optionalText(512),
    externalEventScope: optionalText(600),
    reactor: endpoint,
    emoji: text(64),
  }),
  "delivery.update": z.object({
    messageExternalId: text(512),
    messageIdentityScope: text(600),
    recipient: endpoint.optional(),
    externalEventId: optionalText(512),
    externalEventScope: optionalText(600),
    status: text(64),
    errorCode: optionalText(128),
    errorDetail: optionalText(1024),
    providerMetadata: metadata,
  }),
  "attachment.failed": z.object({
    messageExternalId: text(512),
    messageIdentityScope: text(600),
    attachment,
  }),
  "endpoint.state": z.object({
    endpoint,
    providerBlockState: z.enum(["allowed", "blocked"]).optional(),
    reachability: z.enum(["reachable", "unreachable", "pending"]).optional(),
    reason: optionalText(128),
  }),
  "typing.update": z.object({
    conversation,
    participant: endpoint.optional(),
    isTyping: z.boolean(),
    expiresAt: timestamp.optional(),
  }),
};

const envelope = z.object({
  eventId: text(255),
  kind: z.string(),
  providerOccurredAt: timestamp.optional(),
  payload: z.unknown(),
});

const delivery = z.object({ events: z.array(envelope).min(1).max(256) });

/** A gateway delivered something this API will not act on. */
export class GatewayIngressRejectedError extends ChannelIngressPayloadError {
  constructor(message: string) {
    super(message);
    this.name = "GatewayIngressRejectedError";
  }
}

export interface GatewayIngressContext {
  companyId: string;
  channelAccountId: string;
  channel: Channel;
  receivedAt: string;
}

/**
 * Turn a verified delivery into normalized events.
 *
 * One bad event rejects the whole delivery. Applying the rest would move the
 * gateway's stream position past an event that was never stored, and the
 * gateway has no way to learn which one to send again.
 */
export function normalizeGatewayDelivery(
  body: unknown,
  context: GatewayIngressContext,
): NormalizedChannelEvent[] {
  const parsed = delivery.safeParse(body);
  if (!parsed.success) {
    throw new GatewayIngressRejectedError("gateway delivery is malformed");
  }
  return parsed.data.events.map((entry) => {
    const schema = Object.hasOwn(payloadSchemas, entry.kind)
      ? payloadSchemas[entry.kind]
      : undefined;
    if (!schema) {
      throw new GatewayIngressRejectedError(
        `gateway event kind is not accepted: ${entry.kind}`,
      );
    }
    const payload = schema.safeParse(entry.payload);
    if (!payload.success) {
      throw new GatewayIngressRejectedError(
        `gateway ${entry.kind} event is malformed`,
      );
    }
    const event = {
      contractVersion: 1,
      eventId: entry.eventId,
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
      channel: context.channel,
      provider: "external_gateway",
      kind: entry.kind,
      ...(entry.providerOccurredAt
        ? { providerOccurredAt: entry.providerOccurredAt }
        : {}),
      receivedAt: context.receivedAt,
      payload: payload.data,
    } as unknown as NormalizedChannelEvent;
    assertNormalizedChannelEvent(event);
    return event;
  });
}
