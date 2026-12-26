import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { sql } from "kysely";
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
const { dispatchInstagramFollowUp } = await import(
  "../channel-spine/providers/meta/instagram.js"
);
const { dispatchMessengerFollowUp } = await import(
  "../channel-spine/providers/meta/messenger.js"
);
const { createMetaFollowUpLane } = await import(
  "../channel-spine/providers/meta/follow-up-lane.js"
);
const { MetaIngestRequest } = await import(
  "../services/meta-ingest.service.js"
);
const { metaChannelModuleFor } = await import(
  "../channel-spine/providers/meta/modules.js"
);
const { uploadMedia } = await import("../lib/storage.js");

/**
 * Behaviour the three Meta channels share, exercised across them: one
 * Facebook Page serving Messenger and Instagram, a database that drops its
 * connection in the middle of a delivery, a token replaced while a send is
 * in flight, sends that are delivered in parts, and the follow-up lane.
 * Through the routes, the real Graph client, the webhook and the queues,
 * against a stand-in for Meta at the network edge.
 */
const TOKEN = "EAAcrosschanneltokencrosschannel0001";
const WABA = "402290129340398";
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

interface FakeMeta {
  /** Page ID to the Instagram account linked to it. */
  pages: Map<string, string>;
  /** The Page the pasted token speaks for. */
  tokenPage: string;
  phones: Map<string, string>;
  /** Pages the app is installed on. */
  installed: Set<string>;
  /** Answers the next send instead of the default. */
  nextSend: (() => Promise<Response> | Response)[];
  sends: Record<string, unknown>[];
  counter: number;
}
const meta: FakeMeta = {
  pages: new Map(),
  tokenPage: "",
  phones: new Map(),
  installed: new Set(),
  nextSend: [],
  sends: [],
  counter: 0,
};

function unique(prefix: string): string {
  meta.counter += 1;
  return `${prefix}${`${Date.now()}${meta.counter}`.slice(-10)}`;
}

async function respond(call: MetaGraphCall): Promise<Response | undefined> {
  if (call.path === "debug_token") {
    return metaDebugTokenResponse({
      type: "PAGE",
      scopes: [
        "pages_messaging",
        "pages_manage_metadata",
        "instagram_basic",
        "instagram_manage_messages",
        "whatsapp_business_messaging",
        "whatsapp_business_management",
      ],
    });
  }
  if (call.path === "me") {
    return Response.json({ id: meta.tokenPage, name: "Acme" });
  }
  const [id, edge] = call.path.split("/") as [string, string?];
  if (edge === "phone_numbers") {
    return Response.json({
      data: [...meta.phones].map(([phoneId, display]) => ({
        id: phoneId,
        display_phone_number: display,
        verified_name: "Acme",
      })),
    });
  }
  if (edge === "subscribed_apps") {
    if (call.method === "DELETE") meta.installed.delete(id);
    else if (call.method === "POST") meta.installed.add(id);
    else {
      return Response.json({
        data: meta.installed.has(id)
          ? [{ id: "1234567890123456", subscribed_fields: ["messages"] }]
          : [],
      });
    }
    return Response.json({ success: true });
  }
  if (edge === "messages") {
    const body =
      call.body instanceof FormData
        ? { form: true }
        : (call.body as Record<string, unknown>);
    const scripted = meta.nextSend.shift();
    if (scripted) {
      const response = await scripted();
      if (response.ok) meta.sends.push(body);
      return response;
    }
    meta.sends.push(body);
    return Response.json({
      message_id: unique("m_"),
      messages: [{ id: unique("wamid.") }],
    });
  }
  if (edge === "media") return Response.json({ id: "UPLOADED" });
  if (!edge && meta.pages.has(id)) {
    return Response.json({
      id,
      instagram_business_account: {
        id: meta.pages.get(id),
        username: "acme",
        name: "Acme",
      },
    });
  }
  return undefined;
}

const graph = installFakeMetaGraph(respond);
afterAll(() => graph.restore());
beforeEach(() => {
  meta.nextSend = [];
  meta.sends = [];
  graph.calls.length = 0;
});

function newPage(): { pageId: string; instagramId: string } {
  const pageId = unique("1045");
  const instagramId = unique("178414");
  meta.pages.set(pageId, instagramId);
  meta.tokenPage = pageId;
  return { pageId, instagramId };
}

