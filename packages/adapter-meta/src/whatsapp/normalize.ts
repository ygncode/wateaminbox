import {
  assertNormalizedChannelEvent,
  type ExternalConversationReference,
  type ExternalEndpointReference,
  type MessageUpsertEventPayload,
  type NormalizedAttachment,
  type NormalizedChannelEvent,
} from "@wateaminbox/shared";
import type { MetaNormalizationContext } from "../core/adapter.js";
import {
  boundedItems,
  isRecord,
  type MetaRoutedDelivery,
  type MetaSkipReporter,
  type MetaWebhookEntry,
  metaId,
  metaTimestampToIso,
  optionalString,
} from "../core/webhook.js";

/**
 * The scope WhatsApp Cloud message IDs are unique in.
 *
 * A `wamid` is unique on its own, and a status update names its message by
 * that ID alone, so the scope cannot depend on the thread: a status must be
 * able to find its message without knowing the conversation.
 */
export const WHATSAPP_CLOUD_MESSAGE_SCOPE = "whatsapp-cloud-message";
/** The scope a customer's WhatsApp ID (`wa_id`) is unique in. */
export const WHATSAPP_CLOUD_USER_SCOPE = "whatsapp-cloud-user";

/**
 * Cloud API error codes worth a name of their own, because an operator can
 * act on each differently. The same code arrives two ways - as the answer to
 * a send, or later in a `failed` status - and reads the same either way.
 */
export const WHATSAPP_ERROR_CODES: Readonly<Record<number, string>> = {
  // Sent outside the customer-service window after all (clocks differ).
  131047: "whatsapp_window_closed",
  // Meta calls this a spam rate limit. It is a restriction on a number whose
  // messages were blocked or flagged, lifted in days: a final answer, never
  // a reason to try again in a minute.
  131048: "whatsapp_spam_rate_limited",
  // A message type that cannot be addressed to a BSUID (one-tap, zero-tap
  // and copy-code authentication templates need the phone number).
  131062: "whatsapp_recipient_needs_phone_number",
  131026: "whatsapp_recipient_unreachable",
  131030: "whatsapp_recipient_not_allowed",
  131031: "whatsapp_account_locked",
  131042: "whatsapp_payment_issue",
  // 131045 and 133010 are about the business's own number, not the
  // customer's: its registration or certificate is incomplete.
  131045: "whatsapp_phone_not_registered",
  131049: "whatsapp_marketing_limit_reached",
  131050: "whatsapp_recipient_opted_out",
  131051: "whatsapp_message_type_unsupported",
  131052: "whatsapp_media_rejected",
  131053: "whatsapp_media_rejected",
  132000: "whatsapp_template_parameter_mismatch",
  132001: "whatsapp_template_missing",
  132005: "whatsapp_template_text_too_long",
  132007: "whatsapp_template_policy_violation",
  132012: "whatsapp_template_parameter_mismatch",
  132015: "whatsapp_template_paused",
  132016: "whatsapp_template_disabled",
  133010: "whatsapp_phone_not_registered",
  10: "whatsapp_permission_denied",
  200: "whatsapp_permission_denied",
  100: "whatsapp_request_invalid",
};

const MEDIA_TYPES = ["image", "video", "audio", "document", "sticker"] as const;
type MediaType = (typeof MEDIA_TYPES)[number];
const MAX_TEXT = 8192;

/** A WhatsApp ID: the phone number in international format, digits only. */
export function isWhatsAppId(value: unknown): value is string {
  return typeof value === "string" && /^\d{5,20}$/.test(value);
}

/**
 * A business-scoped user ID (BSUID): a two-letter country code, a period and
 * up to 128 alphanumeric characters, e.g. `US.13491208655302741918`.
 *
 * WhatsApp sends it for every user, and instead of the phone number for a
 * user who adopted a username and has had no contact with this business
 * number in the last 30 days. It is scoped to the business portfolio and is
 * regenerated when the user changes their phone number.
 *
 * A parent BSUID (`US.ENT.…`, shared across enrolled portfolios) is a
 * different identifier and is not accepted here: Meta's contact book and
 * webhooks key a person by the per-portfolio BSUID.
 */
