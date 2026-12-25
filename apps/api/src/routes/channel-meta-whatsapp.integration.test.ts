import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  installFakeMetaGraph,
  loadMetaTestApp,
  type MetaGraphCall,
  type MetaTestWorkspace,
  metaDebugTokenResponse,
  postMetaWebhook,
  withMetaWorkspace,
} from "../channel-spine/providers/meta/test-harness.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;
const loaded = await loadMetaTestApp();
const { app } = loaded;
const { dispatchNextChannelOutbound } = await import(
  "../services/channel-outbound.service.js"
);
const { dispatchNextChannelAttachmentFetch } = await import(
  "../services/channel-attachment-fetch.service.js"
);
const { dispatchNextChannelEventRetry } = await import(
  "../services/channel-event-retry.service.js"
);
const { clearWhatsAppTemplateCache } = await import(
  "../services/whatsapp-template.service.js"
);
const { claimConnectedSession, createConnectionSession } = await import(
  "../services/whatsapp/session.js"
);
const { suggestContactMerges } = await import(
  "../services/contact-merge.service.js"
);
const { uploadMedia } = await import("../lib/storage.js");

/**
 * WhatsApp Business Platform (Cloud API), end to end through the routes: the
 * real Graph client, adapter, webhook, dispatcher and queues against a
 * stand-in for Meta at the network edge.
 */
const TOKEN = "EAAwhatsappintegrationtokenintegration01";
const WABA = "202290129340398";
const PIXEL = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

const TEMPLATES = [
  {
    id: "1",
    name: "order_update",
    language: "en_US",
    status: "APPROVED",
    category: "UTILITY",
    components: [
      { type: "BODY", text: "Hi {{1}}, your order ships on {{2}}." },
      { type: "FOOTER", text: "Reply STOP to opt out" },
    ],
  },
  {
    id: "2",
    name: "hello_world",
    language: "en_US",
    status: "APPROVED",
    category: "UTILITY",
    components: [{ type: "BODY", text: "Hello World" }],
  },
  {
    id: "3",
    name: "promo_banner",
    language: "en_US",
    status: "APPROVED",
    category: "MARKETING",
    components: [
      { type: "HEADER", format: "IMAGE" },
      { type: "BODY", text: "New arrivals" },
    ],
  },
];

interface FakeMeta {
  phones: Map<string, { display: string }>;
  sends: { phoneNumberId: string; body: Record<string, unknown> }[];
  uploads: number;
  templateRequests: number;
  /** When set, the next send is answered with this Graph error. */
  failNextSend: { status: number; code: number } | null;
  /** When set, the next send gets no answer at all. */
  dropNextSend: boolean;
  wamid: number;
}
const meta: FakeMeta = {
  phones: new Map(),
  sends: [],
  uploads: 0,
  templateRequests: 0,
  failNextSend: null,
  dropNextSend: false,
  wamid: 0,
};

function respond(call: MetaGraphCall): Response | undefined {
  if (call.path === "debug_token") return metaDebugTokenResponse();
  const [id, edge] = call.path.split("/");
  if (edge === "phone_numbers") {
    return Response.json({
      data: [...meta.phones.entries()].map(([phoneId, phone]) => ({
        id: phoneId,
        display_phone_number: phone.display,
        verified_name: "Acme Support",
      })),
    });
  }
  if (edge === "subscribed_apps") return Response.json({ success: true });
  if (edge === "message_templates") {
    meta.templateRequests += 1;
    return Response.json({ data: TEMPLATES });
  }
  if (edge === "media") {
    meta.uploads += 1;
    return Response.json({ id: `UPLOAD${meta.uploads}` });
  }
  if (edge === "messages") {
    const body = call.body as Record<string, unknown>;
    // A read receipt is not a message.
    if (body.status === "read") {
      meta.sends.push({ phoneNumberId: id!, body });
      return Response.json({ success: true });
    }
    if (meta.dropNextSend) {
      meta.dropNextSend = false;
      throw new Error("socket closed before a response arrived");
    }
    if (meta.failNextSend) {
      const { status, code } = meta.failNextSend;
      meta.failNextSend = null;
      return Response.json({ error: { code, message: "Refused" } }, { status });
    }
    meta.sends.push({ phoneNumberId: id!, body });
    meta.wamid += 1;
    return Response.json({ messages: [{ id: `wamid.OUT${meta.wamid}` }] });
  }
  // The first step of a media download: the ID resolves to a CDN URL.
  if (!edge && id?.startsWith("MEDIA")) {
    if (id === "MEDIAGONE") {
      return Response.json({ error: { code: 100 } }, { status: 400 });
    }
    return Response.json({
      url: `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${id}`,
      mime_type: "image/png",
      file_size: PIXEL.byteLength,
    });
  }
  return undefined;
}