function request(
  workspace: MetaTestWorkspace,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method,
      headers: { ...workspace.headers, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function connect(
  workspace: MetaTestWorkspace,
  channel: string,
  body: Record<string, unknown>,
  accessToken = TOKEN,
): Promise<string> {
  if (typeof body.pageId === "string") meta.tokenPage = body.pageId;
  const response = await request(
    workspace,
    "POST",
    `/api/channel-accounts/meta/${channel}`,
    { accessToken, ...body },
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

const send = (
  workspace: MetaTestWorkspace,
  conversationId: string,
  body: Record<string, unknown>,
) =>
  request(
    workspace,
    "POST",
    `/api/conversations/${conversationId}/messages`,
    body,
    { "Idempotency-Key": crypto.randomUUID() },
  );

async function drainOutbound(): Promise<void> {
  while ((await dispatchNextChannelOutbound()) > 0) {
    // Drain every due intent.
  }
}
async function drainInstagram(): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    if (!(await dispatchInstagramFollowUp()).worked) return;
  }
}
async function drainMessenger(): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    if (!(await dispatchMessengerFollowUp()).worked) return;
  }
}

const instagramWebhook = (instagramId: string, item: Record<string, unknown>) =>
  postMetaWebhook(loaded, {
    object: "instagram",
    entry: [{ id: instagramId, time: Date.now(), messaging: [item] }],
  });
const messengerWebhook = (pageId: string, item: Record<string, unknown>) =>
  postMetaWebhook(loaded, {
    object: "page",
    entry: [{ id: pageId, time: Date.now(), messaging: [item] }],
  });

/** Connect Instagram, let a customer write, and return the conversation. */
async function instagramConversation(workspace: MetaTestWorkspace) {
  const { pageId, instagramId } = newPage();
  await connect(workspace, "instagram", { pageId });
  const customer = unique("6543");
  await instagramWebhook(instagramId, {
    sender: { id: customer },
    recipient: { id: instagramId },
    timestamp: Date.now(),
    message: { mid: unique("m_in"), text: "hi" },
  });
  await drainInstagram();
  const conversation = await workspace.tenantDb
    .selectFrom("conversations")
    .select(["id", "legacy_contact_id"])
    .executeTakeFirstOrThrow();
  return { ...conversation, pageId, instagramId, customer };
}

const outbound = (workspace: MetaTestWorkspace) =>
  workspace.tenantDb
    .selectFrom("messages")
    .select([
      "id",
      "status",
      "normalized_type",
      "external_message_id",
      "metadata",
    ])
    .where("direction", "=", "outbound")
    .orderBy("timestamp")
    .orderBy("created_at")
    .execute();

const accounts = (workspace: MetaTestWorkspace) =>
  workspace.tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "channel", "status", "provider_status"])
    .orderBy("channel")
    .execute();

describe("Messenger and Instagram on one Facebook Page", () => {
  integration(
    "pausing Messenger leaves the Page installed for Instagram",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = newPage();
        const instagram = await connect(workspace, "instagram", { pageId });
        const messenger = await connect(workspace, "messenger", { pageId });
        expect(meta.installed.has(pageId)).toBe(true);
        expect(
          (
            await request(
              workspace,
              "POST",
              `/api/channel-accounts/${messenger}/disconnect`,
            )
          ).status,
        ).toBe(200);
        // Instagram's events arrive through the same installation.
        expect(meta.installed.has(pageId)).toBe(true);
        expect(await accounts(workspace)).toMatchObject([
          { channel: "instagram", status: "connected" },
          { channel: "messenger", status: "disabled" },
        ]);
        // Once Instagram goes too, nothing needs it.
        expect(
          (
            await request(
              workspace,
              "DELETE",
              `/api/channel-accounts/${instagram}`,
            )
          ).status,
        ).toBe(200);
        expect(meta.installed.has(pageId)).toBe(false);
      });
    },
    120_000,
  );

  integration(
    "removing Instagram leaves the Page installed for Messenger",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = newPage();
        const messenger = await connect(workspace, "messenger", { pageId });
        const instagram = await connect(workspace, "instagram", { pageId });
        expect(
          (
            await request(
              workspace,
              "DELETE",
              `/api/channel-accounts/${instagram}`,
            )
          ).status,
        ).toBe(200);
        expect(meta.installed.has(pageId)).toBe(true);
        expect(
          (
            await request(
              workspace,
              "DELETE",
              `/api/channel-accounts/${messenger}`,
            )
          ).status,
        ).toBe(200);
        expect(meta.installed.has(pageId)).toBe(false);
      });
    },
    120_000,
  );

  integration(
    "the two channels record the same subscription key, in any workspace",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          const { pageId } = newPage();
          // Messenger in one workspace, Instagram in another.
          const messenger = await connect(first, "messenger", { pageId });
          await connect(second, "instagram", { pageId });
          const { db } = await import("@wateaminbox/database");
          const keys = await db
            .selectFrom("channel_external_bindings")
            .select(["channel", "subscription_key"])
            .where("company_id", "in", [first.companyId, second.companyId])
            .orderBy("channel")
            .execute();
          expect(keys).toEqual([
            { channel: "instagram", subscription_key: `page:${pageId}` },
            { channel: "messenger", subscription_key: `page:${pageId}` },
          ]);
          await request(first, "DELETE", `/api/channel-accounts/${messenger}`);
          expect(meta.installed.has(pageId)).toBe(true);
        });
      });
    },
    180_000,
  );
});

