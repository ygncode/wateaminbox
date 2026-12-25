import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import {
  installFakeMetaGraph,
  loadMetaTestApp,
  META_TEST_APP,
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
const { dispatchNextEndpointAvatar } = await import(
  "../services/channel-endpoint-avatar.service.js"
);
const { dispatchInstagramFollowUp } = await import(
  "../channel-spine/providers/meta/instagram.js"
);
const { uploadMedia } = await import("../lib/storage.js");
// Not a static path: the module exists only once the WhatsApp Business
// branch is merged, and this file must load either way.
const readReceiptModule = "../services/channel-read-receipt.service.js";
const readReceiptHookPresent = await import(readReceiptModule).then(
  () => true,
  () => false,
);

/**
 * Instagram messaging, end to end through the routes: the real Graph client,
 * adapter, webhook, dispatcher and queues against a stand-in for Meta at the
 * network edge. Nothing here is a real credential.
 */
const TOKEN = "EAAinstagramintegrationtokenintegration1";
const HEART = "\u2764\uFE0F";
const PIXEL = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

interface Sent {
  pageId: string;
  body: Record<string, unknown>;
}

interface FakeMeta {
  /** Page ID -> the Page and the Instagram account linked to it. */
  pages: Map<
    string,
    { name: string; instagram?: { id: string; username: string; name: string } }
  >;
  /** Which Page the token speaks for; null answers `me` like a user token. */
  tokenPage: string | null;
  tokenAppId: string;
  tokenValid: boolean;
  tokenScopes: string[];
  tokenExpiresAt: number;
  /** Page ID -> the fields this app is subscribed to on it. */
  subscribed: Map<string, string[]>;
  subscribePosts: { pageId: string; fields: string }[];
  /** Page fields a subscription is refused for. */
  refuseFields: Set<string>;
  profiles: Map<string, { name?: string; username?: string; picture?: string }>;
  sends: Sent[];
  /** Applied to the next message send, then cleared. */
  nextSend: null | ((sent: Sent) => Response | Promise<Response>);
  mediaRequests: { url: string; token: string }[];
}
const meta: FakeMeta = {
  pages: new Map(),
  tokenPage: null,
  tokenAppId: META_TEST_APP.appId,
  tokenValid: true,
  tokenScopes: [],
  tokenExpiresAt: 0,
  subscribed: new Map(),
  subscribePosts: [],
  refuseFields: new Set(),
  profiles: new Map(),
  sends: [],
  nextSend: null,
  mediaRequests: [],
};

async function respond(call: MetaGraphCall): Promise<Response | undefined> {
  if (call.path === "debug_token") {
    return metaDebugTokenResponse({
      app_id: meta.tokenAppId,
      is_valid: meta.tokenValid,
      type: "PAGE",
      scopes: meta.tokenScopes,
      expires_at: meta.tokenExpiresAt,
    });
  }
  if (call.path === "me") {
    const page = meta.tokenPage ? meta.pages.get(meta.tokenPage) : undefined;
    return page
      ? Response.json({ id: meta.tokenPage, name: page.name })
      : Response.json({ id: "10000000000000001", name: "A Person" });
  }
  const [id, edge] = call.path.split("/");
  if (!id) return undefined;
  if (edge === "subscribed_apps") {
    if (call.method === "DELETE") {
      meta.subscribed.delete(id);
      return Response.json({ success: true });
    }
    if (call.method === "GET") {
      const fields = meta.subscribed.get(id);
      return Response.json({
        data: fields
          ? [{ id: META_TEST_APP.appId, subscribed_fields: fields }]
          : [],
      });
    }
    const fields = call.query.get("subscribed_fields") ?? "";
    meta.subscribePosts.push({ pageId: id, fields });
    if (fields.split(",").some((field) => meta.refuseFields.has(field))) {
      return Response.json(
        { error: { code: 200, message: "Permissions error" } },
        { status: 403 },
      );
    }
    meta.subscribed.set(id, fields.split(","));
    return Response.json({ success: true });
  }
  if (edge === "messages") {
    const sent: Sent = {
      pageId: id,
      body: call.body as Record<string, unknown>,
    };
    meta.sends.push(sent);
    if (sent.body.sender_action) return Response.json({ recipient_id: "1" });
    if (meta.nextSend) {
      const next = meta.nextSend;
      meta.nextSend = null;
      return next(sent);
    }
    return Response.json({
      recipient_id: "1",
      message_id: `m_OUT${meta.sends.length}`,
    });
  }
  if (!edge) {
    const page = meta.pages.get(id);
    if (page) {
      return Response.json({
        id,
        ...(page.instagram
          ? { instagram_business_account: page.instagram }
          : {}),
      });
    }
    const profile = meta.profiles.get(id);
    if (!profile) {
      return Response.json(
        { error: { code: 100, message: "No profile" } },
        { status: 400 },
      );
    }
    return Response.json({
      id,
      ...(profile.name ? { name: profile.name } : {}),
      ...(profile.username ? { username: profile.username } : {}),
      ...(profile.picture ? { profile_pic: profile.picture } : {}),
    });
  }
  return undefined;
}

function media(url: URL, token: string): Response {
  meta.mediaRequests.push({ url: url.toString(), token });
  if (url.pathname.includes("gone")) return new Response(null, { status: 404 });
  return new Response(PIXEL, { headers: { "content-type": "image/png" } });
}

const graph = installFakeMetaGraph(respond, media);
afterAll(() => graph.restore());
beforeEach(() => {
  meta.pages.clear();
  meta.tokenPage = null;
  meta.tokenAppId = META_TEST_APP.appId;
  meta.tokenValid = true;
  meta.tokenScopes = [
    "instagram_basic",
    "instagram_manage_messages",
    "pages_manage_metadata",
  ];
  meta.tokenExpiresAt = 0;
  meta.subscribed.clear();
  meta.subscribePosts.length = 0;
  meta.refuseFields.clear();
  meta.profiles.clear();
  meta.sends.length = 0;
  meta.nextSend = null;
  meta.mediaRequests.length = 0;
  graph.calls.length = 0;
});

let counter = 0;
function uniqueId(prefix: string): string {
  counter += 1;
  return `${prefix}${`${Date.now()}${counter}`.slice(-11).padStart(11, "0")}`;
}
/** A Page with a linked Instagram account nobody else here has bound. */
function newAccount(
  username = "acme.shop",
  name = "Acme Shop",
): { pageId: string; accountId: string } {
  const pageId = uniqueId("1045");
  const accountId = uniqueId("178414");
  meta.pages.set(pageId, {
    name: "Acme Page",
    instagram: { id: accountId, username, name },
  });
  meta.tokenPage = pageId;
  return { pageId, accountId };
}
function newCustomer(name = "Ada Lovelace", username = "ada.l"): string {
  const id = uniqueId("6543");
  meta.profiles.set(id, { name, username });
  return id;
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function connectRequest(
  workspace: MetaTestWorkspace,
  pageId: string,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  return app.request("/api/channel-accounts/meta/instagram", {
    method: "POST",
    headers: workspace.headers,
    body: JSON.stringify({ pageId, accessToken: TOKEN, ...extra }),
  });
}

interface Connected {
  pageId: string;
  /** The Instagram professional account ID webhooks name. */
  igId: string;
  /** The channel account's own ID. */
  accountId: string;
}

async function connect(
  workspace: MetaTestWorkspace,
  extra: Record<string, unknown> = {},
): Promise<Connected> {
  const { pageId, accountId: igId } = newAccount();
  const response = await connectRequest(workspace, pageId, extra);
  expect(response.status).toBe(201);
  const { data } = await json<{ data: { id: string } }>(response);
  return { pageId, igId, accountId: data.id };
}

function instagramDelivery(igId: string, ...messaging: unknown[]) {
  return {
    object: "instagram",
    entry: [{ id: igId, time: Date.now(), messaging }],
  };
}

function fromCustomer(
  igId: string,
  igsid: string,
  extra: Record<string, unknown>,
  timestamp = Date.now(),
) {
  return {
    sender: { id: igsid },
    recipient: { id: igId },
    timestamp,
    ...extra,
  };
}

function echoOf(
  igId: string,
  igsid: string,
  message: Record<string, unknown>,
  timestamp = Date.now(),
) {
  return {
    sender: { id: igId },
    recipient: { id: igsid },
    timestamp,
    message: { is_echo: true, ...message },
  };
}

/** Apply the follow-up work deliveries reserved, as the poller would. */
async function settleInstagramBackgroundWork(): Promise<void> {
  for (let pass = 0; pass < 30; pass += 1) {
    if (!(await dispatchInstagramFollowUp()).worked) return;
  }
  throw new Error("Instagram follow-up did not drain");
}

/** Follow-up rows of a workspace that are still waiting. */
function waitingFollowUps(workspace: MetaTestWorkspace) {
  return workspace.tenantDb
    .selectFrom("channel_event_inbox")
    .select(["kind", "status", "last_error_code"])
    .where("external_event_scope", "=", "instagram:follow-up:v1")
    .where("status", "=", "pending")
    .orderBy("kind")
    .execute();
}

/** Make waiting follow-up work due now, `ageMs` after it was reserved. */
async function ageFollowUps(
  workspace: MetaTestWorkspace,
  ageMs: number,
): Promise<void> {
  await workspace.tenantDb
    .updateTable("channel_event_inbox")
    .set({
      received_at: new Date(Date.now() - ageMs),
      next_attempt_at: new Date(Date.now() - 1_000),
    })
    .where("external_event_scope", "=", "instagram:follow-up:v1")
    .where("status", "=", "pending")
    .execute();
}

/** Deliver a webhook, then apply the follow-up work it reserved. */
async function deliver(igId: string, ...messaging: unknown[]) {
  const response = await postMetaWebhook(
    loaded,
    instagramDelivery(igId, ...messaging),
  );
  await settleInstagramBackgroundWork();
  return response;
}

async function drainOutbound(): Promise<void> {
  while ((await dispatchNextChannelOutbound()) > 0) {
    // Drain this workspace's intents.
  }
  await settleInstagramBackgroundWork();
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

async function capabilities(
  workspace: MetaTestWorkspace,
  accountId: string,
  conversationId?: string,
) {
  return (
    await json<{
      data: {
        outboundInitiation: boolean;
        reactions: boolean;
        reactionEmojis?: string[];
        attachment: { enabled: boolean };
        constraints: Record<string, unknown>;
        messageTypes: {
          type: string;
          enabled: boolean;
          unavailableReasonCode?: string;
        }[];
      };
    }>(
      await app.request(
        `/api/channel-accounts/${accountId}/capabilities${conversationId ? `?conversationId=${conversationId}` : ""}`,
        { headers: workspace.headers },
      ),
    )
  ).data;
}

function messages(workspace: MetaTestWorkspace) {
  return workspace.tenantDb
    .selectFrom("messages")
    .select([
      "id",
      "content",
      "direction",
      "status",
      "normalized_type",
      "external_message_id",
      "sender_name",
      "sent_by_user_id",
      "deleted_by_sender",
      "metadata",
      "provider_metadata",
    ])
    .orderBy("timestamp")
    .orderBy("created_at")
    .execute();
}

function intentOf(workspace: MetaTestWorkspace, key: string) {
  return workspace.tenantDb
    .selectFrom("outbound_message_intents as intent")
    .innerJoin("messages as message", "message.id", "intent.message_id")
    .select([
      "intent.id as intent_id",
      "intent.status as intent_status",
      "intent.last_error_code",
      "message.id as message_id",
      "message.status as message_status",
      "message.metadata",
      "message.external_message_id",
    ])
    .where("intent.idempotency_key", "=", key)
    .executeTakeFirstOrThrow();
}

/** Move the customer's last message into the past, to close the window. */
async function ageInbound(workspace: MetaTestWorkspace, hours: number) {
  const at = new Date(Date.now() - hours * 60 * 60 * 1000);
  await workspace.tenantDb
    .updateTable("messages")
    .set({ timestamp: at })
    .where("direction", "=", "inbound")
    .execute();
}

describe("Instagram: connecting an account", () => {
  integration(
    "validates the token, installs the app on the Page and lists the account",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const providers = await json<{
          data: { channel: string; provider: string; available: boolean }[];
        }>(
          await app.request("/api/channel-accounts/providers", {
            headers: workspace.headers,
          }),
        );
        expect(
          providers.data.find(
            (entry) =>
              entry.provider === "meta_cloud" && entry.channel === "instagram",
          ),
        ).toMatchObject({ available: true });

        const { pageId, accountId: igId } = newAccount(
          "acme.shop",
          "Acme Shop",
        );
        const response = await connectRequest(workspace, pageId);
        expect(response.status).toBe(201);
        const { data } = await json<{
          data: Record<string, unknown> & { id: string };
        }>(response);
        expect(data).toMatchObject({
          channel: "instagram",
          provider: "meta_cloud",
          displayName: "Acme Shop",
          // Webhooks name the Instagram account, not the Page.
          externalAccountId: igId,
          username: "acme.shop",
          status: "connected",
        });
        expect(JSON.stringify(data)).not.toContain(TOKEN);
        expect(meta.subscribePosts).toEqual([{ pageId, fields: "messages" }]);
        // The token travels in a URL only where Graph leaves no choice:
        // `debug_token` takes the token it inspects as a parameter.
        expect(
          graph.calls
            .filter((call) => call.path !== "debug_token")
            .every((call) => !call.query.toString().includes(TOKEN)),
        ).toBe(true);

        const account = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select([
            "channel",
            "provider",
            "status",
            "external_scope_id",
            "external_account_id",
            "provider_metadata",
            "capabilities_revision",
          ])
          .where("id", "=", data.id)
          .executeTakeFirstOrThrow();
        expect(account).toMatchObject({
          channel: "instagram",
          provider: "meta_cloud",
          status: "connected",
          external_scope_id: "meta:instagram",
          external_account_id: igId,
          capabilities_revision: "instagram:v1",
        });
        expect(account.provider_metadata).toMatchObject({
          connection: "facebook_page",
          pageId,
          username: "acme.shop",
          // Human Agent is opt-in: off unless asked for.
          humanAgent: false,
        });
        expect(JSON.stringify(account.provider_metadata)).not.toContain(TOKEN);
        const binding = await db
          .selectFrom("channel_external_bindings")
          .select([
            "channel",
            "external_account_id",
            "subscription_key",
            "state",
          ])
          .where("company_id", "=", workspace.companyId)
          .executeTakeFirstOrThrow();
        expect(binding).toEqual({
          channel: "instagram",
          external_account_id: igId,
          subscription_key: pageId,
          state: "active",
        });
        // Stored encrypted, never as it was pasted.
        const credential = await workspace.tenantDb
          .selectFrom("channel_account_credentials")
          .selectAll()
          .executeTakeFirstOrThrow();
        expect(JSON.stringify(credential)).not.toContain(TOKEN);

        // Connecting it twice is refused, here and anywhere else.
        expect((await connectRequest(workspace, pageId)).status).toBe(409);
        await withMetaWorkspace(loaded, {}, async (other) => {
          const elsewhere = await connectRequest(other, pageId);
          expect(elsewhere.status).toBe(409);
          expect((await json<{ code: string }>(elsewhere)).code).toBe(
            "META_ACCOUNT_BOUND_ELSEWHERE",
          );
        });
      });
    },
  );

  integration("refuses tokens that could not run an inbox", async () => {
    await withMetaWorkspace(loaded, {}, async (workspace) => {
      const attempt = async (prepare: (pageId: string) => void) => {
        const { pageId } = newAccount();
        prepare(pageId);
        const response = await connectRequest(workspace, pageId);
        return {
          status: response.status,
          ...(await json<{ code?: string; error?: string }>(response)),
        };
      };
      expect(
        await attempt(() => {
          meta.tokenAppId = "999999999999";
        }),
      ).toMatchObject({ status: 400, code: "META_TOKEN_WRONG_APP" });
      meta.tokenAppId = META_TEST_APP.appId;
      expect(
        await attempt(() => {
          meta.tokenValid = false;
        }),
      ).toMatchObject({ status: 400, code: "META_TOKEN_INVALID" });
      meta.tokenValid = true;
      const missing = await attempt(() => {
        meta.tokenScopes = ["instagram_basic", "pages_manage_metadata"];
      });
      expect(missing).toMatchObject({
        status: 400,
        code: "INSTAGRAM_PERMISSION_MISSING",
      });
      expect(missing.error).toContain("instagram_manage_messages");
      meta.tokenScopes = [
        "instagram_basic",
        "instagram_manage_messages",
        "pages_manage_metadata",
      ];
      expect(
        await attempt(() => {
          meta.tokenExpiresAt = Math.floor(Date.now() / 1000) + 3600;
        }),
      ).toMatchObject({ status: 400, code: "INSTAGRAM_TOKEN_SHORT_LIVED" });
      meta.tokenExpiresAt = 0;
      // A user token answers `me` with a person, not the Page.
      expect(
        await attempt(() => {
          meta.tokenPage = null;
        }),
      ).toMatchObject({ status: 400, code: "INSTAGRAM_TOKEN_NOT_FOR_PAGE" });
      // A Page with no Instagram professional account linked to it.
      expect(
        await attempt((pageId) => {
          meta.pages.set(pageId, { name: "Lonely Page" });
        }),
      ).toMatchObject({ status: 400, code: "INSTAGRAM_ACCOUNT_NOT_LINKED" });
      // Malformed input never reaches Meta.
      const before = graph.calls.length;
      const malformed = await app.request(
        "/api/channel-accounts/meta/instagram",
        {
          method: "POST",
          headers: workspace.headers,
          body: JSON.stringify({ pageId: "acme", accessToken: TOKEN }),
        },
      );
      expect(malformed.status).toBe(400);
      expect(graph.calls.length).toBe(before);
      expect(
        await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select("id")
          .execute(),
      ).toEqual([]);
      expect(meta.subscribePosts).toEqual([]);
    });
  });

  integration(
    "shares the Page's installation with Messenger instead of replacing it",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId: igId } = newAccount();
        // The same Page is already a Messenger account with its own fields.
        const messengerFields = ["messages", "message_echoes", "message_reads"];
        meta.subscribed.set(pageId, messengerFields);
        await db
          .insertInto("channel_external_bindings")
          .values({
            provider: "meta_cloud",
            channel: "messenger",
            external_account_id: pageId,
            subscription_key: null,
            company_id: workspace.companyId,
            channel_account_id: crypto.randomUUID(),
            state: "active",
            released_at: null,
          })
          .execute();
        const response = await connectRequest(workspace, pageId);
        expect(response.status).toBe(201);
        const { data } = await json<{ data: { id: string } }>(response);
        // Nothing was posted: a post would have replaced Messenger's fields.
        expect(meta.subscribePosts).toEqual([]);
        expect(meta.subscribed.get(pageId)).toEqual(messengerFields);

        // Removing Instagram must not take Messenger's deliveries with it.
        expect(
          (
            await app.request(`/api/channel-accounts/${data.id}`, {
              method: "DELETE",
              headers: workspace.headers,
            })
          ).status,
        ).toBe(200);
        expect(meta.subscribed.get(pageId)).toEqual(messengerFields);
        expect(
          (
            await db
              .selectFrom("channel_external_bindings")
              .select("state")
              .where("external_account_id", "=", igId)
              .executeTakeFirstOrThrow()
          ).state,
        ).toBe("released");
      });
    },
  );

  integration(
    "a token made only for Instagram is installed through another Page field",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = newAccount();
        // Without `pages_messaging`, Meta refuses the `messages` Page field.
        meta.refuseFields.add("messages");
        expect((await connectRequest(workspace, pageId)).status).toBe(201);
        expect(meta.subscribePosts.map((post) => post.fields)).toEqual([
          "messages",
          "feed",
        ]);
        expect(meta.subscribed.get(pageId)).toEqual(["feed"]);
      });
    },
  );

  integration(
    "a refused installation leaves an account that receives nothing",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId: igId } = newAccount();
        meta.refuseFields.add("messages");
        meta.refuseFields.add("feed");
        const response = await connectRequest(workspace, pageId);
        expect(response.status).toBe(502);
        expect((await json<{ code: string }>(response)).code).toBe(
          "META_SUBSCRIPTION_FAILED",
        );
        const account = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select(["id", "status", "provider_status"])
          .executeTakeFirstOrThrow();
        expect(account).toMatchObject({
          status: "error",
          provider_status: "webhook_subscription_failed",
        });
        const customer = newCustomer();
        expect(
          (
            await deliver(
              igId,
              fromCustomer(igId, customer, {
                message: { mid: "m_early", text: "anyone?" },
              }),
            )
          ).status,
        ).toBe(200);
        expect(await messages(workspace)).toEqual([]);

        // Fixed at Meta: reconnecting brings it to life.
        meta.refuseFields.clear();
        expect(
          (
            await app.request(`/api/channel-accounts/${account.id}/resume`, {
              method: "POST",
              headers: workspace.headers,
            })
          ).status,
        ).toBe(200);
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_now", text: "now?" },
          }),
        );
        expect((await messages(workspace)).map((m) => m.content)).toEqual([
          "now?",
        ]);
      });
    },
  );

  integration(
    "pause stops delivery, removal uninstalls and erases the token",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, igId, accountId } = await connect(workspace);
        const customer = newCustomer();
        const text = (mid: string, body: string) =>
          deliver(
            igId,
            fromCustomer(igId, customer, { message: { mid, text: body } }),
          );
        await text("m_a", "before pause");
        expect(
          (
            await app.request(`/api/channel-accounts/${accountId}/disconnect`, {
              method: "POST",
              headers: workspace.headers,
            })
          ).status,
        ).toBe(200);
        expect(meta.subscribed.has(pageId)).toBe(false);
        expect((await text("m_b", "while paused")).status).toBe(200);
        expect(
          (
            await app.request(`/api/channel-accounts/${accountId}/resume`, {
              method: "POST",
              headers: workspace.headers,
            })
          ).status,
        ).toBe(200);
        expect(meta.subscribed.has(pageId)).toBe(true);
        await text("m_c", "after resume");
        expect((await messages(workspace)).map((m) => m.content)).toEqual([
          "before pause",
          "after resume",
        ]);

        expect(
          (
            await app.request(`/api/channel-accounts/${accountId}`, {
              method: "DELETE",
              headers: workspace.headers,
            })
          ).status,
        ).toBe(200);
        expect(meta.subscribed.has(pageId)).toBe(false);
        expect(
          await workspace.tenantDb
            .selectFrom("channel_account_credentials")
            .select("channel_account_id")
            .execute(),
        ).toEqual([]);
        expect((await text("m_d", "after removal")).status).toBe(200);
        expect(await messages(workspace)).toHaveLength(2);
        // The account is free to be connected again, anywhere.
        await withMetaWorkspace(loaded, {}, async (other) => {
          expect((await connectRequest(other, pageId)).status).toBe(201);
        });
      });
    },
  );
});

