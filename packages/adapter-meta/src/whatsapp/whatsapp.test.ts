import { describe, expect, test } from "bun:test";
import type {
  NormalizedChannelEvent,
  OutboundMessageIntent,
} from "@wateaminbox/shared";
import { MetaLocalFailureError } from "../core/errors";
import { type MetaFetch, MetaGraphClient } from "../core/graph";
import { signMetaPayload } from "../core/signature";
import {
  WHATSAPP_CAPABILITIES_VERSION,
  WhatsAppCloudAdapter,
  whatsAppCloudCapabilities,
} from "./adapter";
import { downloadWhatsAppMedia, getWhatsAppPhoneNumber } from "./api";
import type { MetaNormalizationContext } from "../core/adapter";
import type { MetaSkippedItem } from "../core/webhook";
import {
  isWhatsAppBsuid,
  normalizeWhatsAppDelivery,
  splitWhatsAppEntry,
  WHATSAPP_CLOUD_ALIAS_SCOPE,
  WHATSAPP_CLOUD_MESSAGE_SCOPE,
  WHATSAPP_CLOUD_USER_SCOPE,
  whatsAppDeliveryIdentifiers,
} from "./normalize";
import {
  buildWhatsAppTemplateMessage,
  listWhatsAppTemplates,
  parseWhatsAppTemplate,
  templateParameterOrder,
  WhatsAppTemplateInputError,
} from "./templates";
import {
  WhatsAppCloudTransport,
  type WhatsAppTransportPorts,
  whatsAppMediaKind,
} from "./transport";

const encoder = new TextEncoder();
const SECRET = "0123456789abcdef0123456789abcdef";
const TOKEN = "EAAtesttokentesttokentesttoken";
const PHONE_ID = "106540352242922";
const CUSTOMER = "16505551234";
const BSUID = "US.13491208655302741918";
const context = {
  companyId: "11111111-1111-4111-8111-111111111111",
  channelAccountId: "22222222-2222-4222-8222-222222222222",
  receivedAt: "2026-09-08T12:00:01.000Z",
};

function value(extra: Record<string, unknown>, phoneNumberId = PHONE_ID) {
  return {
    messaging_product: "whatsapp",
    metadata: {
      display_phone_number: "15550001111",
      phone_number_id: phoneNumberId,
    },
    contacts: [{ profile: { name: "Ada Lovelace" }, wa_id: CUSTOMER }],
    ...extra,
  };
}

function message(extra: Record<string, unknown>) {
  return {
    from: CUSTOMER,
    id: "wamid.HBgM1",
    timestamp: "1788868800",
    ...extra,
  };
}

function normalize(extra: Record<string, unknown>): NormalizedChannelEvent[] {
  return normalizeWhatsAppDelivery(
    { externalAccountId: PHONE_ID, payload: value(extra) },
    context,
  );
}

function upsert(events: NormalizedChannelEvent[]) {
  const event = events.find((candidate) => candidate.kind === "message.upsert");
  if (!event || event.kind !== "message.upsert") throw new Error("no upsert");
  return event.payload;
}

describe("WhatsApp Cloud webhook routing", () => {
  test("routes each change to the phone number it names", () => {
    const deliveries = splitWhatsAppEntry({
      id: "WABA",
      raw: {
        id: "WABA",
        changes: [
          { field: "messages", value: value({ messages: [] }) },
          {
            field: "messages",
            value: value({ messages: [] }, "999990000011111"),
          },
          { field: "account_update", value: { event: "VERIFIED" } },
          { field: "messages", value: { messaging_product: "whatsapp" } },
          {
            field: "messages",
            value: { ...value({}), messaging_product: "other" },
          },
          "junk",
        ],
      },
    });
    expect(deliveries.map((delivery) => delivery.externalAccountId)).toEqual([
      PHONE_ID,
      "999990000011111",
    ]);
    expect(splitWhatsAppEntry({ id: "WABA", raw: {} })).toEqual([]);
  });
});