const mediaTokens: string[] = [];
const graph = installFakeMetaGraph(respond, (_url, token) => {
  mediaTokens.push(token);
  return new Response(PIXEL, { headers: { "content-type": "image/png" } });
});
afterAll(() => graph.restore());
beforeEach(() => {
  meta.phones.clear();
  meta.sends = [];
  meta.uploads = 0;
  meta.templateRequests = 0;
  meta.failNextSend = null;
  meta.dropNextSend = false;
  graph.calls.length = 0;
  mediaTokens.length = 0;
  clearWhatsAppTemplateCache();
});

let counter = 0;
function unique(): string {
  counter += 1;
  return `${Date.now()}${counter}`.slice(-9);
}
function newPhone(): { id: string; digits: string } {
  const suffix = unique();
  const id = `2065${suffix.padStart(11, "0")}`;
  const digits = `1556${suffix.slice(-7)}`;
  meta.phones.set(id, { display: `+${digits}` });
  return { id, digits };
}
/** A customer number nobody else in this database has used. */
function newCustomer(): string {
  return `1650${unique().slice(-7)}`;
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function connect(
  workspace: MetaTestWorkspace,
): Promise<{ accountId: string; phone: { id: string; digits: string } }> {
  const phone = newPhone();
  const response = await app.request("/api/channel-accounts/meta/whatsapp", {
    method: "POST",
    headers: workspace.headers,
    body: JSON.stringify({
      wabaId: WABA,
      phoneNumberId: phone.id,
      accessToken: TOKEN,
    }),
  });
  expect(response.status).toBe(201);
  const { data } = await json<{ data: { id: string } }>(response);
  return { accountId: data.id, phone };
}

function delivery(phoneNumberId: string, value: Record<string, unknown>) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: WABA,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: phoneNumberId },
              ...value,
            },
          },
        ],
      },
    ],
  };
}

function inbound(
  phoneNumberId: string,
  from: string,
  id: string,
  message: Record<string, unknown>,
  at = Date.now(),
) {
  return delivery(phoneNumberId, {
    contacts: [{ profile: { name: "Ada Lovelace" }, wa_id: from }],
    messages: [
      { from, id, timestamp: String(Math.floor(at / 1000)), ...message },
    ],
  });
}

function status(
  phoneNumberId: string,
  id: string,
  state: string,
  extra: Record<string, unknown> = {},
) {
  return delivery(phoneNumberId, {
    statuses: [
      {
        id,
        status: state,
        timestamp: String(Math.floor(Date.now() / 1000)),
        ...extra,
      },
    ],
  });
}

async function drainOutbound(): Promise<void> {
  while ((await dispatchNextChannelOutbound()) > 0) {
    // Drain this workspace's intents.
  }
}

async function conversationOf(workspace: MetaTestWorkspace): Promise<string> {
  return (
    await workspace.tenantDb
      .selectFrom("conversations")
      .select("id")
      .orderBy("created_at")
      .executeTakeFirstOrThrow()
  ).id;
}

async function send(
  workspace: MetaTestWorkspace,
  conversationId: string,
  key: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return app.request(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: { ...workspace.headers, "Idempotency-Key": key },
    body: JSON.stringify(body),
  });
}

function capabilities(
  workspace: MetaTestWorkspace,
  accountId: string,
  conversationId?: string,
) {
  return app.request(
    `/api/channel-accounts/${accountId}/capabilities${conversationId ? `?conversationId=${conversationId}` : ""}`,
    { headers: workspace.headers },
  );
}