describe("Instagram: receiving", () => {
  integration(
    "a message opens a conversation with a named customer, once",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer("Ada Lovelace", "ada.l");
        const item = fromCustomer(igId, customer, {
          message: { mid: "m_first", text: "Do you ship abroad?" },
        });
        expect((await deliver(igId, item)).status).toBe(200);
        // Meta redelivers.
        expect((await deliver(igId, item)).status).toBe(200);

        const stored = await messages(workspace);
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          content: "Do you ship abroad?",
          direction: "inbound",
          external_message_id: "m_first",
          // Filled in from the profile API: the webhook names nobody.
          sender_name: "Ada Lovelace",
        });
        const conversation = await workspace.tenantDb
          .selectFrom("conversations")
          .select(["id", "kind", "external_thread_id", "legacy_contact_id"])
          .executeTakeFirstOrThrow();
        expect(conversation).toMatchObject({
          kind: "direct",
          external_thread_id: customer,
        });
        expect(conversation.legacy_contact_id).toBeTruthy();
        const contact = await workspace.tenantDb
          .selectFrom("contacts")
          .select(["push_name", "display_name", "username"])
          .where("id", "=", conversation.legacy_contact_id!)
          .executeTakeFirstOrThrow();
        expect(contact).toEqual({
          push_name: "Ada Lovelace",
          display_name: "Ada Lovelace",
          username: "ada.l",
        });
        const endpoint = () =>
          workspace.tenantDb
            .selectFrom("contact_endpoints")
            .select([
              "external_id",
              "identity_scope",
              "display_name",
              "address_display",
              "normalized_address",
            ])
            .executeTakeFirstOrThrow();
        expect(await endpoint()).toEqual({
          external_id: customer,
          identity_scope: "instagram-user",
          display_name: "Ada Lovelace",
          address_display: "@ada.l",
          normalized_address: "ada.l",
        });
        const state = await workspace.tenantDb
          .selectFrom("conversation_states")
          .select(["unread_count", "last_message_preview"])
          .executeTakeFirstOrThrow();
        expect(state).toMatchObject({
          unread_count: 1,
          last_message_preview: "Do you ship abroad?",
        });

        // The next message costs no profile lookup, is named, keeps the
        // handle, and never replaces a name a teammate chose.
        const lookups = () =>
          graph.calls.filter((call) => call.path === customer).length;
        const before = lookups();
        await workspace.tenantDb
          .updateTable("contacts")
          .set({ push_name: "Countess" })
          .where("id", "=", conversation.legacy_contact_id!)
          .execute();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_second", text: "Hello?" },
          }),
        );
        expect(lookups()).toBe(before);
        expect((await messages(workspace))[1]?.sender_name).toBe(
          "Ada Lovelace",
        );
        expect(await endpoint()).toMatchObject({ address_display: "@ada.l" });
        expect(
          (
            await workspace.tenantDb
              .selectFrom("contacts")
              .select("push_name")
              .where("id", "=", conversation.legacy_contact_id!)
              .executeTakeFirstOrThrow()
          ).push_name,
        ).toBe("Countess");
      });
    },
  );

  integration(
    "a profile Meta withholds does not hold the message back",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = uniqueId("6543");
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_anon", text: "hi" },
          }),
        );
        const stored = await messages(workspace);
        expect(stored).toHaveLength(1);
        expect(stored[0]?.sender_name).toBeNull();
        // Only a handle is known: it serves as the name.
        const handleOnly = uniqueId("6543");
        meta.profiles.set(handleOnly, { username: "quiet.one" });
        await deliver(
          igId,
          fromCustomer(igId, handleOnly, {
            message: { mid: "m_handle", text: "hey" },
          }),
        );
        expect(
          (await messages(workspace)).find(
            (m) => m.external_message_id === "m_handle",
          )?.sender_name,
        ).toBe("quiet.one");
      });
    },
  );

  integration(
    "every inbound kind is stored in a form the inbox can show",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        const base = Date.now() - 60_000;
        const at = (index: number) => base + index * 1000;
        const response = await deliver(
          igId,
          fromCustomer(
            igId,
            customer,
            { message: { mid: "m_text", text: "plain" } },
            at(0),
          ),
          fromCustomer(
            igId,
            customer,
            {
              message: {
                mid: "m_share",
                attachments: [
                  {
                    type: "share",
                    payload: { url: "https://www.instagram.com/p/abc/" },
                  },
                ],
              },
            },
            at(1),
          ),
          fromCustomer(
            igId,
            customer,
            {
              message: {
                mid: "m_mention",
                attachments: [
                  {
                    type: "story_mention",
                    payload: { url: "https://lookaside.fbsbx.com/ig/story/1" },
                  },
                ],
              },
            },
            at(2),
          ),
          fromCustomer(
            igId,
            customer,
            {
              message: {
                mid: "m_story_reply",
                text: "love this",
                reply_to: {
                  story: {
                    url: "https://lookaside.fbsbx.com/ig/story/2",
                    id: "17900000000000001",
                  },
                },
              },
            },
            at(3),
          ),
          fromCustomer(
            igId,
            customer,
            {
              message: {
                mid: "m_heart",
                attachments: [{ type: "like_heart" }],
              },
            },
            at(4),
          ),
          fromCustomer(
            igId,
            customer,
            {
              message: {
                mid: "m_reply",
                text: "this one",
                reply_to: { mid: "m_text" },
              },
            },
            at(5),
          ),
          fromCustomer(
            igId,
            customer,
            { message: { mid: "m_unsupported", is_unsupported: true } },
            at(6),
          ),
          fromCustomer(
            igId,
            customer,
            {
              postback: {
                mid: "m_postback",
                title: "Track my order",
                payload: "T",
              },
            },
            at(7),
          ),
          fromCustomer(
            igId,
            customer,
            { referral: { ref: "spring", source: "SHORTLINK" } },
            at(8),
          ),
          // Not messages: ignored without failing the delivery.
          fromCustomer(igId, customer, { optin: { ref: "x" } }, at(9)),
          { nonsense: true },
        );
        expect(response.status).toBe(200);
        const stored = await workspace.tenantDb
          .selectFrom("messages")
          .select([
            "external_message_id",
            "content",
            "direction",
            "normalized_type",
            "quoted_message_id",
            "provider_metadata",
          ])
          .orderBy("timestamp")
          .execute();
        expect(
          stored.map((m) => [m.external_message_id, m.direction, m.content]),
        ).toEqual([
          ["m_text", "inbound", "plain"],
          [
            "m_share",
            "inbound",
            "[Shared a post]\nhttps://www.instagram.com/p/abc/",
          ],
          [
            "m_mention",
            "inbound",
            "[Mentioned you in their story]\nhttps://lookaside.fbsbx.com/ig/story/1",
          ],
          [
            "m_story_reply",
            "inbound",
            "[Replied to your story: https://lookaside.fbsbx.com/ig/story/2]\nlove this",
          ],
          ["m_heart", "inbound", HEART],
          ["m_reply", "inbound", "this one"],
          [
            "m_unsupported",
            "inbound",
            "[Unsupported Instagram message. Open Instagram to see it.]",
          ],
          ["m_postback", "inbound", "Track my order"],
          [
            `referral:${customer}:${at(8)}`,
            "system",
            "[Came from an ig.me link - ref: spring]",
          ],
        ]);
        expect(stored[5]?.quoted_message_id).toBe("m_text");
        expect(stored[3]?.provider_metadata).toMatchObject({
          storyReply: { id: "17900000000000001" },
        });
        // Story media is referenced, never downloaded or stored.
        expect(
          await workspace.tenantDb
            .selectFrom("message_attachments")
            .select("id")
            .execute(),
        ).toEqual([]);
        expect(meta.mediaRequests).toEqual([]);
        // A link visit is context: it raises no unread count.
        expect(
          (
            await workspace.tenantDb
              .selectFrom("conversation_states")
              .select("unread_count")
              .executeTakeFirstOrThrow()
          ).unread_count,
        ).toBe(8);
      });
    },
  );

  integration(
    "attachments are fetched promptly from Meta's CDN without the token",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        const good =
          "https://lookaside.fbsbx.com/ig_messaging_cdn/photo.png?a=1";
        const second = "https://scontent.cdninstagram.com/v/t1/second.png?oh=2";
        const reel = "https://scontent.cdninstagram.com/v/reel.mp4?oh=3";
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: {
              mid: "m_img",
              text: "two pictures",
              attachments: [
                { type: "image", payload: { url: good } },
                { type: "image", payload: { url: second } },
              ],
            },
          }),
          fromCustomer(igId, customer, {
            message: {
              mid: "m_reel",
              attachments: [
                {
                  type: "ig_reel",
                  payload: {
                    url: reel,
                    title: "Summer drop",
                    reel_video_id: "17912345678901234",
                  },
                },
              ],
            },
          }),
          fromCustomer(igId, customer, {
            message: {
              mid: "m_gone",
              attachments: [
                {
                  type: "file",
                  payload: { url: "https://cdn.fbsbx.com/v/gone/report.pdf" },
                },
              ],
            },
          }),
          fromCustomer(igId, customer, {
            message: {
              mid: "m_evil",
              attachments: [
                {
                  type: "image",
                  payload: { url: "https://attacker.example.com/x.png" },
                },
              ],
            },
          }),
        );
        for (let pass = 0; pass < 10; pass += 1) {
          if ((await dispatchNextChannelAttachmentFetch()) === 0) break;
        }
        const attachments = await workspace.tenantDb
          .selectFrom("message_attachments as attachment")
          .innerJoin(
            "messages as message",
            "message.id",
            "attachment.message_id",
          )
          .select([
            "message.external_message_id",
            "attachment.kind",
            "attachment.status",
            "attachment.error_code",
            "attachment.storage_uri",
            "attachment.file_name",
            "attachment.byte_size",
          ])
          .orderBy("message.external_message_id")
          .execute();
        expect(
          attachments.map((a) => [a.external_message_id, a.kind, a.status]),
        ).toEqual([
          ["m_evil", "image", "failed"],
          ["m_gone", "document", "failed"],
          ["m_img", "image", "available"],
          ["m_img:a1", "image", "available"],
          ["m_reel", "video", "available"],
        ]);
        expect(attachments[0]?.error_code).toBe(
          "attachment_reference_rejected",
        );
        expect(attachments[1]).toMatchObject({
          error_code: "attachment_too_large_or_invalid",
          file_name: "report.pdf",
        });
        expect(Number(attachments[2]?.byte_size)).toBe(PIXEL.byteLength);
        expect(attachments[2]?.storage_uri).toContain(workspace.companyId);
        // Only Meta's hosts were contacted, and never with the token.
        expect(meta.mediaRequests.map((request) => request.url).sort()).toEqual(
          [
            good,
            second,
            reel,
            "https://cdn.fbsbx.com/v/gone/report.pdf",
          ].sort(),
        );
        expect(meta.mediaRequests.every((request) => !request.token)).toBe(
          true,
        );
        const stored = await messages(workspace);
        // The caption stays with the first picture only.
        expect(
          stored
            .filter((m) => m.external_message_id?.startsWith("m_img"))
            .map((m) => m.content),
        ).toEqual(["two pictures", ""]);
        expect(
          stored.find((m) => m.external_message_id === "m_reel"),
        ).toMatchObject({ content: "Summer drop", normalized_type: "video" });
      });
    },
  );

  integration(
    "reactions, unsends and edits change the stored message",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        const stamp = Date.now() - 10_000;
        await deliver(
          igId,
          fromCustomer(
            igId,
            customer,
            {
              message: {
                mid: "m_r",
                text: "nice",
                attachments: [
                  {
                    type: "image",
                    payload: { url: "https://cdn.fbsbx.com/v/1.png" },
                  },
                  {
                    type: "image",
                    payload: { url: "https://cdn.fbsbx.com/v/2.png" },
                  },
                ],
              },
            },
            stamp,
          ),
          fromCustomer(
            igId,
            customer,
            { message: { mid: "m_typo", text: "teh price?" } },
            stamp + 1,
          ),
        );
        const reactions = () =>
          workspace.tenantDb
            .selectFrom("message_reactions")
            .select(["emoji", "reactor_jid"])
            .execute();
        const react = fromCustomer(
          igId,
          customer,
          {
            reaction: {
              mid: "m_r",
              action: "react",
              emoji: HEART,
              reaction: "love",
            },
          },
          stamp + 1000,
        );
        await deliver(igId, react);
        await deliver(igId, react);
        expect(await reactions()).toEqual([
          { emoji: HEART, reactor_jid: customer },
        ]);
        await deliver(
          igId,
          fromCustomer(
            igId,
            customer,
            {
              reaction: { mid: "m_r", action: "react", emoji: "\uD83D\uDD25" },
            },
            stamp + 2000,
          ),
        );
        expect((await reactions()).map((r) => r.emoji)).toEqual([
          "\uD83D\uDD25",
        ]);
        await deliver(
          igId,
          fromCustomer(
            igId,
            customer,
            { reaction: { mid: "m_r", action: "unreact" } },
            stamp + 3000,
          ),
        );
        expect(await reactions()).toEqual([]);

        // An edit replaces the text.
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message_edit: { mid: "m_typo", text: "the price?", num_edit: 1 },
          }),
        );
        expect(
          (await messages(workspace)).find(
            (m) => m.external_message_id === "m_typo",
          ),
        ).toMatchObject({ content: "the price?", deleted_by_sender: false });

        // An unsend takes every part of the message with it, and is safe
        // to hear twice.
        const unsend = fromCustomer(igId, customer, {
          message: { mid: "m_r", is_deleted: true },
        });
        expect((await deliver(igId, unsend)).status).toBe(200);
        expect((await deliver(igId, unsend)).status).toBe(200);
        expect(
          (await messages(workspace)).map((m) => [
            m.external_message_id,
            m.deleted_by_sender,
          ]),
        ).toEqual([
          ["m_r", true],
          ["m_r:a1", true],
          ["m_typo", false],
        ]);

        // Something about a message that is not here waits a moment, in
        // case the message is still on its way in, and is then given up:
        // nothing retries for ever.
        expect(
          (
            await deliver(
              igId,
              fromCustomer(igId, customer, {
                message: { mid: "m_never_seen", is_deleted: true },
              }),
              fromCustomer(igId, customer, {
                reaction: {
                  mid: "m_never_seen",
                  action: "react",
                  emoji: HEART,
                },
              }),
              fromCustomer(igId, customer, { read: { mid: "m_never_seen" } }),
            )
          ).status,
        ).toBe(200);
        expect(await waitingFollowUps(workspace)).toEqual([
          {
            kind: "instagram.delete",
            status: "pending",
            last_error_code: "message_dependency_missing",
          },
          {
            kind: "instagram.react",
            status: "pending",
            last_error_code: "message_dependency_missing",
          },
          {
            kind: "instagram.read",
            status: "pending",
            last_error_code: "message_dependency_missing",
          },
        ]);
        await ageFollowUps(workspace, 60_000);
        await settleInstagramBackgroundWork();
        expect(await waitingFollowUps(workspace)).toEqual([]);
        // Nothing of it reached the generic retry queue either.
        expect(
          await workspace.tenantDb
            .selectFrom("channel_event_inbox")
            .select("external_event_id")
            .where("external_event_scope", "=", "meta_cloud")
            .where("status", "!=", "applied")
            .execute(),
        ).toEqual([]);
        expect(await messages(workspace)).toHaveLength(3);
      });
    },
  );

  integration(
    "a delivery for another workspace's account never crosses over",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        const mine = await connect(first);
        await withMetaWorkspace(loaded, {}, async (second) => {
          const theirs = await connect(second);
          const customer = newCustomer();
          const response = await postMetaWebhook(loaded, {
            object: "instagram",
            entry: [
              {
                id: mine.igId,
                messaging: [
                  fromCustomer(mine.igId, customer, {
                    message: { mid: "m_mine", text: "for the first" },
                  }),
                ],
              },
              {
                id: theirs.igId,
                messaging: [
                  fromCustomer(theirs.igId, customer, {
                    message: { mid: "m_theirs", text: "for the second" },
                  }),
                ],
              },
              {
                id: "17841499999999999",
                messaging: [
                  fromCustomer("17841499999999999", customer, {
                    message: { mid: "m_nobody", text: "for nobody" },
                  }),
                ],
              },
            ],
          });
          await settleInstagramBackgroundWork();
          expect(response.status).toBe(200);
          expect((await messages(first)).map((m) => m.content)).toEqual([
            "for the first",
          ]);
          expect((await messages(second)).map((m) => m.content)).toEqual([
            "for the second",
          ]);
        });
        // A forged signature is refused outright; a comment notification
        // for a connected account is acknowledged and ignored.
        const customer = newCustomer();
        const forged = await postMetaWebhook(
          loaded,
          instagramDelivery(
            mine.igId,
            fromCustomer(mine.igId, customer, {
              message: { mid: "m_forged", text: "forged" },
            }),
          ),
          { secret: "f".repeat(32) },
        );
        expect(forged.status).toBe(401);
        const comment = await postMetaWebhook(loaded, {
          object: "instagram",
          entry: [
            {
              id: mine.igId,
              changes: [{ field: "comments", value: { text: "nice post" } }],
            },
          ],
        });
        expect(comment.status).toBe(200);
        expect(await messages(first)).toHaveLength(1);
      });
    },
  );
});