describe("a database connection lost in the middle of a delivery", () => {
  // What the driver raises when the server goes away mid-query: an Error
  // with a message and no `code` at all.
  const lost = () => new Error("Connection terminated unexpectedly");

  integration(
    "asks Meta to send the delivery again instead of dropping it",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phoneId = unique("4065");
        meta.phones.set(phoneId, `+1558${phoneId.slice(-7)}`);
        await connect(workspace, "whatsapp", {
          wabaId: WABA,
          phoneNumberId: phoneId,
        });
        const whatsapp = metaChannelModuleFor("whatsapp")!;
        const delivery = {
          externalAccountId: phoneId,
          payload: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: phoneId },
            messages: [
              {
                id: "wamid.LOST",
                from: "16505550123",
                timestamp: String(Math.floor(Date.now() / 1000)),
                type: "text",
                text: { body: "hello" },
              },
            ],
          },
        };
        const deliver = (module: typeof whatsapp, share: typeof delivery) =>
          new MetaIngestRequest(new Date().toISOString()).deliver(
            module,
            share,
          );
        // The identity lookup that runs on every WhatsApp delivery.
        expect(
          await deliver(
            {
              ...whatsapp,
              prepareNormalization: async () => {
                throw lost();
              },
            },
            delivery,
          ),
        ).toBe("retry");
        // Data the database will never take is the one thing dropped.
        expect(
          await deliver(
            {
              ...whatsapp,
              prepareNormalization: async () => {
                throw Object.assign(new Error("invalid input"), {
                  code: "22P02",
                });
              },
            },
            delivery,
          ),
        ).toBe("dropped");
        expect(
          await workspace.tenantDb
            .selectFrom("messages")
            .select("id")
            .execute(),
        ).toHaveLength(0);
        // The redelivery is stored.
        expect(await deliver(whatsapp, delivery)).toBe("stored");

        const { pageId, instagramId } = newPage();
        await connect(workspace, "instagram", { pageId });
        const instagram = metaChannelModuleFor("instagram")!;
        const echo = {
          externalAccountId: instagramId,
          payload: {
            messaging: [
              {
                sender: { id: instagramId },
                recipient: { id: "65430000001" },
                timestamp: Date.now(),
                message: { mid: "m_app", is_echo: true, text: "from the app" },
              },
            ],
            standby: [],
          },
        };
        const withReserve = (reserve: () => Promise<void>) =>
          new MetaIngestRequest(new Date().toISOString()).deliver(
            { ...instagram, reserveDeliveryFollowUp: reserve },
            echo,
          );
        // Writing the follow-up work (a message sent from the app).
        expect(
          await withReserve(async () => {
            throw lost();
          }),
        ).toBe("retry");
        // A fault in this code would fail the same way on every redelivery.
        expect(
          await withReserve(async () => {
            throw new TypeError("undefined is not a function");
          }),
        ).not.toBe("retry");
      });
    },
    120_000,
  );
});