export function isWhatsAppBsuid(value: unknown): value is string {
  return (
    typeof value === "string" && /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/.test(value)
  );
}

/** Either identifier WhatsApp names a customer by. */
export function isWhatsAppUserIdentifier(value: unknown): value is string {
  return isWhatsAppId(value) || isWhatsAppBsuid(value);
}

/**
 * The scope the *other* identifiers of a customer are recorded in.
 *
 * One person has one endpoint in {@link WHATSAPP_CLOUD_USER_SCOPE}, keyed by
 * whichever identifier was seen first. Every further identifier that names
 * the same person (their BSUID when the endpoint is keyed by the phone
 * number, a new number after they changed it, ...) is a row of kind
 * `alias` in this scope whose metadata names that endpoint. The host looks
 * both up before a delivery is normalized, which is what keeps one person
 * from becoming two conversations when the phone number appears in one
 * webhook and not in the next.
 */
export const WHATSAPP_CLOUD_ALIAS_SCOPE = "whatsapp-cloud-alias";
export const WHATSAPP_CLOUD_ALIAS_KIND = "alias";

/** The thread key of a direct conversation with one customer. */
export function whatsAppCloudThreadKey(externalId: string): string {
  return `whatsapp-cloud:${externalId}`;
}

export interface WhatsAppCustomerIdentity {
  /** The endpoint's key: the first identifier this customer was seen by. */
  externalId: string;
  /** Their phone number (digits), when it is known. */
  phone?: string;
  /** Their username, without the `@`. */
  username?: string;
  displayName?: string;
}

/** The customer endpoint for a WhatsApp ID or a BSUID. */
export function whatsAppCloudEndpoint(
  identity: string | WhatsAppCustomerIdentity,
  displayName?: string,
): ExternalEndpointReference {
  const customer: WhatsAppCustomerIdentity =
    typeof identity === "string"
      ? {
          externalId: identity,
          phone: isWhatsAppId(identity) ? identity : undefined,
          displayName,
        }
      : identity;
  return {
    externalId: customer.externalId,
    identityScope: WHATSAPP_CLOUD_USER_SCOPE,
    endpointKind: "person",
    displayName: customer.displayName,
    // What an operator recognises the person by: the number when WhatsApp
    // shares it, otherwise their username.
    addressDisplay: customer.phone
      ? `+${customer.phone}`
      : customer.username
        ? `@${customer.username}`
        : undefined,
    // Digits only, the same form a linked-device contact's phone number is
    // stored in. It is what lets the workspace see that a customer of the
    // Business Platform number and a customer of a linked phone are the same
    // WhatsApp user. Absent for someone known only by a BSUID.
    normalizedAddress: customer.phone,
  };
}

export function whatsAppCloudConversation(
  externalId: string,
): ExternalConversationReference {
  return {
    externalThreadId: externalId,
    clientThreadKey: whatsAppCloudThreadKey(externalId),
    kind: "direct",
  };
}

/** The alias row that makes `identifier` resolve to `externalId`. */
export function whatsAppCloudAliasEndpoint(
  identifier: string,
): ExternalEndpointReference {
  return {
    externalId: identifier,
    identityScope: WHATSAPP_CLOUD_ALIAS_SCOPE,
    endpointKind: WHATSAPP_CLOUD_ALIAS_KIND,
  };
}

/**
 * Every customer identifier a delivery mentions, for the host to resolve
 * before normalizing (see {@link MetaNormalizationContext.identities}).
 * Bounded by the delivery's own bounded arrays.
 */