describe("WhatsApp Business Platform, end to end through the routes", () => {
  integration(
    "an inbound message opens a conversation and a reply reaches the customer once",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        expect(
          (
            await postMetaWebhook(
              loaded,
              inbound(phone.id, customer, "wamid.IN1", {
                type: "text",
                text: { body: "Do you deliver?" },
              }),
            )
          ).status,
        ).toBe(200);
        const conversationId = await conversationOf(workspace);
        const conversation = await workspace.tenantDb
          .selectFrom("conversations")
          .select(["kind", "external_thread_id", "legacy_contact_id"])
          .where("id", "=", conversationId)
          .executeTakeFirstOrThrow();
        expect(conversation).toMatchObject({
          kind: "direct",
          external_thread_id: customer,
        });
        // A customer was created and the thread is unread.
        expect(conversation.legacy_contact_id).toBeTruthy();
        const state = await workspace.tenantDb
          .selectFrom("conversation_states")
          .select(["unread_count", "last_message_preview"])
          .executeTakeFirstOrThrow();
        expect(state).toMatchObject({
          unread_count: 1,
          last_message_preview: "Do you deliver?",
        });

        const reply = () =>
          send(workspace, conversationId, "reply-1", {
            content: "Yes, until 8pm.",
          });
        expect((await reply()).status).toBe(202);
        // A double click, or a client retry, is the same message.
        expect((await reply()).status).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(1);
        expect(meta.sends[0]).toMatchObject({
          phoneNumberId: phone.id,
          body: {
            messaging_product: "whatsapp",
            to: customer,
            type: "text",
            text: { body: "Yes, until 8pm." },
          },
        });
        const sent = await workspace.tenantDb
          .selectFrom("messages")
          .select(["id", "status", "external_message_id"])
          .where("from_me", "=", true)
          .executeTakeFirstOrThrow();
        expect(sent.status).toBe("sent");
        expect(sent.external_message_id).toStartWith("wamid.OUT");

        // Statuses move the message forward and never backward.
        for (const next of ["delivered", "read", "delivered"]) {
          await postMetaWebhook(
            loaded,
            status(phone.id, sent.external_message_id!, next),
          );
        }
        expect(
          (
            await workspace.tenantDb
              .selectFrom("messages")
              .select("status")
              .where("id", "=", sent.id)
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe("read");
        const events = await workspace.tenantDb
          .selectFrom("message_delivery_events")
          .select("status")
          .where("message_id", "=", sent.id)
          .execute();
        expect(events.map((event) => event.status).sort()).toEqual([
          "delivered",
          "read",
        ]);
      });
    },
  );

  integration(
    "every inbound message type is stored in a form the inbox can show",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        const receive = (id: string, message: Record<string, unknown>) =>
          postMetaWebhook(loaded, inbound(phone.id, customer, id, message));
        await receive("wamid.T1", { type: "text", text: { body: "first" } });
        await receive("wamid.T2", {
          type: "location",
          location: { latitude: 16.8, longitude: 96.15, name: "Shop" },
        });
        await receive("wamid.T3", {
          type: "contacts",
          contacts: [
            {
              name: { formatted_name: "Grace Hopper" },
              phones: [{ phone: "+1 650 555 0100" }],
            },
          ],
        });
        await receive("wamid.T4", {
          type: "interactive",
          interactive: {
            type: "button_reply",
            button_reply: { id: "y", title: "Yes please" },
          },
        });
        await receive("wamid.T5", {
          type: "text",
          text: { body: "about that" },
          context: { from: phone.digits, id: "wamid.T1" },
        });
        await receive("wamid.T6", {
          type: "unsupported",
          errors: [{ code: 131051, title: "Message type unknown" }],
        });
        await receive("wamid.T7", {
          type: "reaction",
          reaction: { message_id: "wamid.T1", emoji: "👍" },
        });

        const rows = await workspace.tenantDb
          .selectFrom("messages")
          .select([
            "external_message_id",
            "normalized_type",
            "content",
            "metadata",
            "quoted_message_id",
          ])
          .orderBy("created_at")
          .execute();
        const byId = new Map(rows.map((row) => [row.external_message_id, row]));
        expect(rows).toHaveLength(6);
        expect(byId.get("wamid.T2")).toMatchObject({
          normalized_type: "location",
          metadata: { latitude: 16.8, longitude: 96.15 },
        });
        expect(byId.get("wamid.T2")?.content).toContain("Shop");
        expect(byId.get("wamid.T3")).toMatchObject({
          normalized_type: "contact",
          metadata: {
            contactCards: [
              {
                displayName: "Grace Hopper",
                phoneNumbers: [{ value: "+1 650 555 0100" }],
              },
            ],
          },
        });
        expect(byId.get("wamid.T4")?.content).toBe("Yes please");
        expect(byId.get("wamid.T5")?.quoted_message_id).toBe("wamid.T1");
        expect(byId.get("wamid.T6")?.content).toContain(
          "Unsupported WhatsApp message",
        );
        const reactions = await workspace.tenantDb
          .selectFrom("message_reactions")
          .select(["emoji", "reactor_jid"])
          .execute();
        expect(reactions).toEqual([{ emoji: "👍", reactor_jid: customer }]);

        // The reaction is taken back.
        await receive("wamid.T8", {
          type: "reaction",
          reaction: { message_id: "wamid.T1" },
        });
        expect(
          await workspace.tenantDb
            .selectFrom("message_reactions")
            .select("emoji")
            .execute(),
        ).toEqual([]);

        // The thread API reports the same things to the screen.
        const thread = await json<{
          data: {
            messages: {
              messageType: string;
              metadata: Record<string, unknown>;
            }[];
          };
        }>(
          await app.request(
            `/api/conversations/${await conversationOf(workspace)}/messages?limit=50`,
            { headers: workspace.headers },
          ),
        );
        const location = thread.data.messages.find(
          (message) => message.messageType === "location",
        );
        expect(location?.metadata).toMatchObject({
          latitude: 16.8,
          longitude: 96.15,
        });
        expect(
          thread.data.messages.find(
            (message) => message.messageType === "contact",
          )?.metadata.contactCards,
        ).toHaveLength(1);
      });
    },
  );

  integration(
    "inbound media is fetched in two authenticated steps into this workspace",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.M1", {
            type: "image",
            image: { id: "MEDIA1", mime_type: "image/png", caption: "look" },
          }),
        );
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.M2", {
            type: "document",
            document: {
              id: "MEDIAGONE",
              mime_type: "application/pdf",
              filename: "Quote.pdf",
            },
          }),
        );
        for (let attempt = 0; attempt < 10; attempt += 1) {
          if ((await dispatchNextChannelAttachmentFetch()) === 0) break;
        }
        const attachments = await workspace.tenantDb
          .selectFrom("message_attachments")
          .select([
            "provider_attachment_id",
            "status",
            "storage_uri",
            "content_type",
            "byte_size",
            "error_code",
            "file_name",
          ])
          .orderBy("created_at")
          .execute();
        expect(attachments[0]).toMatchObject({
          provider_attachment_id: "MEDIA1",
          status: "available",
          content_type: "image/png",
        });
        expect(Number(attachments[0]!.byte_size)).toBe(PIXEL.byteLength);
        // Stored under this workspace, which is what scopes who can read it.
        expect(attachments[0]!.storage_uri).toContain(workspace.companyId);
        // An expired media ID is a permanent failure, not an endless retry.
        expect(attachments[1]).toMatchObject({
          provider_attachment_id: "MEDIAGONE",
          status: "failed",
          error_code: "attachment_too_large_or_invalid",
          file_name: "Quote.pdf",
        });
        // Both steps carried this account's token, and only to Meta.
        const lookup = graph.calls.find((call) => call.path === "MEDIA1");
        expect(lookup?.token).toBe(TOKEN);
        expect(lookup?.query.get("phone_number_id")).toBe(phone.id);
        expect(mediaTokens).toEqual([TOKEN]);
      });
    },
  );

  integration(
    "the 24-hour window is enforced on the server and a template still goes out",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId, phone } = await connect(workspace);
        const customer = newCustomer();
        // The customer last wrote 25 hours ago.
        await postMetaWebhook(
          loaded,
          inbound(
            phone.id,
            customer,
            "wamid.OLD",
            { type: "text", text: { body: "hello?" } },
            Date.now() - 25 * 60 * 60 * 1000,
          ),
        );
        const conversationId = await conversationOf(workspace);

        // The account as a whole can send; this conversation cannot.
        const account = await json<{
          data: { constraints: Record<string, unknown>; templates: boolean };
        }>(await capabilities(workspace, accountId));
        expect(account.data.constraints.messagingWindowOpen).toBe(true);
        const closed = await json<{
          data: {
            constraints: Record<string, unknown>;
            messageTypes: Record<string, unknown>[];
          };
        }>(await capabilities(workspace, accountId, conversationId));
        expect(closed.data.constraints.messagingWindowOpen).toBe(false);
        expect(
          closed.data.messageTypes.find((type) => type.type === "text"),
        ).toMatchObject({ templateRequired: true });
        // Another workspace's conversation ID tells nothing.
        expect(
          (await capabilities(workspace, accountId, crypto.randomUUID()))
            .status,
        ).toBe(404);

        const refused = await send(workspace, conversationId, "late-1", {
          content: "Sorry for the delay",
        });
        expect(refused.status).toBe(409);
        expect(await json<{ code: string }>(refused)).toMatchObject({
          code: "MESSAGING_WINDOW_CLOSED",
        });
        // Nothing was stored or queued, and Meta was not asked.
        expect(
          await workspace.tenantDb
            .selectFrom("outbound_message_intents")
            .select("id")
            .execute(),
        ).toEqual([]);
        expect(meta.sends).toEqual([]);

        // The approved templates are listed; the one with a media header is
        // marked as something this version cannot send.
        const listed = await json<{
          data: {
            name: string;
            sendable: boolean;
            body: { variables: string[] };
          }[];
        }>(
          await app.request(`/api/channel-accounts/${accountId}/templates`, {
            headers: workspace.headers,
          }),
        );
        expect(
          listed.data.map((template) => [template.name, template.sendable]),
        ).toEqual([
          ["order_update", true],
          ["hello_world", true],
          ["promo_banner", false],
        ]);
        expect(listed.data[0]!.body.variables).toEqual(["1", "2"]);
        // A second read within the cache window does not spend rate limit.
        await app.request(`/api/channel-accounts/${accountId}/templates`, {
          headers: workspace.headers,
        });
        expect(meta.templateRequests).toBe(1);

        const template = (key: string, value: Record<string, unknown>) =>
          send(workspace, conversationId, key, {
            messageType: "template",
            template: value,
          });
        // Missing values, an unknown template and an unsendable one are
        // refused with a reason before anything is queued.
        const missing = await template("tpl-missing", {
          name: "order_update",
          language: "en_US",
          body: { "1": "Ada" },
        });
        expect(missing.status).toBe(400);
        expect((await json<{ code: string }>(missing)).code).toBe(
          "BODY_PARAMETER_MISSING",
        );
        expect(
          (await template("tpl-unknown", { name: "nope", language: "en_US" }))
            .status,
        ).toBe(404);
        expect(
          (
            await json<{ code: string }>(
              await template("tpl-media", {
                name: "promo_banner",
                language: "en_US",
              }),
            )
          ).code,
        ).toBe("TEMPLATE_UNSUPPORTED_HEADER_MEDIA");
        // A template cannot be smuggled in as another type, or the reverse.
        expect(
          (
            await send(workspace, conversationId, "tpl-mixed", {
              messageType: "text",
              content: "x",
              template: { name: "hello_world", language: "en_US" },
            })
          ).status,
        ).toBe(400);

        const sent = await template("tpl-1", {
          name: "order_update",
          language: "en_US",
          body: { "1": "Ada", "2": "Friday" },
        });
        expect(sent.status).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(1);
        expect(meta.sends[0]!.body).toMatchObject({
          to: customer,
          type: "template",
          template: {
            name: "order_update",
            language: { code: "en_US" },
            components: [
              {
                type: "body",
                parameters: [
                  { type: "text", text: "Ada" },
                  { type: "text", text: "Friday" },
                ],
              },
            ],
          },
        });
        // What is stored is the text the customer reads, from Meta's copy of
        // the template, not anything the request supplied.
        const stored = await workspace.tenantDb
          .selectFrom("messages")
          .select(["content", "normalized_type", "status", "metadata"])
          .where("from_me", "=", true)
          .executeTakeFirstOrThrow();
        expect(stored).toMatchObject({
          content:
            "Hi Ada, your order ships on Friday.\n\nReply STOP to opt out",
          normalized_type: "template",
          status: "sent",
          metadata: { templateName: "order_update" },
        });

        // The customer answers: the window is open again.
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.NEW", {
            type: "text",
            text: { body: "thanks!" },
          }),
        );
        const reopened = await json<{
          data: { constraints: Record<string, unknown> };
        }>(await capabilities(workspace, accountId, conversationId));
        expect(reopened.data.constraints.messagingWindowOpen).toBe(true);
        expect(
          (
            await send(workspace, conversationId, "free-1", {
              content: "You're welcome",
            })
          ).status,
        ).toBe(202);
      });
    },
  );

  integration(
    "a message queued while the window was open is not sent after it closes",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.W1", {
            type: "text",
            text: { body: "hi" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        expect(
          (await send(workspace, conversationId, "queued-1", { content: "x" }))
            .status,
        ).toBe(202);
        // The window closes before the dispatcher gets to it.
        await workspace.tenantDb
          .updateTable("messages")
          .set({ timestamp: new Date(Date.now() - 25 * 60 * 60 * 1000) })
          .where("direction", "=", "inbound")
          .execute();
        await drainOutbound();
        expect(meta.sends).toEqual([]);
        const failed = await workspace.tenantDb
          .selectFrom("messages")
          .select(["status", "metadata"])
          .where("from_me", "=", true)
          .executeTakeFirstOrThrow();
        expect(failed).toMatchObject({
          status: "failed",
          metadata: { error: "whatsapp_window_closed" },
        });
      });
    },
  );

  integration(
    "media goes out by upload, and send failures are told apart",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.S1", {
            type: "text",
            text: { body: "send me the picture" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const uploaded = await uploadMedia(
          PIXEL,
          "image/png",
          workspace.companyId,
          "pixel.png",
        );
        expect(
          (
            await send(workspace, conversationId, "image-1", {
              messageType: "image",
              content: "here",
              mediaUrl: uploaded.reference,
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.uploads).toBe(1);
        expect(meta.sends.at(-1)!.body).toMatchObject({
          type: "image",
          image: { id: "UPLOAD1", caption: "here" },
        });

        const outcome = async (key: string) => {
          expect(
            (await send(workspace, conversationId, key, { content: key }))
              .status,
          ).toBe(202);
          await drainOutbound();
          return workspace.tenantDb
            .selectFrom("outbound_message_intents as intent")
            .innerJoin("messages as message", "message.id", "intent.message_id")
            .select([
              "intent.status as intent_status",
              "intent.last_error_code",
              "message.status as message_status",
              "message.metadata",
            ])
            .where("intent.idempotency_key", "=", key)
            .executeTakeFirstOrThrow();
        };

        // Meta said no: failed, with the reason kept for the sender.
        meta.failNextSend = { status: 400, code: 131026 };
        expect(await outcome("refused")).toMatchObject({
          intent_status: "failed",
          last_error_code: "whatsapp_recipient_unreachable",
          message_status: "failed",
          metadata: { error: "whatsapp_recipient_unreachable" },
        });
        // Meta said slow down: stays queued for a later attempt.
        meta.failNextSend = { status: 429, code: 130429 };
        expect(await outcome("limited")).toMatchObject({
          intent_status: "pending",
          last_error_code: "whatsapp_rate_limited",
          message_status: "pending",
        });
        // No answer at all: it may have been delivered, so it is neither
        // retried nor failed, and the sender is told it is unconfirmed.
        meta.dropNextSend = true;
        expect(await outcome("lost")).toMatchObject({
          intent_status: "uncertain",
          message_status: "pending",
          metadata: { error: "send_outcome_unknown" },
        });
      });
    },
  );

  integration(
    "a delivery failure reported after the send marks the message failed with its reason",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.F1", {
            type: "text",
            text: { body: "hi" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        await send(workspace, conversationId, "will-bounce", { content: "x" });
        await drainOutbound();
        const sent = await workspace.tenantDb
          .selectFrom("messages")
          .select(["id", "status", "external_message_id"])
          .where("from_me", "=", true)
          .executeTakeFirstOrThrow();
        expect(sent.status).toBe("sent");
        await postMetaWebhook(
          loaded,
          status(phone.id, sent.external_message_id!, "failed", {
            errors: [
              {
                code: 131026,
                title: "Message undeliverable",
                error_data: { details: "Recipient is not on WhatsApp" },
              },
            ],
          }),
        );
        const failed = await workspace.tenantDb
          .selectFrom("messages")
          .select(["status", "metadata"])
          .where("id", "=", sent.id)
          .executeTakeFirstOrThrow();
        expect(failed).toMatchObject({
          status: "failed",
          metadata: { error: "whatsapp_recipient_unreachable" },
        });
        const event = await workspace.tenantDb
          .selectFrom("message_delivery_events")
          .select(["status", "error_code", "error_detail"])
          .where("message_id", "=", sent.id)
          .executeTakeFirstOrThrow();
        expect(event).toMatchObject({
          status: "failed",
          error_code: "whatsapp_recipient_unreachable",
          error_detail: "Message undeliverable - Recipient is not on WhatsApp",
        });
        // A late "delivered" for the same message does not undo the failure.
        await postMetaWebhook(
          loaded,
          status(phone.id, sent.external_message_id!, "delivered"),
        );
        expect(
          (
            await workspace.tenantDb
              .selectFrom("messages")
              .select("status")
              .where("id", "=", sent.id)
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe("failed");
      });
    },
  );

  integration(
    "a status that arrives before its message is recorded is applied afterwards",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.R1", {
            type: "text",
            text: { body: "hi" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        // Meta can deliver "sent" before our own send transaction commits.
        // The webhook still answers 200: the event is queued, not lost.
        const early = await postMetaWebhook(
          loaded,
          status(phone.id, `wamid.OUT${meta.wamid + 1}`, "delivered"),
        );
        expect(early.status).toBe(200);
        await send(workspace, conversationId, "racy", { content: "x" });
        await drainOutbound();
        await workspace.tenantDb
          .updateTable("channel_event_inbox")
          .set({ next_attempt_at: new Date(Date.now() - 1000) })
          .where("status", "=", "pending")
          .execute();
        for (let attempt = 0; attempt < 5; attempt += 1) {
          if ((await dispatchNextChannelEventRetry()) === 0) break;
        }
        expect(
          (
            await workspace.tenantDb
              .selectFrom("messages")
              .select("status")
              .where("from_me", "=", true)
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe("delivered");
      });
    },
  );

  integration(
    "opening a conversation sends one read receipt; reactions go out too",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.Q1", {
            type: "text",
            text: { body: "one" },
          }),
        );
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.Q2", {
            type: "text",
            text: { body: "two" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const read = () =>
          app.request(`/api/conversations/${conversationId}/read`, {
            method: "POST",
            headers: workspace.headers,
          });
        expect((await read()).status).toBe(200);
        expect((await read()).status).toBe(200);
        await drainOutbound();
        // The newest message, once: WhatsApp marks everything before it.
        expect(meta.sends.map((entry) => entry.body)).toEqual([
          {
            messaging_product: "whatsapp",
            status: "read",
            message_id: "wamid.Q2",
          },
        ]);

        const target = await workspace.tenantDb
          .selectFrom("messages")
          .select("id")
          .where("external_message_id", "=", "wamid.Q1")
          .executeTakeFirstOrThrow();
        const reacted = await app.request(
          `/api/messages/${target.id}/reaction`,
          {
            method: "POST",
            headers: workspace.headers,
            body: JSON.stringify({ emoji: "👍" }),
          },
        );
        expect(reacted.status).toBe(200);
        await drainOutbound();
        expect(meta.sends.at(-1)!.body).toMatchObject({
          to: customer,
          type: "reaction",
          reaction: { message_id: "wamid.Q1", emoji: "👍" },
        });
      });
    },
  );

  integration(
    "a conversation can be started with a new number, but only with a template",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId } = await connect(workspace);
        const number = newCustomer();
        const add = (value: string) =>
          app.request(`/api/channel-accounts/${accountId}/contacts`, {
            method: "POST",
            headers: workspace.headers,
            body: JSON.stringify({ kind: "phone", value }),
          });
        expect((await add("12")).status).toBe(400);
        const added = await add(`+${number.slice(0, 1)} ${number.slice(1)}`);
        expect(added.status).toBe(201);
        const { data } = await json<{ data: { conversationId: string } }>(
          added,
        );
        // Adding the same person again opens the same conversation.
        expect(
          (await json<{ data: { conversationId: string } }>(await add(number)))
            .data.conversationId,
        ).toBe(data.conversationId);

        // They have never written, so the window was never open.
        expect(
          (
            await send(workspace, data.conversationId, "cold-text", {
              content: "Hello!",
            })
          ).status,
        ).toBe(409);
        expect(
          (
            await send(workspace, data.conversationId, "cold-template", {
              messageType: "template",
              template: { name: "hello_world", language: "en_US" },
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(1);
        expect(meta.sends[0]!.body).toMatchObject({
          to: number,
          type: "template",
          template: { name: "hello_world", language: { code: "en_US" } },
        });
      });
    },
  );
});