describe("an access token replaced while a request is in flight", () => {
  integration(
    "the old token's refusal does not disable the account's new token",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phoneId = unique("4065");
        meta.phones.set(phoneId, `+1558${phoneId.slice(-7)}`);
        const body = { wabaId: WABA, phoneNumberId: phoneId };
        const accountId = await connect(workspace, "whatsapp", body);
        await postMetaWebhook(loaded, {
          object: "whatsapp_business_account",
          entry: [
            {
              id: WABA,
              changes: [
                {
                  field: "messages",
                  value: {
                    messaging_product: "whatsapp",
                    metadata: { phone_number_id: phoneId },
                    messages: [
                      {
                        id: "wamid.IN",
                        from: "16505550123",
                        timestamp: String(Math.floor(Date.now() / 1000)),
                        type: "text",
                        text: { body: "hi" },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        });
        const conversation = await workspace.tenantDb
          .selectFrom("conversations")
          .select("id")
          .executeTakeFirstOrThrow();
        await send(workspace, conversation.id, { content: "on its way" });
        meta.nextSend.push(async () => {
          // The operator replaces the token while the request is out.
          await request(
            workspace,
            "POST",
            `/api/channel-accounts/${accountId}/disconnect`,
          );
          await connect(
            workspace,
            "whatsapp",
            body,
            "EAAcrosschanneltokencrosschannel0002",
          );
          return Response.json(
            {
              error: { code: 190, message: "expired", type: "OAuthException" },
            },
            { status: 401 },
          );
        });
        await drainOutbound();
        expect(await accounts(workspace)).toMatchObject([
          { status: "connected", provider_status: null },
        ]);
        // The token the account holds now is still watched.
        await send(workspace, conversation.id, { content: "second" });
        meta.nextSend.push(() =>
          Response.json(
            {
              error: { code: 190, message: "expired", type: "OAuthException" },
            },
            { status: 401 },
          ),
        );
        await drainOutbound();
        expect(await accounts(workspace)).toMatchObject([
          { status: "error", provider_status: "token_invalid" },
        ]);
      });
    },
    120_000,
  );
});

describe("a message that waited a day before its first attempt", () => {
  integration(
    "is not failed by its age on that attempt",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const conversation = await instagramConversation(workspace);
        await send(workspace, conversation.id, { content: "queued" });
        // The account was offline for a day: never attempted.
        await workspace.tenantDb
          .updateTable("outbound_message_intents")
          .set({ created_at: new Date(Date.now() - 25 * 60 * 60_000) })
          .where("operation", "=", "send")
          .execute();
        meta.nextSend.push(() =>
          Response.json(
            { error: { code: 4, message: "limit" } },
            { status: 400 },
          ),
        );
        await dispatchNextChannelOutbound();
        expect(
          await workspace.tenantDb
            .selectFrom("outbound_message_intents")
            .select(["status", "attempts", "last_error_code"])
            .where("operation", "=", "send")
            .execute(),
        ).toEqual([
          {
            status: "pending",
            attempts: 1,
            last_error_code: "instagram_rate_limited",
          },
        ]);
        expect((await outbound(workspace))[0]?.status).toBe("pending");
      });
    },
    120_000,
  );
});

describe("a send delivered in parts", () => {
  const refusedFile = () =>
    Response.json(
      { error: { code: 100, error_subcode: 2018047, message: "bad media" } },
      { status: 400 },
    );
  const texts = (text: string) =>
    meta.sends.filter(
      (body) => (body.message as { text?: string } | undefined)?.text === text,
    ).length;

  integration(
    "Instagram: Retry after a refused file does not send the caption again",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const conversation = await instagramConversation(workspace);
        const file = await uploadMedia(
          PNG,
          "image/png",
          workspace.companyId,
          "a.png",
        );
        await send(workspace, conversation.id, {
          messageType: "image",
          content: "the caption",
          mediaUrl: file.reference,
        });
        meta.nextSend.push(
          () => Response.json({ message_id: "m_cap" }),
          refusedFile,
        );
        await drainOutbound();
        const [failed] = await outbound(workspace);
        // The sender is told the caption arrived, not only that the file
        // was refused.
        expect(failed).toMatchObject({
          status: "failed",
          metadata: { error: "instagram_partially_sent" },
        });
        expect(
          (
            await workspace.tenantDb
              .selectFrom("outbound_message_intents")
              .select("normalized_payload")
              .where("message_id", "=", failed!.id)
              .executeTakeFirstOrThrow()
          ).normalized_payload,
        ).toMatchObject({ deliveredPartMessageIds: ["m_cap"] });

        expect(
          (
            await request(
              workspace,
              "POST",
              `/api/messages/${failed!.id}/retry`,
              {},
            )
          ).status,
        ).toBe(200);
        await drainOutbound();
        expect(texts("the caption")).toBe(1);
        const [sent] = await outbound(workspace);
        expect(sent).toMatchObject({ id: failed!.id, status: "sent" });
        expect(await outbound(workspace)).toHaveLength(1);
      });
    },
    120_000,
  );

  integration(
    "Messenger: Retry after a refused file sends the file alone, and a receipt naming the caption completes",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = newPage();
        await connect(workspace, "messenger", { pageId });
        const customer = unique("6543");
        await messengerWebhook(pageId, {
          sender: { id: customer },
          recipient: { id: pageId },
          timestamp: Date.now(),
          message: { mid: unique("m_in"), text: "hi" },
        });
        const conversation = await workspace.tenantDb
          .selectFrom("conversations")
          .select("id")
          .executeTakeFirstOrThrow();
        const file = await uploadMedia(
          PNG,
          "image/png",
          workspace.companyId,
          "a.png",
        );
        await send(workspace, conversation.id, {
          messageType: "image",
          content: "cap",
          mediaUrl: file.reference,
        });
        meta.nextSend.push(
          () => Response.json({ message_id: "m_cap" }),
          refusedFile,
        );
        await drainOutbound();
        const [failed] = await outbound(workspace);
        expect(failed).toMatchObject({
          status: "failed",
          metadata: {
            error: "messenger_attachment_failed_after_caption",
            messengerPartMessageIds: ["m_cap"],
          },
        });
        await request(
          workspace,
          "POST",
          `/api/messages/${failed!.id}/retry`,
          {},
        );
        meta.nextSend.push(() => Response.json({ message_id: "m_file" }));
        await drainOutbound();
        expect(texts("cap")).toBe(1);
        expect((await outbound(workspace))[0]).toMatchObject({
          status: "sent",
          external_message_id: "m_file",
        });

        // Messenger's delivery receipt names both: the caption, which is
        // not a stored message of its own, and the file.
        await messengerWebhook(pageId, {
          sender: { id: customer },
          recipient: { id: pageId },
          timestamp: Date.now(),
          delivery: { mids: ["m_cap", "m_file"], watermark: Date.now() },
        });
        await drainMessenger();
        expect((await outbound(workspace))[0]?.status).toBe("delivered");
        // Applied, not left waiting ten minutes for a message called m_cap.
        expect(
          await workspace.tenantDb
            .selectFrom("channel_event_inbox")
            .select(["kind", "status"])
            .where("external_event_scope", "=", "messenger:follow-up:v1")
            .where("kind", "=", "messenger.receipt")
            .execute(),
        ).toEqual([{ kind: "messenger.receipt", status: "applied" }]);
      });
    },
    120_000,
  );
});