export function whatsAppDeliveryIdentifiers(
  delivery: MetaRoutedDelivery,
): string[] {
  const value = delivery.payload;
  if (!isRecord(value)) return [];
  const found = new Set<string>();
  const add = (candidate: unknown) => {
    if (isWhatsAppUserIdentifier(candidate)) found.add(candidate);
  };
  for (const contact of boundedItems(value.contacts, "contact")) {
    if (!isRecord(contact)) continue;
    add(contact.wa_id);
    add(contact.user_id);
  }
  for (const message of boundedItems(value.messages, "message")) {
    if (!isRecord(message)) continue;
    add(message.from);
    add(message.from_user_id);
    if (isRecord(message.system)) {
      add(message.system.wa_id);
      add(message.system.user_id);
      add(message.system.previous_user_id);
    }
  }
  for (const status of boundedItems(value.statuses, "status")) {
    if (!isRecord(status)) continue;
    add(status.recipient_id);
    add(status.recipient_user_id);
  }
  return [...found];
}

/**
 * One delivery per phone number an entry mentions.
 *
 * A WhatsApp entry is keyed by the business account, which can hold several
 * numbers; the number an update is for is in each change's metadata.
 */
export function splitWhatsAppEntry(
  entry: MetaWebhookEntry,
  report?: MetaSkipReporter,
): MetaRoutedDelivery[] {
  const deliveries: MetaRoutedDelivery[] = [];
  for (const change of boundedItems(entry.raw.changes, "change", report)) {
    if (!isRecord(change)) {
      report?.({ item: "change", reason: "not_an_object" });
      continue;
    }
    // Other fields (template status, account alerts, ...) are not read by
    // this version. Not an error, and not worth a log line per delivery.
    if (change.field !== "messages") continue;
    const value = change.value;
    if (!isRecord(value) || value.messaging_product !== "whatsapp") {
      report?.({ item: "change", reason: "not_whatsapp" });
      continue;
    }
    const metadata = value.metadata;
    const phoneNumberId = isRecord(metadata)
      ? metaId(metadata.phone_number_id)
      : undefined;
    if (!phoneNumberId) {
      report?.({ item: "change", reason: "phone_number_id_missing" });
      continue;
    }
    deliveries.push({ externalAccountId: phoneNumberId, payload: value });
  }
  return deliveries;
}

/**
 * Normalize one `messages` change without retaining the webhook payload.
 *
 * A malformed message or status is skipped rather than thrown: the delivery
 * is authentic and may carry other updates, and refusing all of them for one
 * bad item would lose messages Meta will not send again once acknowledged.
 * Every skip is reported through `context.onSkip`, so none is silent.
 */
export function normalizeWhatsAppDelivery(
  delivery: MetaRoutedDelivery,
  context: MetaNormalizationContext,
): NormalizedChannelEvent[] {
  const value = delivery.payload;
  if (!isRecord(value)) return [];
  const report = context.onSkip;
  // What this delivery itself establishes is added as it is read, so two
  // messages of one batch that name a new customer differently (one with the
  // phone number, one with only the BSUID) still land on one endpoint.
  const identities = new Map(context.identities ?? []);
  context = { ...context, identities };
  const profiles = contactProfiles(value.contacts);
  // Aliases this delivery already asked for, so a batch of messages from one
  // new customer records each alias once.
  const aliased = new Set<string>();
  const events: NormalizedChannelEvent[] = [];
  const push = (item: string, built: NormalizedChannelEvent[]) => {
    try {
      for (const event of built) assertNormalizedChannelEvent(event);
    } catch {
      // One item this package built wrongly must not cost the delivery its
      // other items.
      report?.({ item, reason: "contract_violation" });
      return;
    }
    events.push(...built);
  };
  for (const message of boundedItems(value.messages, "message", report)) {
    push("message", normalizeMessage(message, profiles, context, aliased));
  }
  for (const status of boundedItems(value.statuses, "status", report)) {
    push("status", normalizeStatus(status, context, aliased));
  }
  return events;
}

function envelope(
  context: Pick<
    MetaNormalizationContext,
    "companyId" | "channelAccountId" | "receivedAt"
  >,
  occurredAt?: string,
) {
  return {
    contractVersion: 1 as const,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    channel: "whatsapp" as const,
    provider: "meta_cloud" as const,
    providerOccurredAt: occurredAt,
    receivedAt: context.receivedAt,
  };
}