describe("WhatsApp Cloud inbound normalization", () => {
  test("text becomes endpoint, conversation and message events", () => {
    const events = normalize({
      messages: [message({ type: "text", text: { body: "hello" } })],
    });
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    for (const event of events) {
      expect(event.channel).toBe("whatsapp");
      expect(event.provider).toBe("meta_cloud");
      expect(event.companyId).toBe(context.companyId);
      expect(event.channelAccountId).toBe(context.channelAccountId);
      expect(event.providerOccurredAt).toBe("2026-09-08T12:00:00.000Z");
    }
    expect(upsert(events)).toMatchObject({
      conversation: {
        kind: "direct",
        externalThreadId: CUSTOMER,
        clientThreadKey: `whatsapp-cloud:${CUSTOMER}`,
      },
      externalMessageId: "wamid.HBgM1",
      externalIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
      direction: "inbound",
      normalizedType: "text",
      textContent: "hello",
      sender: {
        externalId: CUSTOMER,
        identityScope: "whatsapp-cloud-user",
        endpointKind: "person",
        displayName: "Ada Lovelace",
        addressDisplay: `+${CUSTOMER}`,
        normalizedAddress: CUSTOMER,
      },
    });
  });

  test("a redelivery produces the same event identities", () => {
    const body = {
      messages: [message({ type: "text", text: { body: "hello" } })],
    };
    const first = normalize(body);
    const again = normalizeWhatsAppDelivery(
      { externalAccountId: PHONE_ID, payload: value(body) },
      { ...context, receivedAt: "2026-09-08T12:30:00.000Z" },
    );
    expect(again.map((event) => event.eventId)).toEqual(
      first.map((event) => event.eventId),
    );
  });

  test("media carries the media ID for a deferred, authenticated download", () => {
    const image = upsert(
      normalize({
        messages: [
          message({
            type: "image",
            image: {
              id: "MEDIA1",
              mime_type: "image/jpeg",
              sha256: "x",
              caption: "look",
            },
          }),
        ],
      }),
    );
    expect(image).toMatchObject({
      normalizedType: "image",
      textContent: "look",
      attachments: [
        {
          ordinal: 0,
          kind: "image",
          providerAttachmentId: "MEDIA1",
          contentType: "image/jpeg",
          status: "pending",
        },
      ],
    });
    const voice = upsert(
      normalize({
        messages: [
          message({
            type: "audio",
            audio: {
              id: "MEDIA2",
              mime_type: "audio/ogg; codecs=opus",
              voice: true,
            },
          }),
        ],
      }),
    );
    expect(voice.normalizedType).toBe("audio");
    expect(voice.attachments?.[0]?.contentType).toBe("audio/ogg");
    expect(voice.providerMetadata).toEqual({ voice: true });
    const document = upsert(
      normalize({
        messages: [
          message({
            type: "document",
            document: {
              id: "MEDIA3",
              mime_type: "application/pdf",
              filename: "Quote.pdf",
            },
          }),
        ],
      }),
    );
    expect(document.attachments?.[0]).toMatchObject({
      kind: "document",
      fileName: "Quote.pdf",
    });
    for (const type of ["video", "sticker"]) {
      expect(
        upsert(
          normalize({
            messages: [
              message({ type, [type]: { id: "M", mime_type: "x/y" } }),
            ],
          }),
        ).normalizedType,
      ).toBe(type);
    }
  });

  test("location, contacts and interactive replies stay readable", () => {
    const location = upsert(
      normalize({
        messages: [
          message({
            type: "location",
            location: {
              latitude: 13.75,
              longitude: 100.5,
              name: "Office",
              address: "1 Road",
            },
          }),
        ],
      }),
    );
    expect(location.normalizedType).toBe("location");
    expect(location.textContent).toBe(
      "Office\n1 Road\nhttps://maps.google.com/?q=13.75,100.5",
    );
    expect(location.providerMetadata).toEqual({
      latitude: 13.75,
      longitude: 100.5,
    });

    const contacts = upsert(
      normalize({
        messages: [
          message({
            type: "contacts",
            contacts: [
              {
                name: { formatted_name: "Grace Hopper" },
                phones: [{ phone: "+1 650 555 0100", wa_id: "16505550100" }],
              },
            ],
          }),
        ],
      }),
    );
    expect(contacts.normalizedType).toBe("contact");
    expect(contacts.textContent).toBe("Grace Hopper +1 650 555 0100");
    expect(contacts.providerMetadata).toEqual({
      contactCards: [
        {
          displayName: "Grace Hopper",
          phoneNumbers: [{ value: "+1 650 555 0100" }],
        },
      ],
    });

    const button = upsert(
      normalize({
        messages: [
          message({
            type: "interactive",
            interactive: {
              type: "button_reply",
              button_reply: { id: "yes", title: "Yes please" },
            },
          }),
        ],
      }),
    );
    expect(button).toMatchObject({
      normalizedType: "text",
      textContent: "Yes please",
    });
    const list = upsert(
      normalize({
        messages: [
          message({
            type: "interactive",
            interactive: {
              type: "list_reply",
              list_reply: { id: "p2", title: "Plan B", description: "Monthly" },
            },
          }),
        ],
      }),
    );
    expect(list.textContent).toBe("Plan B\nMonthly");
    const templateButton = upsert(
      normalize({
        messages: [
          message({
            type: "button",
            button: { text: "Stop", payload: "STOP" },
          }),
        ],
      }),
    );
    expect(templateButton.textContent).toBe("Stop");
  });

  test("a reply names the message it answers", () => {
    const reply = upsert(
      normalize({
        messages: [
          message({
            type: "text",
            text: { body: "this one" },
            context: { from: "15550001111", id: "wamid.ORIGINAL" },
          }),
        ],
      }),
    );
    expect(reply.replyToExternalMessageId).toBe("wamid.ORIGINAL");
  });

  test("reactions are added and taken back against the reacted message", () => {
    const added = normalize({
      messages: [
        message({
          type: "reaction",
          reaction: { message_id: "wamid.TARGET", emoji: "👍" },
        }),
      ],
    });
    const reaction = added.find((event) => event.kind === "reaction.upsert");
    expect(reaction?.payload).toMatchObject({
      messageExternalId: "wamid.TARGET",
      messageIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
      externalReactionId: `${CUSTOMER}:wamid.TARGET`,
      emoji: "👍",
    });
    const removed = normalize({
      messages: [
        message({
          id: "wamid.R2",
          type: "reaction",
          reaction: { message_id: "wamid.TARGET" },
        }),
      ],
    });
    expect(removed.some((event) => event.kind === "reaction.delete")).toBe(
      true,
    );
    expect(
      (
        removed.find((event) => event.kind === "reaction.delete")?.payload as {
          externalReactionId: string;
        }
      ).externalReactionId,
    ).toBe(`${CUSTOMER}:wamid.TARGET`);
  });

  test("unsupported and unknown types degrade to a readable placeholder", () => {
    const unsupported = upsert(
      normalize({
        messages: [
          message({
            type: "unsupported",
            errors: [{ code: 131051, title: "Message type unknown" }],
          }),
        ],
      }),
    );
    expect(unsupported.normalizedType).toBe("text");
    expect(unsupported.textContent).toContain("Unsupported WhatsApp message");
    expect(unsupported.textContent).toContain("Message type unknown");
    const future = upsert(
      normalize({ messages: [message({ type: "hologram", hologram: {} })] }),
    );
    expect(future.textContent).toContain("(hologram)");
    expect(future.providerMetadata).toEqual({ unsupportedType: "hologram" });
    const brokenMedia = upsert(
      normalize({ messages: [message({ type: "image", image: {} })] }),
    );
    expect(brokenMedia.attachments).toBeUndefined();
    expect(brokenMedia.textContent).toContain("Unsupported");
  });

  test("statuses become delivery updates with error codes", () => {
    const events = normalize({
      statuses: [
        {
          id: "wamid.OUT1",
          status: "sent",
          timestamp: "1788868800",
          recipient_id: CUSTOMER,
        },
        {
          id: "wamid.OUT1",
          status: "delivered",
          timestamp: "1788868801",
          recipient_id: CUSTOMER,
        },
        {
          id: "wamid.OUT1",
          status: "read",
          timestamp: "1788868802",
          recipient_id: CUSTOMER,
        },
        {
          id: "wamid.OUT2",
          status: "failed",
          timestamp: "1788868803",
          recipient_id: CUSTOMER,
          errors: [
            {
              code: 131047,
              title: "Re-engagement message",
              error_data: { details: "More than 24 hours have passed" },
            },
          ],
        },
        { id: "wamid.OUT3", status: "deleted" },
        { status: "sent" },
      ],
    });
    expect(events.map((event) => event.kind)).toEqual([
      "delivery.update",
      "delivery.update",
      "delivery.update",
      "delivery.update",
    ]);
    expect(events.map((event) => event.eventId)).toEqual([
      "whatsapp:wamid.OUT1:status:sent",
      "whatsapp:wamid.OUT1:status:delivered",
      "whatsapp:wamid.OUT1:status:read",
      "whatsapp:wamid.OUT2:status:failed",
    ]);
    expect(events[3]?.payload).toMatchObject({
      messageExternalId: "wamid.OUT2",
      messageIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
      status: "failed",
      errorCode: "whatsapp_window_closed",
      errorDetail: "Re-engagement message - More than 24 hours have passed",
    });
    expect(
      (events[0]?.payload as { errorCode?: string }).errorCode,
    ).toBeUndefined();
  });

  test("malformed items are skipped without losing their neighbours", () => {
    const events = normalize({
      messages: [
        "junk",
        { id: "wamid.X", type: "text" },
        message({ from: "not-a-number", type: "text", text: { body: "x" } }),
        message({ id: "wamid.GOOD", type: "text", text: { body: "kept" } }),
      ],
    });
    expect(
      events.filter((event) => event.kind === "message.upsert"),
    ).toHaveLength(1);
    expect(upsert(events).textContent).toBe("kept");
    expect(
      normalizeWhatsAppDelivery(
        { externalAccountId: PHONE_ID, payload: "junk" },
        context,
      ),
    ).toEqual([]);
  });
});