describe("WhatsApp Business Platform beside a linked device", () => {
  integration(
    "the same number cannot be connected both ways, in either order",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        // Linked first: the Cloud API connect is refused.
        const phone = newPhone();
        await workspace.tenantDb
          .insertInto("whatsapp_connections")
          .values({
            id: crypto.randomUUID(),
            status: "connected",
            phone_number: phone.digits,
          })
          .execute();
        const refused = await app.request(
          "/api/channel-accounts/meta/whatsapp",
          {
            method: "POST",
            headers: workspace.headers,
            body: JSON.stringify({
              wabaId: WABA,
              phoneNumberId: phone.id,
              accessToken: TOKEN,
            }),
          },
        );
        expect(refused.status).toBe(409);
        expect((await json<{ code: string }>(refused)).code).toBe(
          "WHATSAPP_NUMBER_ALREADY_LINKED",
        );
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("id")
            .where("provider", "=", "meta_cloud")
            .execute(),
        ).toEqual([]);

        // Cloud API first: pairing a phone with that number is refused.
        const { phone: cloud } = await connect(workspace);
        const connectionId = crypto.randomUUID();
        await workspace.tenantDb
          .insertInto("whatsapp_connections")
          .values({ id: connectionId, status: "pending" })
          .execute();
        const sessionId = await createConnectionSession(
          workspace.tenantDb,
          connectionId,
          workspace.userId,
        );
        await expect(
          claimConnectedSession(workspace.tenantDb, sessionId, cloud.digits),
        ).rejects.toThrow("already linked");
        // A different number pairs as before.
        await expect(
          claimConnectedSession(workspace.tenantDb, sessionId, newCustomer()),
        ).resolves.toMatchObject({ connectionId });
      });
    },
  );

  integration(
    "a customer known on a linked phone is suggested as the same person, not merged",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        // The customer as a linked device knows them: a contact with a JID,
        // and an endpoint carrying the same phone number.
        const connectionId = crypto.randomUUID();
        const linkedAccountId = crypto.randomUUID();
        const linkedContactId = crypto.randomUUID();
        await workspace.tenantDb
          .insertInto("whatsapp_connections")
          .values({
            id: connectionId,
            status: "connected",
            phone_number: newCustomer(),
          })
          .execute();
        await workspace.tenantDb
          .insertInto("channel_accounts")
          .values({
            id: linkedAccountId,
            channel: "whatsapp",
            provider: "whatsapp_linked_device",
            display_name: "Shop phone",
            external_account_id: connectionId,
            external_scope_id: "linked-device",
            status: "connected",
            legacy_whatsapp_connection_id: connectionId,
          })
          .execute();
        await workspace.tenantDb
          .insertInto("contacts")
          .values({
            id: linkedContactId,
            whatsapp_connection_id: connectionId,
            jid: `${customer}@s.whatsapp.net`,
            phone_number: customer,
            push_name: "Ada",
            is_group: false,
            record_kind: "customer",
          })
          .execute();
        await workspace.tenantDb
          .insertInto("contact_endpoints")
          .values({
            contact_id: linkedContactId,
            channel: "whatsapp",
            provider: "whatsapp_linked_device",
            channel_account_id: linkedAccountId,
            endpoint_kind: "person",
            external_id: `${customer}@s.whatsapp.net`,
            identity_scope: `linked-device-account:${connectionId}`,
            normalized_address: customer,
            address_display: customer,
            verification_state: "provider_verified",
          })
          .execute();

        // The same person writes to the Business Platform number.
        await postMetaWebhook(
          loaded,
          inbound(phone.id, customer, "wamid.C1", {
            type: "text",
            text: { body: "it's me again" },
          }),
        );
        const cloudEndpoint = await workspace.tenantDb
          .selectFrom("contact_endpoints")
          .select(["contact_id", "normalized_address", "identity_scope"])
          .where("provider", "=", "meta_cloud")
          .executeTakeFirstOrThrow();
        // A separate customer: identities are scoped per account and never
        // merged on a phone number alone.
        expect(cloudEndpoint.contact_id).toBeTruthy();
        expect(cloudEndpoint.contact_id).not.toBe(linkedContactId);
        expect(cloudEndpoint).toMatchObject({
          normalized_address: customer,
          identity_scope: "whatsapp-cloud-user",
        });
        // But the matching number is offered to an operator as evidence.
        const suggestions = await suggestContactMerges(
          workspace.tenantDb,
          cloudEndpoint.contact_id!,
        );
        expect(suggestions).toEqual([
          expect.objectContaining({
            contactId: linkedContactId,
            matchedAddress: customer,
            verified: true,
          }),
        ]);
      });
    },
  );
});