interface ContactProfile {
  name?: string;
  username?: string;
}

interface ResolvedCustomer extends WhatsAppCustomerIdentity {
  /** Identifiers of this person the host does not yet resolve to them. */
  newAliases: string[];
  /**
   * Other endpoints the host already holds for what this delivery shows to
   * be the same person (they wrote once with only a BSUID and once with only
   * a phone number, before any webhook named both).
   */
  duplicates: string[];
  bsuid?: string;
  parentBsuid?: string;
}

/**
 * Decide which endpoint a customer named by `phone` and/or `bsuid` is.
 *
 * The host's record wins: an identifier it already resolves keeps pointing
 * where it points. For someone new the phone number is the key when WhatsApp
 * shared it (it is what an operator types to start a conversation, and what
 * a linked device knows the same person by), otherwise the BSUID.
 */
function resolveCustomer(
  context: MetaNormalizationContext,
  identifiers: { phone?: string; bsuid?: string; others?: string[] },
  profile: ContactProfile | undefined,
  parentBsuid: string | undefined,
): ResolvedCustomer | null {
  const { phone, bsuid } = identifiers;
  const all = [
    ...new Set(
      [phone, bsuid, ...(identifiers.others ?? [])].filter((id): id is string =>
        Boolean(id),
      ),
    ),
  ];
  if (all.length === 0) return null;
  const known = all
    .map((id) => context.identities?.get(id))
    .find((identity) => identity !== undefined);
  const externalId = known?.externalId ?? phone ?? bsuid ?? all[0]!;
  const duplicates = [
    ...new Set(
      all
        .map((id) => context.identities?.get(id)?.externalId)
        .filter((id): id is string => Boolean(id) && id !== externalId),
    ),
  ];
  const newAliases = all.filter(
    (id) => id !== externalId && !context.identities?.has(id),
  );
  if (context.identities instanceof Map) {
    const resolved = { externalId, phone: phone ?? known?.phone };
    for (const id of all) context.identities.set(id, resolved);
  }
  return {
    externalId,
    // A webhook that leaves the number out does not mean it is unknown.
    phone: phone ?? known?.phone,
    username: profile?.username,
    displayName: profile?.name,
    bsuid,
    parentBsuid,
    newAliases,
    duplicates,
  };
}

/**
 * The events that record who a customer is: their endpoint, and one alias
 * row per further identifier.
 */
function identityEvents(
  context: MetaNormalizationContext,
  base: ReturnType<typeof envelope>,
  eventPrefix: string,
  customer: ResolvedCustomer,
  aliased: Set<string>,
): NormalizedChannelEvent[] {
  const events: NormalizedChannelEvent[] = [
    {
      ...base,
      eventId: `${eventPrefix}:endpoint.upsert`,
      kind: "endpoint.upsert",
      payload: {
        endpoint: whatsAppCloudEndpoint(customer),
        verificationState: "provider_verified",
        // Kept on the endpoint: the BSUID is what a message is addressed to
        // when the phone number is not known.
        providerMetadata: {
          ...(customer.bsuid ? { bsuid: customer.bsuid } : {}),
          ...(customer.parentBsuid
            ? { parentBsuid: customer.parentBsuid }
            : {}),
          ...(customer.username ? { username: customer.username } : {}),
        },
      },
    },
  ];
  // Two endpoints that turned out to be one person are not merged here:
  // each has its own conversation and history, and joining customers is an
  // operator's decision. Giving the other endpoint the same phone number is
  // what makes the workspace's merge suggestion propose them.
  if (customer.phone) {
    for (const duplicate of customer.duplicates) {
      events.push({
        ...base,
        providerOccurredAt: undefined,
        eventId: `whatsapp:same-person:${duplicate}:${customer.phone}`,
        kind: "endpoint.upsert",
        payload: {
          endpoint: whatsAppCloudEndpoint({
            externalId: duplicate,
            phone: customer.phone,
          }),
          verificationState: "provider_verified",
        },
      });
    }
  }
  for (const alias of customer.newAliases) {
    events.push(
      ...aliasEvents(context, base, alias, customer.externalId, aliased),
    );
  }
  return events;
}