describe("WhatsApp business-scoped user IDs", () => {
  // Review finding 2. Field names as in Meta's "Business-scoped user IDs"
  // document: `from_user_id` on a message, `user_id` on a contact,
  // `recipient_user_id` on a status.
  const PARENT = "US.ENT.11815799212886844830";
  const bsuidOnly = {
    contacts: [
      {
        profile: { name: "Sheena Nelson", username: "realsheenanelson" },
        user_id: BSUID,
        parent_user_id: PARENT,
      },
    ],
    messages: [
      {
        from_user_id: BSUID,
        from_parent_user_id: PARENT,
        id: "wamid.BSUID1",
        timestamp: "1788868800",
        type: "text",
        text: { body: "Does it come in another color?" },
      },
    ],
  };
  const run = (
    extra: Record<string, unknown>,
    more: Partial<MetaNormalizationContext> = {},
  ) =>
    normalizeWhatsAppDelivery(
      { externalAccountId: PHONE_ID, payload: value(extra) },
      { ...context, ...more },
    );
  const endpoints = (events: NormalizedChannelEvent[]) =>
    events.flatMap((event) =>
      event.kind === "endpoint.upsert" ? [event.payload] : [],
    );

  test("recognises a BSUID and refuses a parent BSUID as an identity", () => {
    expect(isWhatsAppBsuid(BSUID)).toBe(true);
    expect(isWhatsAppBsuid("US.ENT.11815799212886844830")).toBe(false);
    expect(isWhatsAppBsuid("16505551234")).toBe(false);
    expect(isWhatsAppBsuid("us.123")).toBe(false);
  });

  test("a message from a username holder with no phone number is stored", () => {
    const skipped: MetaSkippedItem[] = [];
    const events = run(bsuidOnly, { onSkip: (item) => skipped.push(item) });
    expect(skipped).toEqual([]);
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    expect(endpoints(events)[0]).toEqual({
      endpoint: {
        externalId: BSUID,
        identityScope: WHATSAPP_CLOUD_USER_SCOPE,
        endpointKind: "person",
        displayName: "Sheena Nelson",
        addressDisplay: "@realsheenanelson",
        normalizedAddress: undefined,
      },
      verificationState: "provider_verified",
      providerMetadata: {
        bsuid: BSUID,
        parentBsuid: PARENT,
        username: "realsheenanelson",
      },
    });
    const payload = upsert(events);
    expect(payload.conversation).toEqual({
      externalThreadId: BSUID,
      clientThreadKey: `whatsapp-cloud:${BSUID}`,
      kind: "direct",
    });
    expect(payload.textContent).toBe("Does it come in another color?");
    expect(payload.sender?.externalId).toBe(BSUID);
  });

  test("both identifiers on one message make one person with an alias", () => {
    const events = run({
      contacts: [
        { profile: { name: "Ada Lovelace" }, wa_id: CUSTOMER, user_id: BSUID },
      ],
      messages: [
        message({
          from_user_id: BSUID,
          type: "text",
          text: { body: "hello" },
        }),
      ],
    });
    const [person, alias] = endpoints(events);
    // Keyed by the phone number, as every conversation before BSUIDs was.
    expect(person?.endpoint).toMatchObject({
      externalId: CUSTOMER,
      normalizedAddress: CUSTOMER,
      addressDisplay: `+${CUSTOMER}`,
    });
    expect(person?.providerMetadata).toEqual({ bsuid: BSUID });
    expect(alias).toEqual({
      endpoint: {
        externalId: BSUID,
        identityScope: WHATSAPP_CLOUD_ALIAS_SCOPE,
        endpointKind: "alias",
      },
      verificationState: "provider_verified",
      providerMetadata: { aliasOf: CUSTOMER },
    });
    expect(upsert(events).conversation.externalThreadId).toBe(CUSTOMER);
    const aliasEvent = events.find((event) =>
      event.eventId.startsWith("whatsapp:alias:"),
    );
    // The same fact from any later webhook is the same event.
    expect(aliasEvent?.eventId).toBe(`whatsapp:alias:${BSUID}:${CUSTOMER}`);
  });

  test("the phone number disappearing does not split the person", () => {
    // The host has seen both identifiers; this webhook carries only one.
    const identities = new Map([
      [CUSTOMER, { externalId: CUSTOMER, phone: CUSTOMER }],
      [BSUID, { externalId: CUSTOMER, phone: CUSTOMER }],
    ]);
    const events = run(bsuidOnly, { identities });
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    const payload = upsert(events);
    expect(payload.conversation.clientThreadKey).toBe(
      `whatsapp-cloud:${CUSTOMER}`,
    );
    // The number is kept although this webhook left it out.
    expect(payload.sender).toMatchObject({
      externalId: CUSTOMER,
      normalizedAddress: CUSTOMER,
      addressDisplay: `+${CUSTOMER}`,
    });
  });

  test("the phone number appearing later joins the BSUID-keyed person", () => {
    const identities = new Map([[BSUID, { externalId: BSUID }]]);
    const events = run(
      {
        contacts: [
          { profile: { name: "Sheena" }, wa_id: CUSTOMER, user_id: BSUID },
        ],
        messages: [
          message({
            from_user_id: BSUID,
            type: "text",
            text: { body: "me again" },
          }),
        ],
      },
      { identities },
    );
    const [person, alias] = endpoints(events);
    expect(person?.endpoint).toMatchObject({
      externalId: BSUID,
      normalizedAddress: CUSTOMER,
      addressDisplay: `+${CUSTOMER}`,
    });
    expect(alias).toMatchObject({
      endpoint: { externalId: CUSTOMER, endpointKind: "alias" },
      providerMetadata: { aliasOf: BSUID },
    });
    expect(upsert(events).conversation.externalThreadId).toBe(BSUID);
  });

  test("two messages of one batch that name a new person differently stay one person", () => {
    const events = run({
      contacts: [{ profile: { name: "Ada" }, wa_id: CUSTOMER, user_id: BSUID }],
      messages: [
        message({ from_user_id: BSUID, type: "text", text: { body: "one" } }),
        {
          from_user_id: BSUID,
          id: "wamid.SECOND",
          timestamp: "1788868801",
          type: "text",
          text: { body: "two" },
        },
      ],
    });
    const threads = events.flatMap((event) =>
      event.kind === "message.upsert"
        ? [event.payload.conversation.clientThreadKey]
        : [],
    );
    expect(threads).toEqual([
      `whatsapp-cloud:${CUSTOMER}`,
      `whatsapp-cloud:${CUSTOMER}`,
    ]);
    expect(
      events.filter((event) => event.eventId.startsWith("whatsapp:alias:")),
    ).toHaveLength(1);
  });

  test("a status teaches the BSUID of a customer known by phone number", () => {
    const identities = new Map([
      [CUSTOMER, { externalId: CUSTOMER, phone: CUSTOMER }],
    ]);
    const events = run(
      {
        statuses: [
          {
            id: "wamid.OUT",
            status: "delivered",
            timestamp: "1788868800",
            recipient_id: CUSTOMER,
            recipient_user_id: BSUID,
          },
        ],
      },
      { identities },
    );
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "delivery.update",
    ]);
    expect(endpoints(events)[0]).toMatchObject({
      endpoint: {
        externalId: BSUID,
        identityScope: WHATSAPP_CLOUD_ALIAS_SCOPE,
      },
      providerMetadata: { aliasOf: CUSTOMER },
    });
    // Nothing to learn when the host knows neither, or both.
    expect(
      run({
        statuses: [
          {
            id: "wamid.OUT",
            status: "sent",
            recipient_id: CUSTOMER,
            recipient_user_id: BSUID,
          },
        ],
      }).map((event) => event.kind),
    ).toEqual(["delivery.update"]);
  });

  test("lists every identifier of a delivery for the host to resolve", () => {
    expect(
      whatsAppDeliveryIdentifiers({
        externalAccountId: PHONE_ID,
        payload: value({
          contacts: [{ wa_id: CUSTOMER, user_id: BSUID }],
          messages: [
            {
              from: "16505550000",
              id: "wamid.S",
              type: "system",
              system: {
                wa_id: "16505559999",
                user_id: "US.2222",
                previous_user_id: "US.1111",
              },
            },
          ],
          statuses: [
            { recipient_id: "16505558888", recipient_user_id: "GB.3" },
          ],
        }),
      }).sort(),
    ).toEqual(
      [
        CUSTOMER,
        BSUID,
        "16505550000",
        "16505559999",
        "US.2222",
        "US.1111",
        "16505558888",
        "GB.3",
      ].sort(),
    );
  });

  test("a number change is a system notice, and the new identifiers follow the person", () => {
    // Review finding 20: stored as `inbound` it raised unread, opened a
    // case and opened the 24-hour window.
    const identities = new Map([
      [CUSTOMER, { externalId: CUSTOMER, phone: CUSTOMER }],
    ]);
    const events = run(
      {
        contacts: undefined,
        messages: [
          {
            from: CUSTOMER,
            id: "wamid.SYS",
            timestamp: "1788868800",
            type: "system",
            system: {
              body: "User A changed from 16505551234 to 16505559999",
              wa_id: "16505559999",
              user_id: "US.2222",
              previous_user_id: BSUID,
              type: "user_changed_number",
            },
          },
        ],
      },
      { identities },
    );
    const payload = upsert(events);
    expect(payload.direction).toBe("system");
    expect(payload.normalizedType).toBe("system");
    expect(payload.sender).toBeUndefined();
    expect(payload.providerMetadata).toEqual({
      systemType: "user_changed_number",
    });
    // Filed in the conversation the customer already has...
    expect(payload.conversation.externalThreadId).toBe(CUSTOMER);
    const [person, ...aliases] = endpoints(events);
    // ...whose endpoint now carries the number and BSUID to reach them by.
    expect(person?.endpoint).toMatchObject({
      externalId: CUSTOMER,
      normalizedAddress: "16505559999",
    });
    expect(person?.providerMetadata).toEqual({ bsuid: "US.2222" });
    expect(aliases.map((alias) => alias.endpoint.externalId).sort()).toEqual(
      [BSUID, "16505559999", "US.2222"].sort(),
    );
    for (const alias of aliases) {
      expect(alias.providerMetadata).toEqual({ aliasOf: CUSTOMER });
    }
  });

  test("nothing is skipped silently", () => {
    const skipped: MetaSkippedItem[] = [];
    const events = run(
      {
        messages: [
          "junk",
          { id: "wamid.NOSENDER", type: "text", text: { body: "x" } },
          { from: CUSTOMER, type: "text" },
          message({ id: "wamid.NOTYPE", type: undefined }),
          message({ id: "wamid.R", type: "reaction", reaction: {} }),
          message({ type: "text", text: { body: "kept" } }),
        ],
        statuses: [
          null,
          { id: "wamid.S" },
          { id: "wamid.S", status: "deleted" },
        ],
      },
      { onSkip: (item) => skipped.push(item) },
    );
    expect(upsert(events).textContent).toBe("kept");
    expect(skipped).toEqual([
      { item: "message", reason: "not_an_object" },
      { item: "message", reason: "sender_missing" },
      { item: "message", reason: "id_missing" },
      { item: "message", reason: "type_missing" },
      { item: "message", reason: "reaction_target_missing" },
      { item: "status", reason: "not_an_object" },
      { item: "status", reason: "state_missing" },
      { item: "status", reason: "state_unsupported" },
    ]);
  });

  test("a delivery's arrays are bounded, and the overflow is reported", () => {
    const skipped: MetaSkippedItem[] = [];
    const statuses = Array.from({ length: 1003 }, (_, index) => ({
      id: `wamid.S${index}`,
      status: "sent",
    }));
    const events = run({ statuses }, { onSkip: (item) => skipped.push(item) });
    expect(events).toHaveLength(1000);
    expect(skipped).toEqual(
      Array.from({ length: 3 }, () => ({
        item: "status",
        reason: "over_delivery_limit",
      })),
    );
    const report: MetaSkippedItem[] = [];
    splitWhatsAppEntry(
      {
        id: "WABA",
        raw: {
          changes: [
            "junk",
            { field: "messages", value: { messaging_product: "other" } },
            { field: "messages", value: { messaging_product: "whatsapp" } },
            { field: "account_update", value: {} },
          ],
        },
      },
      (item) => report.push(item),
    );
    expect(report).toEqual([
      { item: "change", reason: "not_an_object" },
      { item: "change", reason: "not_whatsapp" },
      { item: "change", reason: "phone_number_id_missing" },
    ]);
  });

  test("text PostgreSQL cannot store never reaches an event", () => {
    // Review finding 1: a cut through an emoji left a lone surrogate, and a
    // NUL passed through; both made the delivery unstorable for ever.
    const long = `a${"😀".repeat(5000)}`;
    const events = run({
      contacts: [
        { profile: { name: `N\u0000ame${"😀".repeat(200)}` }, wa_id: CUSTOMER },
      ],
      messages: [
        message({ type: "text", text: { body: long } }),
        message({ id: "wamid.NUL", type: "text", text: { body: "x\u0000y" } }),
        message({
          id: "wamid.LONE",
          type: "text",
          text: { body: "half \ud83d emoji" },
        }),
      ],
    });
    const json = JSON.stringify(events);
    expect(json).not.toContain("\\u0000");
    expect(json).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i);
    const texts = events.flatMap((event) =>
      event.kind === "message.upsert" ? [event.payload.textContent] : [],
    );
    expect(texts[0]?.length).toBe(8191);
    expect(texts[0]?.endsWith("😀")).toBe(true);
    expect(texts[1]).toBe("xy");
    expect(texts[2]).toBe("half \ufffd emoji");
  });
});