describe("a photo sent from the Instagram app", () => {
  integration(
    "is stored as its own message and never confirms another, unanswered photo",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const conversation = await instagramConversation(workspace);
        const file = await uploadMedia(
          PNG,
          "image/png",
          workspace.companyId,
          "invoice.png",
        );
        await send(workspace, conversation.id, {
          messageType: "image",
          mediaUrl: file.reference,
        });
        meta.nextSend.push(() => {
          throw new Error("socket closed");
        });
        await drainOutbound();
        expect(await outbound(workspace)).toMatchObject([
          {
            status: "pending",
            external_message_id: null,
            metadata: { error: "send_outcome_unknown" },
          },
        ]);
        // A teammate sends a different photo from the Instagram app.
        await instagramWebhook(conversation.instagramId, {
          sender: { id: conversation.instagramId },
          recipient: { id: conversation.customer },
          timestamp: Date.now(),
          message: {
            mid: "m_OTHER_PHOTO",
            is_echo: true,
            attachments: [
              {
                type: "image",
                payload: {
                  url: "https://scontent.cdninstagram.com/v/other.png",
                },
              },
            ],
          },
        });
        await drainInstagram();
        const after = await outbound(workspace);
        // The invoice is still unconfirmed, for a person to check...
        expect(
          after.find((message) => message.external_message_id === null),
        ).toMatchObject({
          status: "pending",
          metadata: { error: "send_outcome_unknown" },
        });
        // ...and the photo that was really sent is in the conversation.
        expect(
          after.filter(
            (message) => message.external_message_id === "m_OTHER_PHOTO",
          ),
        ).toHaveLength(1);
        expect(after).toHaveLength(2);
      });
    },
    120_000,
  );
});