function aliasEvents(
  context: MetaNormalizationContext,
  _base: ReturnType<typeof envelope>,
  alias: string,
  externalId: string,
  aliased: Set<string>,
): NormalizedChannelEvent[] {
  if (alias === externalId || aliased.has(alias)) return [];
  aliased.add(alias);
  return [whatsAppCloudAliasEvent(context, alias, externalId)];
}

/**
 * The event that records `alias` as another identifier of the customer whose
 * endpoint is keyed by `externalId`.
 */
export function whatsAppCloudAliasEvent(
  context: Pick<
    MetaNormalizationContext,
    "companyId" | "channelAccountId" | "receivedAt"
  >,
  alias: string,
  externalId: string,
): NormalizedChannelEvent {
  return {
    ...envelope(context),
    // Not tied to a message: the fact is the same whichever webhook
    // revealed it, so every later sighting is a duplicate.
    eventId: `whatsapp:alias:${alias}:${externalId}`,
    kind: "endpoint.upsert",
    payload: {
      endpoint: whatsAppCloudAliasEndpoint(alias),
      verificationState: "provider_verified",
      providerMetadata: { aliasOf: externalId },
    },
  };
}

function normalizeMessage(
  message: unknown,
  profiles: ReadonlyMap<string, ContactProfile>,
  context: MetaNormalizationContext,
  aliased: Set<string>,
): NormalizedChannelEvent[] {
  const report = context.onSkip;
  if (!isRecord(message)) {
    report?.({ item: "message", reason: "not_an_object" });
    return [];
  }
  const id = optionalString(message.id, 512);
  const type = optionalString(message.type, 64);
  if (!id || !type) {
    report?.({ item: "message", reason: id ? "type_missing" : "id_missing" });
    return [];
  }
  // Either may be absent: `from` for a user with a username this number has
  // not talked to in 30 days, `from_user_id` on API versions and accounts
  // that do not send BSUIDs yet.
  const phone = isWhatsAppId(message.from) ? message.from : undefined;
  const bsuid = isWhatsAppBsuid(message.from_user_id)
    ? message.from_user_id
    : undefined;
  const system =
    type === "system" && isRecord(message.system) ? message.system : undefined;
  // A "changed number" notice names the person three ways: who they were
  // (`from`, `previous_user_id`) and who they are now (`wa_id`, `user_id`).
  const newPhone =
    system && isWhatsAppId(system.wa_id) ? system.wa_id : undefined;
  const newBsuid =
    system && isWhatsAppBsuid(system.user_id) ? system.user_id : undefined;
  const previousBsuid =
    system && isWhatsAppBsuid(system.previous_user_id)
      ? system.previous_user_id
      : undefined;
  const profile =
    (phone ? profiles.get(phone) : undefined) ??
    (bsuid ? profiles.get(bsuid) : undefined);
  const customer = resolveCustomer(
    context,
    {
      phone,
      bsuid: bsuid ?? previousBsuid,
      others: [newPhone, newBsuid, previousBsuid].filter(
        (value): value is string => Boolean(value),
      ),
    },
    profile,
    optionalString(message.from_parent_user_id, 160),
  );
  if (!customer) {
    report?.({ item: "message", reason: "sender_missing" });
    return [];
  }
  if (system) {
    // From here on the person is reached at their new number and BSUID.
    if (newPhone) customer.phone = newPhone;
    if (newBsuid) customer.bsuid = newBsuid;
  }
  const from = customer.externalId;
  const occurredAt = metaTimestampToIso(message.timestamp);
  const base = envelope(context, occurredAt);
  const sender = whatsAppCloudEndpoint(customer);
  // A message sent in a group names the group; it must not be filed under
  // the sender's direct conversation.
  const groupId = optionalString(message.group_id, 256);
  const conversation: ExternalConversationReference = groupId
    ? {
        externalThreadId: groupId,
        clientThreadKey: `whatsapp-cloud-group:${groupId}`,
        kind: "group",
      }
    : whatsAppCloudConversation(from);
  const references: NormalizedChannelEvent[] = [
    ...identityEvents(context, base, `whatsapp:${id}`, customer, aliased),
    {
      ...base,
      eventId: `whatsapp:${id}:conversation.upsert`,
      kind: "conversation.upsert",
      payload: { conversation },
    },
  ];

  if (type === "reaction") {
    const reaction = message.reaction;
    const target = isRecord(reaction)
      ? optionalString(reaction.message_id, 512)
      : undefined;
    if (!isRecord(reaction) || !target) {
      report?.({ item: "message", reason: "reaction_target_missing" });
      return [];
    }
    const emoji = optionalString(reaction.emoji, 64);
    return [
      ...references,
      {
        ...base,
        eventId: `whatsapp:${id}:reaction`,
        // WhatsApp sends a reaction with no emoji when it is taken back.
        kind: emoji ? "reaction.upsert" : "reaction.delete",
        payload: {
          conversation,
          messageExternalId: target,
          messageIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
          // One reaction per person per message: a changed reaction replaces
          // the earlier one and a removal finds it.
          externalReactionId: `${from}:${target}`,
          externalEventScope: "whatsapp-cloud-reaction",
          reactor: sender,
          emoji: emoji ?? "",
        },
      },
    ];
  }

  const content = messageContent(type, message);
  const replyTo = isRecord(message.context)
    ? optionalString(message.context.id, 512)
    : undefined;
  // A notice from WhatsApp about the customer (they changed their number) is
  // not something the customer wrote. Filed as `system` it raises no unread
  // count, opens no case, and - what matters most - does not open the
  // 24-hour window, which only a real message from the customer does.
  const isSystem = content.normalizedType === "system";
  const payload: MessageUpsertEventPayload = {
    conversation,
    externalMessageId: id,
    externalIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
    direction: isSystem ? "system" : "inbound",
    ...(isSystem ? {} : { sender }),
    normalizedType: content.normalizedType,
    textContent: content.text,
    replyToExternalMessageId: replyTo,
    attachments: content.attachments,
    providerMetadata: content.metadata,
  };
  return [
    ...references,
    {
      ...base,
      eventId: `whatsapp:${id}:message.upsert`,
      kind: "message.upsert",
      payload,
    },
  ];
}