describe("WhatsApp Cloud adapter ingress", () => {
  const body = encoder.encode(
    JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "WABA",
          changes: [
            {
              field: "messages",
              value: value({
                messages: [message({ type: "text", text: { body: "mine" } })],
              }),
            },
            {
              field: "messages",
              value: value(
                {
                  messages: [
                    message({
                      id: "wamid.OTHER",
                      type: "text",
                      text: { body: "someone else's" },
                    }),
                  ],
                },
                "999990000011111",
              ),
            },
          ],
        },
      ],
    }),
  );
  const ingress = (signature: string) => ({
    rawBody: body,
    headers: { "X-Hub-Signature-256": signature },
    receivedAt: context.receivedAt,
    trustedContext: {
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
    },
  });
  const adapter = new WhatsAppCloudAdapter({
    resolveAppSecret: () => SECRET,
    resolveExternalAccountId: async () => PHONE_ID,
  });

  test("verifies the signature before reading anything", async () => {
    await expect(
      adapter.verifyAndNormalizeIngress(ingress("sha256=" + "0".repeat(64))),
    ).rejects.toThrow("Meta webhook verification failed");
    await expect(
      new WhatsAppCloudAdapter({
        resolveAppSecret: () => null,
      }).verifyAndNormalizeIngress(ingress(signMetaPayload(body, SECRET))),
    ).rejects.toThrow("Meta webhook verification failed");
  });

  test("keeps only the trusted account's share of a delivery", async () => {
    const events = await adapter.verifyAndNormalizeIngress(
      ingress(signMetaPayload(body, SECRET)),
    );
    const texts = events
      .filter((event) => event.kind === "message.upsert")
      .map((event) => (event.payload as { textContent?: string }).textContent);
    expect(texts).toEqual(["mine"]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    const unknown = new WhatsAppCloudAdapter({
      resolveAppSecret: () => SECRET,
    });
    expect(
      await unknown.verifyAndNormalizeIngress(
        ingress(signMetaPayload(body, SECRET)),
      ),
    ).toEqual([]);
  });

  test("capabilities follow the customer-service window", async () => {
    const open = whatsAppCloudCapabilities(true);
    expect(open.templates).toBe(true);
    expect(
      open.messageTypes.find((type) => type.type === "text"),
    ).toMatchObject({ enabled: true });
    expect(
      open.messageTypes.find((type) => type.type === "text")?.templateRequired,
    ).toBeUndefined();
    const closed = whatsAppCloudCapabilities(false);
    expect(
      closed.messageTypes.find((type) => type.type === "text"),
    ).toMatchObject({
      enabled: true,
      templateRequired: true,
      unavailableReasonCode: "whatsapp_window_closed",
    });
    expect(
      closed.messageTypes.find((type) => type.type === "image")?.enabled,
    ).toBe(false);
    expect(
      closed.messageTypes.find((type) => type.type === "template")?.enabled,
    ).toBe(true);
    expect(closed.attachment.enabled).toBe(false);
    expect(closed.reactions).toBe(false);
    expect(closed.unavailableReasons.reactions?.code).toBe(
      "whatsapp_window_closed",
    );

    const windowed = new WhatsAppCloudAdapter({
      resolveAppSecret: () => SECRET,
      resolveLastInboundAt: async ({ conversationId }) =>
        conversationId === "recent" ? "2026-09-08T11:00:00.000Z" : null,
    });
    const base = {
      companyId: "c",
      channelAccountId: "a",
      now: "2026-09-08T12:00:00.000Z",
    };
    expect(
      (await windowed.resolveCapabilities(base)).constraints
        .messagingWindowOpen,
    ).toBe(true);
    expect(
      (
        await windowed.resolveCapabilities({
          ...base,
          conversationId: "recent",
        })
      ).constraints.messagingWindowOpen,
    ).toBe(true);
    expect(
      (
        await windowed.resolveCapabilities({
          ...base,
          conversationId: "silent",
        })
      ).constraints.messagingWindowOpen,
    ).toBe(false);
    // Without a resolver a conversation's window cannot be shown to be open.
    expect(
      (await adapter.resolveCapabilities({ ...base, conversationId: "recent" }))
        .constraints.messagingWindowOpen,
    ).toBe(false);
  });
});