describe("a message type the channel cannot send", () => {
  integration(
    "is refused by the contact route as it is by the conversation route",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const conversation = await instagramConversation(workspace);
        const file = await uploadMedia(
          Buffer.from("%PDF-1.4"),
          "application/pdf",
          workspace.companyId,
          "a.pdf",
        );
        const body = { messageType: "document", mediaUrl: file.reference };
        expect((await send(workspace, conversation.id, body)).status).toBe(400);
        const legacy = await request(workspace, "POST", "/api/messages", {
          ...body,
          contactId: conversation.legacy_contact_id,
        });
        // This used to answer 200 "pending" and fail afterwards.
        expect(legacy.status).toBe(400);
        expect(await legacy.json()).toMatchObject({
          code: "MESSAGE_TYPE_UNSUPPORTED",
        });
        expect(await outbound(workspace)).toHaveLength(0);
        // What the channel does send still goes through that route.
        const text = await request(workspace, "POST", "/api/messages", {
          contactId: conversation.legacy_contact_id,
          content: "hello",
          messageType: "text",
        });
        expect(text.status).toBe(200);
      });
    },
    120_000,
  );
});

describe("the follow-up lane", () => {
  integration(
    "a job is due for a poller pass that starts in the millisecond it was written",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = newPage();
        const accountId = await connect(workspace, "instagram", { pageId });
        const scope = `test:follow-up:${unique("s")}`;
        let applied = 0;
        const lane = createMetaFollowUpLane({
          scope,
          channel: "instagram",
          apply: async () => {
            applied += 1;
            return "done";
          },
        });
        try {
          await lane.reserve(workspace.tenantDb, accountId, [
            { key: "now", kind: "now", payload: {} },
          ]);
          const row = await workspace.tenantDb
            .selectFrom("channel_event_inbox")
            .select(
              sql<string>`to_char(next_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as(
                "due_ms",
              ),
            )
            .where("external_event_scope", "=", scope)
            .executeTakeFirstOrThrow();
          // The pass reads its clock in milliseconds. A row stamped by the
          // database carries microseconds, so within the same millisecond it
          // read as "due in 0.4 ms" and the pass ended without it. On a
          // fast machine that is every few passes.
          setSystemTime(new Date(row.due_ms));
          await lane.dispatch();
          expect(applied).toBe(1);
        } finally {
          setSystemTime();
          await lane.stop();
        }
      });
    },
    120_000,
  );

  integration(
    "retries a constraint violation until the job's time is up, and never retries bad data",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = newPage();
        const accountId = await connect(workspace, "instagram", { pageId });
        const scope = `test:follow-up:${unique("s")}`;
        let failure: { code: string } = { code: "23505" };
        const lane = createMetaFollowUpLane({
          scope,
          channel: "instagram",
          apply: async () => {
            throw Object.assign(new Error("refused"), failure);
          },
        });
        const rows = () =>
          workspace.tenantDb
            .selectFrom("channel_event_inbox")
            .select(["kind", "status", "last_error_code"])
            .where("external_event_scope", "=", scope)
            .orderBy("received_at")
            .execute();
        const makeDue = (set: Record<string, Date> = {}) =>
          workspace.tenantDb
            .updateTable("channel_event_inbox")
            .set({ next_attempt_at: new Date(Date.now() - 1_000), ...set })
            .where("external_event_scope", "=", scope)
            .where("status", "=", "pending")
            .execute();
        await lane.reserve(workspace.tenantDb, accountId, [
          { key: "race", kind: "race", payload: { n: 1 } },
        ]);
        await lane.dispatch();
        // A unique or foreign-key violation can be a race with another
        // writer; the next attempt may not lose it.
        expect(await rows()).toEqual([
          {
            kind: "instagram.race",
            status: "pending",
            last_error_code: "follow_up_failed",
          },
        ]);
        // Still failing when its ten minutes are up: given up on.
        await makeDue({ received_at: new Date(Date.now() - 11 * 60_000) });
        await lane.dispatch();
        expect((await rows())[0]).toMatchObject({
          status: "quarantined",
          last_error_code: "follow_up_failed",
        });

        // A data exception is the same on every attempt.
        failure = { code: "22P02" };
        await lane.reserve(workspace.tenantDb, accountId, [
          { key: "bad", kind: "bad", payload: { n: 2 } },
        ]);
        await lane.dispatch();
        expect((await rows())[1]).toMatchObject({
          kind: "instagram.bad",
          status: "quarantined",
          last_error_code: "follow_up_invalid",
        });
        await lane.stop();
      });
    },
    120_000,
  );
});