interface NormalizedContent {
  normalizedType: string;
  text?: string;
  attachments?: NormalizedAttachment[];
  metadata?: Record<string, unknown>;
}

function messageContent(
  type: string,
  message: Record<string, unknown>,
): NormalizedContent {
  if (type === "text") {
    const body = isRecord(message.text)
      ? optionalString(message.text.body, MAX_TEXT)
      : undefined;
    return { normalizedType: "text", text: body ?? "" };
  }
  if ((MEDIA_TYPES as readonly string[]).includes(type)) {
    return mediaContent(type as MediaType, message[type]);
  }
  if (type === "location") return locationContent(message.location);
  if (type === "contacts") return contactsContent(message.contacts);
  if (type === "interactive") {
    const interactive = isRecord(message.interactive)
      ? message.interactive
      : {};
    const reply = isRecord(interactive.button_reply)
      ? interactive.button_reply
      : isRecord(interactive.list_reply)
        ? interactive.list_reply
        : undefined;
    const title = reply ? optionalString(reply.title, MAX_TEXT) : undefined;
    const description = reply
      ? optionalString(reply.description, MAX_TEXT)
      : undefined;
    if (title) {
      return {
        normalizedType: "text",
        text: description ? `${title}\n${description}` : title,
        metadata: {
          interactiveReply: {
            kind: optionalString(interactive.type, 64) ?? "reply",
            id: reply ? optionalString(reply.id, 256) : undefined,
          },
        },
      };
    }
    return unsupported("interactive");
  }
  if (type === "button") {
    // The reply to a template's quick-reply button.
    const text = isRecord(message.button)
      ? optionalString(message.button.text, MAX_TEXT)
      : undefined;
    return text
      ? {
          normalizedType: "text",
          text,
          metadata: { templateButtonReply: true },
        }
      : unsupported("button");
  }
  if (type === "system") {
    const body = isRecord(message.system)
      ? optionalString(message.system.body, MAX_TEXT)
      : undefined;
    const kind = isRecord(message.system)
      ? optionalString(message.system.type, 64)
      : undefined;
    return {
      normalizedType: "system",
      text: body ?? "WhatsApp system update",
      metadata: kind ? { systemType: kind } : undefined,
    };
  }
  if (type === "order") {
    return {
      normalizedType: "text",
      text: "[Order received. Open WhatsApp Manager to see its details.]",
      metadata: { unsupportedType: "order" },
    };
  }
  // `unsupported` is WhatsApp's own type for what the Cloud API cannot
  // deliver (polls, view-once media, ...); `errors` says why.
  return unsupported(type, firstErrorTitle(message.errors));
}