describe("Instagram: sending", () => {
  integration(
    "a reply is sent once and its echo does not duplicate it",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, igId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "Do you deliver?" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const reply = () =>
          send(workspace, conversationId, "reply-1", {
            content: "Yes, until 8pm.",
          });
        expect((await reply()).status).toBe(202);
        // A double click, or a client retry, is the same message.
        expect((await reply()).status).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(1);
        // Posted to the linked Page's node, addressed to the person.
        expect(meta.sends[0]).toEqual({
          pageId,
          body: {
            recipient: { id: customer },
            message: { text: "Yes, until 8pm." },
          },
        });
        expect(await intentOf(workspace, "reply-1")).toMatchObject({
          intent_status: "confirmed",
          message_status: "sent",
          external_message_id: "m_OUT1",
        });

        // Instagram echoes it back, more than once.
        const echo = echoOf(igId, customer, {
          mid: "m_OUT1",
          text: "Yes, until 8pm.",
        });
        expect((await deliver(igId, echo)).status).toBe(200);
        expect((await deliver(igId, echo)).status).toBe(200);
        const after = await messages(workspace);
        expect(after).toHaveLength(2);
        expect(after[1]).toMatchObject({
          direction: "outbound",
          status: "sent",
          external_message_id: "m_OUT1",
          sent_by_user_id: workspace.userId,
        });
      });
    },
  );

  integration(
    "an echo that arrives before the send's own answer is still ours",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        let echoStatus = 0;
        // Meta delivers the echo while the Send API call is still open.
        meta.nextSend = async () => {
          echoStatus = (
            await postMetaWebhook(
              loaded,
              instagramDelivery(
                igId,
                echoOf(igId, customer, { mid: "m_RACE", text: "On its way" }),
              ),
            )
          ).status;
          return Response.json({ recipient_id: "1", message_id: "m_RACE" });
        };
        expect(
          (
            await send(workspace, conversationId, "race", {
              content: "On its way",
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(echoStatus).toBe(200);
        expect(await intentOf(workspace, "race")).toMatchObject({
          intent_status: "confirmed",
          message_status: "sent",
          external_message_id: "m_RACE",
        });
        const stored = await messages(workspace);
        expect(stored.filter((m) => m.direction === "outbound")).toHaveLength(
          1,
        );
        expect(stored[1]?.sent_by_user_id).toBe(workspace.userId);
        expect(await waitingFollowUps(workspace)).toEqual([]);
      });
    },
  );

  integration(
    "an echo is never guessed at while a send is in flight",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        let duringSend: Awaited<ReturnType<typeof waitingFollowUps>> = [];
        // While our send is open, a teammate types the very same words in
        // the Instagram app, and both echoes arrive before the answer.
        meta.nextSend = async () => {
          await deliver(
            igId,
            echoOf(igId, customer, { mid: "m_typed", text: "Same words" }),
            echoOf(igId, customer, { mid: "m_ours", text: "Same words" }),
          );
          duringSend = await waitingFollowUps(workspace);
          return Response.json({ recipient_id: "1", message_id: "m_ours" });
        };
        expect(
          (
            await send(workspace, conversationId, "same", {
              content: "Same words",
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        // Both were held, undecided, until the send had its ID.
        expect(duringSend.map((row) => row.kind)).toEqual([
          "instagram.echo",
          "instagram.echo",
        ]);
        await ageFollowUps(workspace, 2_000);
        await settleInstagramBackgroundWork();
        expect(await waitingFollowUps(workspace)).toEqual([]);
        expect(await intentOf(workspace, "same")).toMatchObject({
          intent_status: "confirmed",
          external_message_id: "m_ours",
        });
        // Ours once, with its teammate; the typed one as its own message.
        const outbound = (await messages(workspace)).filter(
          (m) => m.direction === "outbound",
        );
        expect(
          outbound
            .map((m) => [m.external_message_id, m.sent_by_user_id])
            .sort(),
        ).toEqual(
          [
            ["m_ours", workspace.userId],
            ["m_typed", null],
          ].sort(),
        );
      });
    },
  );

  integration(
    "follow-up work survives a restart and is applied once",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        // Acknowledged, and nothing applied yet: as if the process stopped
        // right after answering Meta.
        const response = await postMetaWebhook(
          loaded,
          instagramDelivery(
            igId,
            fromCustomer(igId, customer, {
              message: { mid: "m_in", text: "hello" },
            }),
            echoOf(igId, customer, { mid: "m_app", text: "From the app" }),
            fromCustomer(igId, customer, { read: { mid: "m_app" } }),
          ),
        );
        expect(response.status).toBe(200);
        expect((await messages(workspace)).map((m) => m.content)).toEqual([
          "hello",
        ]);
        expect(
          (await waitingFollowUps(workspace)).map((row) => row.kind),
        ).toEqual(["instagram.echo", "instagram.profile", "instagram.read"]);
        // The redelivery of an acknowledged webhook adds nothing.
        await postMetaWebhook(
          loaded,
          instagramDelivery(
            igId,
            echoOf(igId, customer, { mid: "m_app", text: "From the app" }),
          ),
        );
        expect(await waitingFollowUps(workspace)).toHaveLength(3);
        await settleInstagramBackgroundWork();
        expect(await waitingFollowUps(workspace)).toEqual([]);
        expect(
          (await messages(workspace)).map((m) => [m.content, m.status]),
        ).toEqual([
          ["hello", "delivered"],
          ["From the app", "read"],
        ]);
      });
    },
  );

  integration(
    "a read receipt marks the message and everything sent before it",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        for (const key of ["one", "two", "three"]) {
          expect(
            (await send(workspace, conversationId, key, { content: key }))
              .status,
          ).toBe(202);
          await drainOutbound();
        }
        const statuses = async () =>
          (await messages(workspace))
            .filter((m) => m.direction === "outbound")
            .map((m) => [m.content, m.status]);
        expect(await statuses()).toEqual([
          ["one", "sent"],
          ["two", "sent"],
          ["three", "sent"],
        ]);
        // Instagram names the last message the person saw.
        const seen = fromCustomer(igId, customer, { read: { mid: "m_OUT2" } });
        await deliver(igId, seen);
        await deliver(igId, seen);
        expect(await statuses()).toEqual([
          ["one", "read"],
          ["two", "read"],
          ["three", "sent"],
        ]);
        await deliver(
          igId,
          fromCustomer(igId, customer, { read: { mid: "m_OUT3" } }),
        );
        expect((await statuses()).map(([, status]) => status)).toEqual([
          "read",
          "read",
          "read",
        ]);
      });
    },
  );

  integration(
    "a message sent from the Instagram app appears as outbound",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(
            igId,
            customer,
            { message: { mid: "m_in", text: "hello" } },
            Date.now() - 5_000,
          ),
        );
        const human = echoOf(igId, customer, {
          mid: "m_app",
          text: "Answered from the Instagram app",
        });
        await deliver(igId, human);
        await deliver(igId, human);
        const stored = await messages(workspace);
        expect(stored).toHaveLength(2);
        expect(stored[1]).toMatchObject({
          direction: "outbound",
          status: "sent",
          content: "Answered from the Instagram app",
          external_message_id: "m_app",
          sent_by_user_id: null,
          provider_metadata: { echo: true },
        });
        // An outbound message raises no unread count, is not a customer,
        // and moves the conversation in the inbox list.
        expect(
          await workspace.tenantDb
            .selectFrom("conversation_states")
            .select(["unread_count", "last_message_preview"])
            .executeTakeFirstOrThrow(),
        ).toEqual({
          unread_count: 1,
          last_message_preview: "Answered from the Instagram app",
        });
        expect(
          await workspace.tenantDb
            .selectFrom("contact_endpoints")
            .select("external_id")
            .execute(),
        ).toEqual([{ external_id: customer }]);
        // The person can react to it, and see it.
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            reaction: { mid: "m_app", action: "react", emoji: HEART },
          }),
          fromCustomer(igId, customer, { read: { mid: "m_app" } }),
        );
        expect(
          (await messages(workspace)).find(
            (m) => m.external_message_id === "m_app",
          )?.status,
        ).toBe("read");
        expect(
          await workspace.tenantDb
            .selectFrom("message_reactions")
            .select("emoji")
            .execute(),
        ).toEqual([{ emoji: HEART }]);
        // And it does not open the reply window: only the customer does.
        await ageInbound(workspace, 30);
        const conversationId = await conversationOf(workspace);
        const refused = await send(workspace, conversationId, "late", {
          content: "too late",
        });
        expect(refused.status).toBe(409);

        // The account writing first, to someone not seen here before,
        // still opens their conversation.
        const stranger = newCustomer("Grace Hopper", "grace.h");
        await deliver(
          igId,
          echoOf(igId, stranger, { mid: "m_first_out", text: "Welcome" }),
        );
        const threads = await workspace.tenantDb
          .selectFrom("conversations")
          .select("external_thread_id")
          .execute();
        expect(threads.map((t) => t.external_thread_id).sort()).toEqual(
          [customer, stranger].sort(),
        );
      });
    },
  );

  integration(
    "the 24 hour window is enforced, and reflected per conversation",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const account = await capabilities(workspace, accountId);
        expect(account.outboundInitiation).toBe(false);
        expect(account.constraints).toMatchObject({
          messagingWindowOpen: true,
          contactLookup: [],
        });
        const open = await capabilities(workspace, accountId, conversationId);
        expect(open.constraints).toMatchObject({
          messagingWindowOpen: true,
          messagingWindowMode: "standard",
          humanAgentTag: false,
        });
        expect(open.reactions).toBe(true);
        expect(open.reactionEmojis).toEqual([HEART]);
        expect(
          open.messageTypes.filter((t) => t.enabled).map((t) => t.type),
        ).toEqual(["text", "image", "video", "audio"]);

        // A send queued while open, dispatched after the window closed, is
        // stopped by the transport: nothing reaches Meta.
        expect(
          (await send(workspace, conversationId, "queued", { content: "soon" }))
            .status,
        ).toBe(202);
        await ageInbound(workspace, 25);
        await drainOutbound();
        expect(meta.sends).toEqual([]);
        expect(await intentOf(workspace, "queued")).toMatchObject({
          intent_status: "failed",
          last_error_code: "instagram_window_closed",
          message_status: "failed",
        });

        const closed = await capabilities(workspace, accountId, conversationId);
        expect(closed.constraints).toMatchObject({
          messagingWindowOpen: false,
          messagingWindowMode: "closed",
        });
        expect(closed.attachment.enabled).toBe(false);
        expect(closed.reactions).toBe(false);
        expect(closed.messageTypes.every((t) => !t.enabled)).toBe(true);
        const refused = await send(workspace, conversationId, "closed", {
          content: "hello again",
        });
        expect(refused.status).toBe(409);
        expect(
          await json<{ code: string; reason: string }>(refused),
        ).toMatchObject({
          code: "MESSAGING_WINDOW_CLOSED",
          reason: "instagram_window_closed",
        });
        // The customer writing again reopens it.
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_back", text: "still there?" },
          }),
        );
        expect(
          (await capabilities(workspace, accountId, conversationId)).constraints
            .messagingWindowOpen,
        ).toBe(true);
        expect(
          (
            await send(workspace, conversationId, "reopened", {
              content: "yes",
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(1);
      });
    },
  );

  integration(
    "the HUMAN_AGENT tag extends the window to 7 days only when opted in",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId, accountId } = await connect(workspace, {
          humanAgent: "true",
        });
        expect(
          (
            await workspace.tenantDb
              .selectFrom("channel_accounts")
              .select("provider_metadata")
              .where("id", "=", accountId)
              .executeTakeFirstOrThrow()
          ).provider_metadata,
        ).toMatchObject({ humanAgent: true });
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        await ageInbound(workspace, 48);
        const late = await capabilities(workspace, accountId, conversationId);
        expect(late.constraints).toMatchObject({
          messagingWindowOpen: true,
          messagingWindowMode: "human_agent",
          humanAgentTag: true,
        });
        // Messages, yes; reactions are not covered by the tag.
        expect(late.reactions).toBe(false);
        expect(
          (await send(workspace, conversationId, "late", { content: "Sorry!" }))
            .status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends[0]?.body).toEqual({
          recipient: { id: customer },
          messaging_type: "MESSAGE_TAG",
          tag: "HUMAN_AGENT",
          message: { text: "Sorry!" },
        });
        // Past seven days even the tag does not help.
        await ageInbound(workspace, 8 * 24);
        expect(
          (await capabilities(workspace, accountId, conversationId)).constraints
            .messagingWindowOpen,
        ).toBe(false);
        expect(
          (await send(workspace, conversationId, "later", { content: "x" }))
            .status,
        ).toBe(409);
      });
    },
  );

  integration(
    "media is sent by a signed link, a caption first as text",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, igId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "send me the picture" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const uploaded = await uploadMedia(
          Buffer.from(PIXEL),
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
        expect(meta.sends).toHaveLength(2);
        expect(meta.sends[0]).toEqual({
          pageId,
          body: { recipient: { id: customer }, message: { text: "here" } },
        });
        const attachment = (
          meta.sends[1]?.body.message as {
            attachment: { type: string; payload: { url: string } };
          }
        ).attachment;
        expect(attachment.type).toBe("image");
        // A short-lived signed link to this workspace's own object.
        expect(attachment.payload.url).toContain(workspace.companyId);
        expect(attachment.payload.url).toContain("X-Amz-Signature=");
        expect(attachment.payload.url).not.toContain(TOKEN);
        // The stored message is the file, under the file's ID.
        expect(await intentOf(workspace, "image-1")).toMatchObject({
          intent_status: "confirmed",
          message_status: "sent",
          external_message_id: "m_OUT2",
          metadata: { instagramPartMessageIds: ["m_OUT1"] },
        });
        // Both echoes come back; neither becomes a message of its own.
        await deliver(
          igId,
          echoOf(igId, customer, { mid: "m_OUT1", text: "here" }),
          echoOf(igId, customer, {
            mid: "m_OUT2",
            attachments: [
              {
                type: "image",
                payload: { url: "https://scontent.cdninstagram.com/v/o.png" },
              },
            ],
          }),
        );
        expect(
          (await messages(workspace)).filter((m) => m.direction === "outbound"),
        ).toHaveLength(1);
        // A read receipt naming the caption finds the stored message.
        await deliver(
          igId,
          fromCustomer(igId, customer, { read: { mid: "m_OUT1" } }),
        );
        expect((await intentOf(workspace, "image-1")).message_status).toBe(
          "read",
        );

        // Instagram cannot take an arbitrary file through a Page.
        const pdf = await uploadMedia(
          Buffer.from("%PDF-1.4"),
          "application/pdf",
          workspace.companyId,
          "terms.pdf",
        );
        expect(
          (
            await send(workspace, conversationId, "pdf", {
              messageType: "document",
              mediaUrl: pdf.reference,
            })
          ).status,
        ).toBe(400);
        // A file whose format Instagram does not play fails with a name,
        // before Meta is contacted.
        const webp = await uploadMedia(
          Buffer.from("RIFFxxxxWEBP"),
          "image/webp",
          workspace.companyId,
          "sticker.webp",
        );
        expect(
          (
            await send(workspace, conversationId, "webp", {
              messageType: "image",
              mediaUrl: webp.reference,
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(2);
        expect(await intentOf(workspace, "webp")).toMatchObject({
          intent_status: "failed",
          last_error_code: "instagram_media_format_unsupported",
        });
      });
    },
  );

  integration(
    "failures are named, and an unanswered send is settled by its echo",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const outcome = async (key: string) => {
          expect(
            (await send(workspace, conversationId, key, { content: key }))
              .status,
          ).toBe(202);
          await drainOutbound();
          return intentOf(workspace, key);
        };

        meta.nextSend = () =>
          Response.json(
            { error: { code: 100, error_subcode: 2534014, message: "x" } },
            { status: 400 },
          );
        expect(await outcome("blocked")).toMatchObject({
          intent_status: "failed",
          last_error_code: "instagram_recipient_unavailable",
          message_status: "failed",
        });
        // A restriction is not a throttle: failed once, never retried.
        meta.nextSend = () =>
          Response.json({ error: { code: 613 } }, { status: 400 });
        const restrictedAt = meta.sends.length;
        expect(await outcome("restricted")).toMatchObject({
          intent_status: "failed",
          last_error_code: "instagram_sending_restricted",
          message_status: "failed",
        });
        await drainOutbound();
        expect(meta.sends).toHaveLength(restrictedAt + 1);

        // No answer at all: it may have been delivered, so it is neither
        // failed nor sent again.
        meta.nextSend = () => {
          throw new Error("socket hang up");
        };
        const lost = await outcome("lost");
        expect(lost).toMatchObject({
          intent_status: "uncertain",
          last_error_code: "instagram_send_outcome_unknown",
          message_status: "pending",
          metadata: { error: "send_outcome_unknown" },
        });
        const sendsBefore = meta.sends.length;
        await drainOutbound();
        expect(meta.sends).toHaveLength(sendsBefore);

        // Its echo proves it went out, and names it.
        const echo = echoOf(igId, customer, {
          mid: "m_recovered",
          text: "lost",
        });
        await deliver(igId, echo);
        await deliver(igId, echo);
        const settled = await intentOf(workspace, "lost");
        expect(settled).toMatchObject({
          intent_status: "confirmed",
          message_status: "sent",
          external_message_id: "m_recovered",
        });
        expect(
          (settled.metadata as Record<string, unknown>).error,
        ).toBeUndefined();
        expect(
          (await messages(workspace)).filter((m) => m.content === "lost"),
        ).toHaveLength(1);
        // A read receipt now finds it.
        await deliver(
          igId,
          fromCustomer(igId, customer, { read: { mid: "m_recovered" } }),
        );
        expect((await intentOf(workspace, "lost")).message_status).toBe("read");

        // The echo lands while the request is still waiting to give up:
        // it is held until the send has an outcome, then settles it.
        meta.nextSend = async () => {
          await deliver(
            igId,
            echoOf(igId, customer, { mid: "m_in_time", text: "in time" }),
          );
          throw new Error("socket hang up");
        };
        expect((await outcome("in time")).intent_status).toBe("uncertain");
        await ageFollowUps(workspace, 2_000);
        await settleInstagramBackgroundWork();
        expect(await intentOf(workspace, "in time")).toMatchObject({
          intent_status: "confirmed",
          message_status: "sent",
          external_message_id: "m_in_time",
        });
        expect(
          (await messages(workspace)).filter((m) => m.content === "in time"),
        ).toHaveLength(1);

        // A message typed in the app with the words of a send that already
        // has its ID is a message of its own.
        meta.nextSend = () =>
          Response.json({ recipient_id: "1", message_id: "m_answered" });
        expect((await outcome("twice")).external_message_id).toBe("m_answered");
        await deliver(
          igId,
          echoOf(igId, customer, { mid: "m_typed_later", text: "twice" }),
        );
        expect(
          (await messages(workspace))
            .filter((m) => m.content === "twice")
            .map((m) => m.external_message_id)
            .sort(),
        ).toEqual(["m_answered", "m_typed_later"]);
      });
    },
  );

  integration(
    "a dead token flags the account, and a new token keeps the history",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, igId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const account = () =>
          workspace.tenantDb
            .selectFrom("channel_accounts")
            .select(["status", "provider_status"])
            .where("id", "=", accountId)
            .executeTakeFirst();
        meta.nextSend = () =>
          Response.json({ error: { code: 190 } }, { status: 401 });
        expect(
          (
            await send(workspace, conversationId, "revoked", {
              content: "reply",
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(await intentOf(workspace, "revoked")).toMatchObject({
          intent_status: "failed",
          last_error_code: "instagram_token_invalid",
        });
        expect(await account()).toEqual({
          status: "error",
          provider_status: "instagram_token_invalid",
        });
        // Connecting the same account again with a new token repairs it in
        // place: same account, same conversation, same messages.
        const replacement = await connectRequest(workspace, pageId, {
          accessToken: `${TOKEN}_replacement`,
        });
        expect(replacement.status).toBe(201);
        expect(await json(replacement)).toMatchObject({
          data: { id: accountId, status: "connected" },
        });
        expect(await conversationOf(workspace)).toBe(conversationId);
        expect(await messages(workspace)).toHaveLength(2);

        // A token error that comes back for the old token, after it was
        // replaced, does not switch the repaired account off.
        let replaced = false;
        meta.nextSend = async () => {
          const pause = await app.request(
            `/api/channel-accounts/${accountId}/disconnect`,
            { method: "POST", headers: workspace.headers },
          );
          const again = await connectRequest(workspace, pageId, {
            accessToken: `${TOKEN}_second`,
          });
          replaced = pause.status === 200 && again.status === 201;
          return Response.json({ error: { code: 190 } }, { status: 401 });
        };
        expect(
          (await send(workspace, conversationId, "late", { content: "x" }))
            .status,
        ).toBe(202);
        await drainOutbound();
        expect(replaced).toBe(true);
        expect(await account()).toEqual({
          status: "connected",
          provider_status: null,
        });
      });
    },
  );

  integration(
    "the account reacts with a heart; nobody can be written to first",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, igId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          igId,
          fromCustomer(igId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const inbound = (await messages(workspace))[0]!;
        const react = (emoji: string) =>
          app.request(`/api/messages/${inbound.id}/reaction`, {
            method: "POST",
            headers: workspace.headers,
            body: JSON.stringify({ emoji }),
          });
        // Any other emoji is refused before it is shown as applied.
        expect((await react("\uD83D\uDC4D")).status).toBe(400);
        expect((await react(HEART)).status).toBe(200);
        await drainOutbound();
        expect(meta.sends).toEqual([
          {
            pageId,
            body: {
              recipient: { id: customer },
              sender_action: "react",
              payload: { message_id: "m_in", reaction: "love" },
            },
          },
        ]);
        expect(
          (
            await workspace.tenantDb
              .selectFrom("outbound_message_intents")
              .select("status")
              .where("operation", "=", "action:reaction")
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe("confirmed");

        // Opening the conversation shows the person their message was seen.
        const conversationId = await conversationOf(workspace);
        const read = await app.request(
          `/api/conversations/${conversationId}/read`,
          { method: "POST", headers: workspace.headers },
        );
        expect(read.status).toBe(200);
        await drainOutbound();
        const seen = meta.sends.filter(
          (sent) => sent.body.sender_action === "mark_seen",
        );
        // The hook that queues a read receipt ships with the WhatsApp
        // Business branch. Where it is present, exactly one is sent.
        expect(seen).toHaveLength(readReceiptHookPresent ? 1 : 0);
        for (const action of seen) {
          expect(action.pageId).toBe(pageId);
          expect(action.body.recipient).toEqual({ id: customer });
        }

        // "Add contact" is refused: the person has to write first.
        for (const lookup of [
          { kind: "handle", value: "ada.l" },
          { kind: "phone", value: "+14155550123" },
        ]) {
          const response = await app.request(
            `/api/channel-accounts/${accountId}/contacts`,
            {
              method: "POST",
              headers: workspace.headers,
              body: JSON.stringify(lookup),
            },
          );
          expect(response.status).toBe(400);
        }
        expect(
          await workspace.tenantDb
            .selectFrom("conversations")
            .select("id")
            .execute(),
        ).toHaveLength(1);
      });
    },
  );

  integration(
    "a customer's profile picture is fetched from Meta's CDN",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { igId } = await connect(workspace);
        const withPicture = newCustomer("Ada Lovelace", "ada.l");
        meta.profiles.set(withPicture, {
          name: "Ada Lovelace",
          username: "ada.l",
          picture: "https://scontent.cdninstagram.com/v/profile/1.jpg",
        });
        const offHost = newCustomer("Eve Elsewhere", "eve.e");
        meta.profiles.set(offHost, {
          name: "Eve Elsewhere",
          username: "eve.e",
          picture: "https://attacker.example.com/p.jpg",
        });
        for (const [index, igsid] of [withPicture, offHost].entries()) {
          await deliver(
            igId,
            fromCustomer(igId, igsid, {
              message: { mid: `m_av${index}`, text: "hi" },
            }),
          );
        }
        // Other workspaces of this database may have avatars due as well.
        for (let pass = 0; pass < 50; pass += 1) {
          const pending = await workspace.tenantDb
            .selectFrom("contact_endpoints")
            .select("id")
            .where("avatar_fetched_at", "is", null)
            .execute();
          if (pending.length === 0) break;
          if ((await dispatchNextEndpointAvatar()) === 0) break;
        }
        const endpoints = await workspace.tenantDb
          .selectFrom("contact_endpoints")
          .select(["external_id", "avatar_url", "avatar_fetched_at"])
          .execute();
        const byId = new Map(endpoints.map((row) => [row.external_id, row]));
        expect(byId.get(withPicture)?.avatar_url).toContain(
          workspace.companyId,
        );
        expect(byId.get(offHost)?.avatar_fetched_at).toBeTruthy();
        expect(byId.get(offHost)?.avatar_url).toBeNull();
        expect(
          meta.mediaRequests.every(
            (request) =>
              request.url.startsWith("https://scontent.cdninstagram.com/") &&
              !request.token,
          ),
        ).toBe(true);
      });
    },
  );
});