function intent(payload: Record<string, unknown>): OutboundMessageIntent {
  return {
    id: "intent-1",
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    conversationId: "33333333-3333-4333-8333-333333333333",
    operation: "send",
    idempotencyKey: "key",
    requestFingerprint: "a".repeat(64),
    normalizedPayload: payload,
    attemptKey: "intent-1:1",
  };
}

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function harness(options: {
  lastInboundAt?: string | null;
  respond?: (call: Call) => Response | Promise<Response>;
  file?: { data: Uint8Array; contentType: string; fileName?: string };
  portError?: Error;
  recipient?: string;
  recordRecipient?: WhatsAppTransportPorts["recordRecipient"];
}) {
  const calls: Call[] = [];
  const fetchStub: MetaFetch = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    };
    calls.push(call);
    if (options.respond) return options.respond(call);
    return new Response(
      JSON.stringify(
        url.includes("/media")
          ? { id: "UPLOADED" }
          : { messages: [{ id: "wamid.SENT" }] },
      ),
      { status: 200 },
    );
  };
  const ports: WhatsAppTransportPorts = {
    resolveOutboundContext: async () => {
      if (options.portError) throw options.portError;
      return {
        accessToken: TOKEN,
        phoneNumberId: PHONE_ID,
        recipient: options.recipient ?? CUSTOMER,
        lastInboundAt:
          options.lastInboundAt === undefined
            ? "2026-09-08T11:00:00.000Z"
            : options.lastInboundAt,
      };
    },
    readAttachment: async () =>
      options.file ?? {
        data: new Uint8Array([1, 2, 3]),
        contentType: "image/jpeg",
        fileName: "a.jpg",
      },
    recordRecipient: options.recordRecipient,
  };
  const transport = new WhatsAppCloudTransport(
    new MetaGraphClient({ version: "v24.0", fetch: fetchStub }),
    ports,
    () => new Date("2026-09-08T12:00:00.000Z"),
  );
  return { transport, calls };
}