function unsupported(type: string, reason?: string): NormalizedContent {
  const label =
    type === "unsupported" || type === "unknown" ? "" : ` (${type})`;
  return {
    normalizedType: "text",
    text: `[Unsupported WhatsApp message${label}${reason ? `: ${reason}` : ""}. Ask the customer to send it another way.]`,
    metadata: { unsupportedType: type },
  };
}

function mediaContent(type: MediaType, value: unknown): NormalizedContent {
  if (!isRecord(value)) return unsupported(type);
  const mediaId = optionalString(value.id, 512);
  if (!mediaId) return unsupported(type);
  const mimeType = optionalString(value.mime_type, 255)
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  const voice = type === "audio" && value.voice === true;
  return {
    normalizedType: type,
    text: optionalString(value.caption, MAX_TEXT),
    attachments: [
      {
        ordinal: 0,
        kind: type,
        providerAttachmentId: mediaId,
        fileName: optionalString(value.filename, 255),
        contentType: mimeType,
        status: "pending",
      },
    ],
    metadata: {
      ...(voice ? { voice: true } : {}),
      ...(type === "sticker" && value.animated === true
        ? { animated: true }
        : {}),
    },
  };
}

function locationContent(value: unknown): NormalizedContent {
  if (!isRecord(value)) return unsupported("location");
  const latitude = finiteNumber(value.latitude);
  const longitude = finiteNumber(value.longitude);
  if (latitude === undefined || longitude === undefined) {
    return unsupported("location");
  }
  const lines = [
    optionalString(value.name, 512),
    optionalString(value.address, 1024),
    `https://maps.google.com/?q=${latitude},${longitude}`,
  ].filter(Boolean);
  return {
    normalizedType: "location",
    text: lines.join("\n"),
    metadata: { latitude, longitude },
  };
}

function contactsContent(value: unknown): NormalizedContent {
  if (!Array.isArray(value) || value.length === 0) {
    return unsupported("contacts");
  }
  const cards: { displayName: string; phoneNumbers: { value: string }[] }[] =
    [];
  for (const contact of value.slice(0, 20)) {
    if (!isRecord(contact)) continue;
    const name = isRecord(contact.name)
      ? (optionalString(contact.name.formatted_name, 200) ??
        optionalString(contact.name.first_name, 200))
      : undefined;
    const phones = Array.isArray(contact.phones)
      ? contact.phones
          .slice(0, 10)
          .map((phone) =>
            isRecord(phone)
              ? (optionalString(phone.phone, 40) ??
                optionalString(phone.wa_id, 40))
              : undefined,
          )
          .filter((phone): phone is string => Boolean(phone))
      : [];
    if (!name && phones.length === 0) continue;
    cards.push({
      displayName: name ?? phones[0]!,
      phoneNumbers: phones.map((phone) => ({ value: phone })),
    });
  }
  if (cards.length === 0) return unsupported("contacts");
  return {
    normalizedType: "contact",
    text: cards
      .map((card) =>
        [card.displayName, ...card.phoneNumbers.map((phone) => phone.value)]
          .filter((part, index, parts) => parts.indexOf(part) === index)
          .join(" "),
      )
      .join("\n"),
    metadata: { contactCards: cards },
  };
}