describe("WhatsApp Cloud outbound", () => {
  test("sends text and confirms with the wamid the status webhooks will name", async () => {
    const { transport, calls } = harness({});
    const result = await transport.send(
      intent({
        messageType: "text",
        textContent: "hi",
        replyToExternalMessageId: "wamid.Q",
      }),
    );
    expect(result).toEqual({
      outcome: "confirmed",
      externalMessageId: "wamid.SENT",
      externalIdentityScope: WHATSAPP_CLOUD_MESSAGE_SCOPE,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://graph.facebook.com/v24.0/${PHONE_ID}/messages`,
    );
    expect(calls[0]?.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: CUSTOMER,
      context: { message_id: "wamid.Q" },
      type: "text",
      text: { body: "hi", preview_url: false },
    });
  });

  test("refuses free-form messages outside the 24-hour window without calling Meta", async () => {
    for (const lastInboundAt of [null, "2026-09-07T11:59:59.000Z"]) {
      const { transport, calls } = harness({ lastInboundAt });
      expect(
        await transport.send(
          intent({ messageType: "text", textContent: "hi" }),
        ),
      ).toEqual({
        outcome: "permanent_failure",
        errorCode: "whatsapp_window_closed",
      });
      expect(
        await transport.send(
          intent({
            messageType: "image",
            textContent: "",
            attachments: [{ storageUri: "s3://b/k" }],
          }),
        ),
      ).toEqual({
        outcome: "permanent_failure",
        errorCode: "whatsapp_window_closed",
      });
      expect(calls).toHaveLength(0);
    }
  });

  test("a template goes out whatever the window", async () => {
    const { transport, calls } = harness({ lastInboundAt: null });
    const template = { name: "order_update", language: { code: "en_US" } };
    const result = await transport.send(
      intent({
        messageType: "template",
        textContent: "Your order shipped",
        template,
      }),
    );
    expect(result.outcome).toBe("confirmed");
    expect(calls[0]?.body).toMatchObject({
      type: "template",
      template,
      to: CUSTOMER,
    });
    const missing = harness({ lastInboundAt: null });
    expect(
      await missing.transport.send(intent({ messageType: "template" })),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_template_missing",
    });
  });

  test("uploads media, then sends it by ID with its caption", async () => {
    const { transport, calls } = harness({});
    const result = await transport.send(
      intent({
        messageType: "image",
        textContent: "see",
        attachments: [{ ordinal: 0, storageUri: "s3://b/k" }],
      }),
    );
    expect(result.outcome).toBe("confirmed");
    expect(calls.map((call) => call.url.split("/").pop())).toEqual([
      "media",
      "messages",
    ]);
    expect(calls[0]?.body).toBeInstanceOf(FormData);
    expect(calls[1]?.body).toMatchObject({
      type: "image",
      image: { id: "UPLOADED", caption: "see" },
    });
  });

  test("a file WhatsApp documents no way to send is refused before any upload", async () => {
    // Review finding 17: these were uploaded with their own type "as a
    // document", which Meta's media endpoint rejects.
    for (const [messageType, contentType] of [
      ["audio", "audio/webm;codecs=opus"],
      ["image", "image/gif"],
      ["document", "application/zip"],
      ["document", "text/csv"],
      ["image", "image/webp"],
    ] as const) {
      const { transport, calls } = harness({
        file: { data: new Uint8Array(10), contentType, fileName: "f" },
      });
      expect(
        await transport.send(
          intent({ messageType, attachments: [{ storageUri: "s3://b/k" }] }),
        ),
      ).toEqual({
        outcome: "permanent_failure",
        errorCode: "whatsapp_media_type_unsupported",
      });
      expect(calls).toHaveLength(0);
    }
    const ogg = harness({
      file: { data: new Uint8Array(10), contentType: "audio/ogg" },
    });
    await ogg.transport.send(
      intent({
        messageType: "audio",
        attachments: [{ storageUri: "s3://b/k" }],
      }),
    );
    expect(ogg.calls[1]?.body).toMatchObject({
      type: "audio",
      audio: { id: "UPLOADED" },
    });
    // A documented document type attached as something else still goes out.
    const pdf = harness({
      file: {
        data: new Uint8Array(10),
        contentType: "application/pdf",
        fileName: "quote.pdf",
      },
    });
    await pdf.transport.send(
      intent({
        messageType: "image",
        attachments: [{ storageUri: "s3://b/k" }],
      }),
    );
    expect(pdf.calls[1]?.body).toMatchObject({
      type: "document",
      document: { id: "UPLOADED", filename: "quote.pdf" },
    });
    expect(whatsAppMediaKind("voice", "audio/ogg")).toBe("audio");
    expect(whatsAppMediaKind("sticker", "image/webp")).toBe("sticker");
    expect(whatsAppMediaKind("video", "video/quicktime")).toBeNull();
  });

  test("capabilities advertise exactly the documented media types", () => {
    const capabilities = whatsAppCloudCapabilities(true);
    const types = (type: string) =>
      capabilities.messageTypes.find((entry) => entry.type === type)?.attachment
        ?.acceptedContentTypes;
    expect(types("image")).toEqual(["image/jpeg", "image/png"]);
    expect(types("video")).toEqual(["video/mp4", "video/3gpp"]);
    expect(types("sticker")).toEqual(["image/webp"]);
    expect(types("document")).toContain("application/pdf");
    expect(types("document")).not.toContain("application/zip");
    expect(capabilities.attachment.acceptedContentTypes).toContain("audio/ogg");
    expect(capabilities.version).toBe(WHATSAPP_CAPABILITIES_VERSION);
  });

  test("addresses a customer known only by a BSUID with `recipient`", async () => {
    // Review finding 2. Meta: `to` for a phone number, `recipient` for a
    // business-scoped user ID.
    const recorded: unknown[] = [];
    const { transport, calls } = harness({
      recipient: BSUID,
      respond: () =>
        Response.json({
          contacts: [{ input: BSUID, user_id: BSUID }],
          messages: [{ id: "wamid.B" }],
        }),
      recordRecipient: async (_target, recipient) => {
        recorded.push(recipient);
      },
    });
    expect(
      await transport.send(intent({ messageType: "text", textContent: "hi" })),
    ).toMatchObject({ outcome: "confirmed", externalMessageId: "wamid.B" });
    expect(calls[0]?.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      recipient: BSUID,
      type: "text",
      text: { body: "hi", preview_url: false },
    });
    expect(recorded).toEqual([{ sentTo: BSUID, userId: BSUID }]);

    const reaction = harness({ recipient: BSUID });
    await reaction.transport.perform({
      ...intent({}),
      operation: "reaction",
      payload: { externalMessageId: "wamid.X", emoji: "👍" },
    });
    expect(reaction.calls[0]?.body).toMatchObject({
      recipient: BSUID,
      type: "reaction",
    });

    const junk = harness({ recipient: "US.ENT.123" });
    expect(
      await junk.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_conversation_invalid",
    });
    expect(junk.calls).toHaveLength(0);
  });

  test("reports the WhatsApp ID a send was really delivered to", async () => {
    // Review finding 16: Mexico, Brazil and Argentina answer with a `wa_id`
    // that differs from the number dialled.
    const recorded: unknown[] = [];
    const { transport } = harness({
      recipient: "5215512345678",
      respond: () =>
        Response.json({
          contacts: [{ input: "5215512345678", wa_id: "525512345678" }],
          messages: [{ id: "wamid.MX" }],
        }),
      recordRecipient: async (_target, recipient) => {
        recorded.push(recipient);
      },
    });
    expect(
      await transport.send(intent({ messageType: "text", textContent: "hi" })),
    ).toMatchObject({ outcome: "confirmed", externalMessageId: "wamid.MX" });
    expect(recorded).toEqual([
      { sentTo: "5215512345678", waId: "525512345678" },
    ]);

    // A host that cannot record it does not fail a message that was sent.
    const failing = harness({
      respond: () =>
        Response.json({
          contacts: [{ wa_id: "525512345678" }],
          messages: [{ id: "wamid.OK" }],
        }),
      recordRecipient: async () => {
        throw new Error("database is down");
      },
    });
    expect(
      await failing.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toMatchObject({ outcome: "confirmed", externalMessageId: "wamid.OK" });
  });

  test("bounds text length and media size before contacting Meta", async () => {
    const long = harness({});
    expect(
      await long.transport.send(
        intent({ messageType: "text", textContent: "x".repeat(4097) }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_text_too_long",
    });
    expect(
      await long.transport.send(
        intent({ messageType: "text", textContent: "  " }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_message_empty",
    });
    expect(
      await long.transport.send(
        intent({ messageType: "poll", textContent: "x" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_message_type_unsupported",
    });
    const big = harness({
      file: {
        data: new Uint8Array(5 * 1024 * 1024 + 1),
        contentType: "image/png",
      },
    });
    expect(
      await big.transport.send(
        intent({
          messageType: "image",
          attachments: [{ storageUri: "s3://b/k" }],
        }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_media_too_large",
    });
    expect(long.calls).toHaveLength(0);
    expect(big.calls).toHaveLength(0);
  });

  test("maps Meta's answers to outcomes the dispatcher can act on", async () => {
    const graphError = (
      status: number,
      code: number,
      headers: Record<string, string> = {},
    ) =>
      harness({
        respond: () =>
          new Response(JSON.stringify({ error: { code, message: "x" } }), {
            status,
            headers,
          }),
      }).transport.send(intent({ messageType: "text", textContent: "hi" }));
    expect(await graphError(400, 131047)).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_window_closed",
    });
    expect(await graphError(400, 131026)).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_recipient_unreachable",
    });
    expect(await graphError(401, 190)).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_token_invalid",
    });
    expect(await graphError(429, 130429, { "retry-after": "3" })).toEqual({
      outcome: "transient_failure",
      errorCode: "whatsapp_rate_limited",
      retryAfterMs: 3_000,
    });
    // No send idempotency key exists: a lost answer must never be retried.
    const lost = harness({
      respond: () => {
        throw new Error("socket closed");
      },
    });
    expect(
      await lost.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "uncertain",
      errorCode: "whatsapp_send_outcome_unknown",
    });
    const noId = harness({
      respond: () =>
        new Response(JSON.stringify({ messages: [] }), { status: 200 }),
    });
    expect(
      (
        await noId.transport.send(
          intent({ messageType: "text", textContent: "hi" }),
        )
      ).outcome,
    ).toBe("uncertain");
    // An upload that got no answer sent nothing, so it is safe to retry.
    const uploadLost = harness({
      respond: (call) => {
        if (call.url.endsWith("/media")) throw new Error("socket closed");
        return new Response("{}");
      },
    });
    expect(
      await uploadLost.transport.send(
        intent({
          messageType: "image",
          attachments: [{ storageUri: "s3://b/k" }],
        }),
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "whatsapp_unavailable",
    });
    const local = harness({
      portError: new MetaLocalFailureError(
        "whatsapp_credential_key_unavailable",
      ),
    });
    expect(
      await local.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_credential_key_unavailable",
    });
  });

  test("reacts, marks as read, and declines what the Cloud API cannot do", async () => {
    const action = (operation: string, payload: Record<string, unknown>) => ({
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
      conversationId: "33333333-3333-4333-8333-333333333333",
      operation,
      idempotencyKey: "k",
      payload,
    });
    const { transport, calls } = harness({});
    expect(
      await transport.perform(
        action("reaction", { externalMessageId: "wamid.T", emoji: "👍" }),
      ),
    ).toEqual({
      outcome: "confirmed",
    });
    expect(calls[0]?.body).toMatchObject({
      type: "reaction",
      reaction: { message_id: "wamid.T", emoji: "👍" },
    });
    expect(
      await transport.perform(
        action("mark_read", { externalMessageId: "wamid.T" }),
      ),
    ).toEqual({
      outcome: "confirmed",
    });
    expect(calls[1]?.body).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.T",
    });
    for (const operation of ["edit", "delete"]) {
      expect(
        await transport.perform(
          action(operation, { externalMessageId: "wamid.T" }),
        ),
      ).toEqual({
        outcome: "unsupported",
        errorCode: "whatsapp_action_unsupported",
      });
    }
    expect((await transport.perform(action("reaction", {}))).outcome).toBe(
      "permanent_failure",
    );
    // Reading is allowed outside the window; reacting is not.
    const closed = harness({ lastInboundAt: null });
    expect(
      (
        await closed.transport.perform(
          action("mark_read", { externalMessageId: "wamid.T" }),
        )
      ).outcome,
    ).toBe("confirmed");
    expect(
      await closed.transport.perform(
        action("reaction", { externalMessageId: "wamid.T", emoji: "👍" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_window_closed",
    });
    // The adapter answers block requests itself and survives being unwired.
    const adapter = new WhatsAppCloudAdapter({
      resolveAppSecret: () => SECRET,
    });
    expect((await adapter.perform(action("endpoint.block", {}))).outcome).toBe(
      "unsupported",
    );
    expect(await adapter.send(intent({}))).toEqual({
      outcome: "permanent_failure",
      errorCode: "adapter_not_wired",
    });
  });
});

describe("WhatsApp Cloud Graph calls", () => {
  test("finds a phone number only inside the business account that owns it", async () => {
    const graph = new MetaGraphClient({
      fetch: async (url) => {
        expect(url).toContain("/102290129340398/phone_numbers");
        return new Response(
          JSON.stringify({
            data: [
              { id: "999", display_phone_number: "+1 555-000-9999" },
              {
                id: PHONE_ID,
                display_phone_number: "+1 555-000-1111",
                verified_name: "Acme",
                quality_rating: "GREEN",
              },
            ],
          }),
        );
      },
    });
    expect(
      await getWhatsAppPhoneNumber(graph, TOKEN, "102290129340398", PHONE_ID),
    ).toEqual({
      id: PHONE_ID,
      displayPhoneNumber: "+1 555-000-1111",
      phoneNumber: "15550001111",
      verifiedName: "Acme",
      qualityRating: "GREEN",
    });
    expect(
      await getWhatsAppPhoneNumber(
        graph,
        TOKEN,
        "102290129340398",
        "123456789012345",
      ),
    ).toBeNull();
    expect(
      await getWhatsAppPhoneNumber(graph, TOKEN, "../x", PHONE_ID),
    ).toBeNull();
  });

  test("downloads media in two authenticated steps, only from Meta's hosts", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetchStub: MetaFetch = async (url, init) => {
      seen.push({
        url,
        auth: (init?.headers as Record<string, string>).authorization,
      });
      if (url.startsWith("https://graph.facebook.com/")) {
        return new Response(
          JSON.stringify({
            url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1",
            mime_type: "image/jpeg",
            file_size: 3,
          }),
        );
      }
      return new Response(new Uint8Array([9, 9, 9]), {
        headers: { "content-type": "application/octet-stream" },
      });
    };
    const graph = new MetaGraphClient({ version: "v24.0", fetch: fetchStub });
    const media = await downloadWhatsAppMedia(
      graph,
      TOKEN,
      PHONE_ID,
      "MEDIA1",
      100,
      fetchStub,
    );
    expect([...media.data]).toEqual([9, 9, 9]);
    expect(media.contentType).toBe("image/jpeg");
    expect(seen[0]?.url).toBe(
      `https://graph.facebook.com/v24.0/MEDIA1?phone_number_id=${PHONE_ID}`,
    );
    expect(seen.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);

    const evil = new MetaGraphClient({
      fetch: async () =>
        new Response(JSON.stringify({ url: "https://169.254.169.254/latest" })),
    });
    await expect(
      downloadWhatsAppMedia(evil, TOKEN, PHONE_ID, "MEDIA1", 100),
    ).rejects.toThrow("invalid file reference");
    const huge = new MetaGraphClient({
      fetch: async () =>
        new Response(
          JSON.stringify({ url: "https://x.fbsbx.com/a", file_size: 101 }),
        ),
    });
    await expect(
      downloadWhatsAppMedia(huge, TOKEN, PHONE_ID, "MEDIA1", 100),
    ).rejects.toThrow("exceeds the download limit");
    const expired = new MetaGraphClient({
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: 100 } }), { status: 400 }),
    });
    await expect(
      downloadWhatsAppMedia(expired, TOKEN, PHONE_ID, "MEDIA1", 100),
    ).rejects.toThrow("invalid file reference");
    await expect(
      downloadWhatsAppMedia(graph, TOKEN, PHONE_ID, "../../etc", 100),
    ).rejects.toThrow("invalid file reference");
  });
});