function normalizeStatus(
  status: unknown,
  context: MetaNormalizationContext,
  aliased: Set<string>,
): NormalizedChannelEvent[] {
  const report = context.onSkip;
  if (!isRecord(status)) {
    report?.({ item: "status", reason: "not_an_object" });
    return [];
  }
  const id = optionalString(status.id, 512);
  const state = optionalString(status.status, 32);
  if (!id || !state) {
    report?.({ item: "status", reason: id ? "state_missing" : "id_missing" });
    return [];
  }
  if (!["sent", "delivered", "read", "failed"].includes(state)) {
    // `deleted`, `warning` and whatever Meta adds next.
    report?.({ item: "status", reason: "state_unsupported" });
    return [];
  }
  const error = Array.isArray(status.errors)
    ? status.errors.find(isRecord)
    : undefined;
  const errorCode =
    error && typeof error.code === "number" ? error.code : undefined;
  const errorData = error && isRecord(error.error_data) ? error.error_data : {};
  const errorDetail = error
    ? [optionalString(error.title, 300), optionalString(errorData.details, 500)]
        .filter(Boolean)
        .join(" - ") || optionalString(error.message, 500)
    : undefined;
  const base = envelope(context, metaTimestampToIso(status.timestamp));
  const events: NormalizedChannelEvent[] = [];
  // A status names its recipient by phone number and by BSUID. When the
  // host files that person under one and has never seen the other, this is
  // where it learns they are the same - before the day the customer writes
  // with only the BSUID.
  const phone = isWhatsAppId(status.recipient_id)
    ? status.recipient_id
    : undefined;
  const bsuid = isWhatsAppBsuid(status.recipient_user_id)
    ? status.recipient_user_id
    : undefined;
  if (phone && bsuid && context.identities) {
    const byPhone = context.identities.get(phone);
    const byBsuid = context.identities.get(bsuid);
    if (byPhone && !byBsuid) {
      events.push(
        ...aliasEvents(context, base, bsuid, byPhone.externalId, aliased),
      );
    } else if (byBsuid && !byPhone) {
      events.push(
        ...aliasEvents(context, base, phone, byBsuid.externalId, aliased),
      );
    }
  }
  events.push({
    ...base,
    // One event per message and state: Meta redelivers, and a message passes
    // through each state once.
    eventId: `whatsapp:${id}:status:${state}`,
    kind: "delivery.update",
    payload: {
      messageExternalId: id,
      messageIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
      externalEventId: `${id}:${state}`,
      externalEventScope: "whatsapp-cloud-status",
      status: state,
      ...(state === "failed"
        ? {
            errorCode:
              errorCode !== undefined
                ? (WHATSAPP_ERROR_CODES[errorCode] ??
                  `whatsapp_error_${errorCode}`)
                : "whatsapp_delivery_failed",
            errorDetail,
          }
        : {}),
    },
  });
  return events;
}

/** Profile name and username, by every identifier a contact entry carries. */
function contactProfiles(contacts: unknown): Map<string, ContactProfile> {
  const profiles = new Map<string, ContactProfile>();
  for (const contact of boundedItems(contacts, "contact")) {
    if (!isRecord(contact)) continue;
    const profile: ContactProfile = isRecord(contact.profile)
      ? {
          name: optionalString(contact.profile.name, 200),
          username: optionalString(contact.profile.username, 64)?.replace(
            /^@+/,
            "",
          ),
        }
      : {};
    if (!profile.name && !profile.username) continue;
    if (isWhatsAppId(contact.wa_id)) profiles.set(contact.wa_id, profile);
    if (isWhatsAppBsuid(contact.user_id))
      profiles.set(contact.user_id, profile);
  }
  return profiles;
}

function firstErrorTitle(errors: unknown): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  const error = errors.find(isRecord);
  return error ? optionalString(error.title, 200) : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