describe("WhatsApp templates", () => {
  const approved = {
    id: "1",
    name: "order_update",
    language: "en_US",
    status: "APPROVED",
    category: "UTILITY",
    components: [
      { type: "HEADER", format: "TEXT", text: "Order {{1}}" },
      { type: "BODY", text: "Hi {{1}}, your order ships on {{2}}." },
      { type: "FOOTER", text: "Reply STOP to opt out" },
      {
        type: "BUTTONS",
        buttons: [
          { type: "QUICK_REPLY", text: "Thanks" },
          { type: "URL", text: "Track", url: "https://example.com/t/{{1}}" },
        ],
      },
    ],
  };

  test("reads variables in order and marks what it cannot send", () => {
    const template = parseWhatsAppTemplate(approved)!;
    expect(template.sendable).toBe(true);
    expect(template.header?.variables).toEqual(["1"]);
    expect(template.body.variables).toEqual(["1", "2"]);
    expect(template.buttons.map((button) => button.needsParameter)).toEqual([
      false,
      true,
    ]);
    const media = parseWhatsAppTemplate({
      ...approved,
      components: [
        { type: "HEADER", format: "IMAGE" },
        { type: "BODY", text: "Hello" },
      ],
    })!;
    expect(media.sendable).toBe(false);
    expect(media.unsupportedReason).toBe("header_media");
    expect(parseWhatsAppTemplate({ ...approved, name: "Bad Name" })).toBeNull();
    expect(
      parseWhatsAppTemplate({ ...approved, language: "english" }),
    ).toBeNull();
    expect(() => buildWhatsAppTemplateMessage(media, {})).toThrow(
      WhatsAppTemplateInputError,
    );
  });

  test("builds the send object and a readable preview", () => {
    const template = parseWhatsAppTemplate(approved)!;
    const built = buildWhatsAppTemplateMessage(template, {
      header: { "1": "#1042" },
      body: { "1": "Ada", "2": "Friday" },
      buttons: { "1": "abc123" },
    });
    expect(built.template).toEqual({
      name: "order_update",
      language: { code: "en_US" },
      components: [
        { type: "header", parameters: [{ type: "text", text: "#1042" }] },
        {
          type: "body",
          parameters: [
            { type: "text", text: "Ada" },
            { type: "text", text: "Friday" },
          ],
        },
        {
          type: "button",
          sub_type: "url",
          index: "1",
          parameters: [{ type: "text", text: "abc123" }],
        },
      ],
    });
    expect(built.previewText).toBe(
      "Order #1042\n\nHi Ada, your order ships on Friday.\n\nReply STOP to opt out",
    );
  });

  test("named parameters keep their names, and a plain template has no components", () => {
    const named = parseWhatsAppTemplate({
      name: "welcome",
      language: "en",
      status: "APPROVED",
      components: [{ type: "BODY", text: "Welcome {{first_name}}!" }],
    })!;
    expect(
      buildWhatsAppTemplateMessage(named, { body: { first_name: "Ada" } })
        .template,
    ).toEqual({
      name: "welcome",
      language: { code: "en" },
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", parameter_name: "first_name", text: "Ada" },
          ],
        },
      ],
    });
    const plain = parseWhatsAppTemplate({
      name: "hello_world",
      language: "en_US",
      status: "APPROVED",
      components: [{ type: "BODY", text: "Hello World" }],
    })!;
    expect(buildWhatsAppTemplateMessage(plain, {})).toEqual({
      template: { name: "hello_world", language: { code: "en_US" } },
      previewText: "Hello World",
    });
  });

  test("positional values are sent by number, whatever order the text uses them in", () => {
    // Review finding 7: "Bestellung {{2}} für {{1}}" sent ["#1042", "Ada"],
    // and the customer read "Bestellung Ada für #1042".
    const template = parseWhatsAppTemplate({
      name: "bestellung",
      language: "de",
      status: "APPROVED",
      components: [
        { type: "HEADER", format: "TEXT", text: "{{2}} / {{1}}" },
        { type: "BODY", text: "Bestellung {{2}} für {{1}} ({{3}})" },
      ],
    })!;
    // The form keeps the order a person reads the text in.
    expect(template.body.variables).toEqual(["2", "1", "3"]);
    const built = buildWhatsAppTemplateMessage(template, {
      header: { "1": "H1", "2": "H2" },
      body: { "1": "Ada", "2": "#1042", "3": "DHL" },
    });
    expect(built.template.components).toEqual([
      {
        type: "header",
        parameters: [
          { type: "text", text: "H1" },
          { type: "text", text: "H2" },
        ],
      },
      {
        type: "body",
        parameters: [
          { type: "text", text: "Ada" },
          { type: "text", text: "#1042" },
          { type: "text", text: "DHL" },
        ],
      },
    ]);
    expect(built.previewText).toBe("H2 / H1\n\nBestellung #1042 für Ada (DHL)");
    expect(templateParameterOrder(["10", "2", "1"])).toEqual(["1", "2", "10"]);
    // Named parameters are matched by name and keep their order.
    expect(templateParameterOrder(["order", "name"])).toEqual([
      "order",
      "name",
    ]);
  });

  test("asks Meta for one template by name, keeping only the exact match", async () => {
    // Review finding 22.
    const urls: string[] = [];
    const graph = new MetaGraphClient({
      version: "v24.0",
      fetch: async (url) => {
        urls.push(url);
        return Response.json({
          data: [
            { ...approved, name: "order_update_v2" },
            approved,
            { ...approved, language: "de" },
          ],
        });
      },
    });
    const found = await listWhatsAppTemplates(graph, TOKEN, "102290129340398", {
      name: "order_update",
    });
    expect(new URL(urls[0]!).searchParams.get("name")).toBe("order_update");
    expect(found.map((template) => [template.name, template.language])).toEqual(
      [
        ["order_update", "en_US"],
        ["order_update", "de"],
      ],
    );
  });

  test("refuses missing or malformed parameter values", () => {
    const template = parseWhatsAppTemplate(approved)!;
    const good = {
      header: { "1": "x" },
      body: { "1": "a", "2": "b" },
      buttons: { "1": "c" },
    };
    const reasons = (
      input: Parameters<typeof buildWhatsAppTemplateMessage>[1],
    ) => {
      try {
        buildWhatsAppTemplateMessage(template, input);
        return "ok";
      } catch (error) {
        return (error as WhatsAppTemplateInputError).reason;
      }
    };
    expect(reasons(good)).toBe("ok");
    expect(reasons({ ...good, body: { "1": "a" } })).toBe(
      "body_parameter_missing",
    );
    expect(reasons({ ...good, body: { "1": "a", "2": "line\nbreak" } })).toBe(
      "body_parameter_invalid",
    );
    expect(reasons({ ...good, header: {} })).toBe("header_parameter_missing");
    expect(reasons({ ...good, buttons: {} })).toBe("button_parameter_missing");
    expect(reasons({ ...good, buttons: { "1": "has space" } })).toBe(
      "button_parameter_invalid",
    );
  });
});
