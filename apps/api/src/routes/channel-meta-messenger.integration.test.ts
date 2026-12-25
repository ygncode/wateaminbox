import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { MessengerAdapter } from "@wateaminbox/adapter-meta";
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
const { dispatchMessengerFollowUp } = await import(
  "../channel-spine/providers/meta/messenger.js"
);
const { uploadMedia } = await import("../lib/storage.js");
const { applyNormalizedChannelEvent, reserveNormalizedChannelEvents } =
  await import("../channel-spine/application/event-processor.js");
// Not a static path: the module exists only once the WhatsApp Business
// branch is merged, and this file must load either way.
const readReceiptModule = "../services/channel-read-receipt.service.js";
const readReceiptHookPresent = await import(readReceiptModule).then(
  () => true,
  () => false,
);

/**
 * Facebook Messenger, end to end through the routes: the real Graph client,
 * adapter, webhook, dispatcher and queues against a stand-in for Meta at the
 * network edge. Nothing here is a real credential.
 */
const TOKEN = "EAAmessengerintegrationtokenintegration1";
const PIXEL = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

interface Sent {
  pageId: string;
  /** The JSON body, or the form's fields for an upload. */
  body: Record<string, unknown>;
  upload: boolean;
}

interface FakeMeta {
  pages: Map<string, { name: string; username?: string }>;
  /** Which Page the token speaks for; null answers `me` like a user token. */
  tokenPage: string | null;
  tokenAppId: string;
  tokenValid: boolean;
  tokenScopes: string[];
  tokenExpiresAt: number;
  subscribed: Map<string, string>;
  failSubscribe: boolean;
  beforeSubscribe: (() => Promise<void>) | null;
  profiles: Map<string, { first: string; last: string; picture?: string }>;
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
  failSubscribe: false,
  beforeSubscribe: null,
  profiles: new Map(),
  sends: [],
  nextSend: null,
  mediaRequests: [],
};

function formBody(form: FormData): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [name, value] of form.entries()) {
    if (typeof value !== "string") {
      const file = value as File;
      body[name] = { name: file.name, type: file.type, size: file.size };
      continue;
    }
    try {
      body[name] = JSON.parse(value) as unknown;
    } catch {
      body[name] = value;
    }
  }
  return body;
}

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
      ? Response.json({ id: meta.tokenPage, ...page })
      : Response.json({ id: "10000000000000001", name: "A Person" });
  }
  const [id, edge] = call.path.split("/");
  if (!id) return undefined;
  if (edge === "subscribed_apps") {
    if (call.method === "DELETE") {
      meta.subscribed.delete(id);
      return Response.json({ success: true });
    }
    if (meta.failSubscribe) {
      return Response.json(
        { error: { code: 200, message: "Permissions error" } },
        { status: 403 },
      );
    }
    await meta.beforeSubscribe?.();
    meta.subscribed.set(id, call.query.get("subscribed_fields") ?? "");
    return Response.json({ success: true });
  }
  if (edge === "messages") {
    const upload = call.body instanceof FormData;
    const sent: Sent = {
      pageId: id,
      body: upload
        ? formBody(call.body as FormData)
        : (call.body as Record<string, unknown>),
      upload,
    };
    meta.sends.push(sent);
    if (sent.body.sender_action) {
      return Response.json({ recipient_id: "1" });
    }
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
    const profile = meta.profiles.get(id);
    if (!profile) {
      return Response.json(
        { error: { code: 100, error_subcode: 2018218, message: "No profile" } },
        { status: 400 },
      );
    }
    return Response.json({
      id,
      first_name: profile.first,
      last_name: profile.last,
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
  meta.tokenScopes = ["pages_messaging", "pages_manage_metadata"];
  meta.tokenExpiresAt = 0;
  meta.subscribed.clear();
  meta.failSubscribe = false;
  meta.beforeSubscribe = null;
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
/** A Page nobody else in this database has bound, which the token is for. */
function newPage(name = "Acme Support"): string {
  const id = uniqueId("1045");
  meta.pages.set(id, { name, username: "acmesupport" });
  meta.tokenPage = id;
  return id;
}
function newCustomer(first = "Ada", last = "Lovelace"): string {
  const id = uniqueId("6543");
  meta.profiles.set(id, { first, last });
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
  return app.request("/api/channel-accounts/meta/messenger", {
    method: "POST",
    headers: workspace.headers,
    body: JSON.stringify({ pageId, accessToken: TOKEN, ...extra }),
  });
}

async function connect(
  workspace: MetaTestWorkspace,
  extra: Record<string, unknown> = {},
): Promise<{ pageId: string; accountId: string }> {
  const pageId = newPage();
  const response = await connectRequest(workspace, pageId, extra);
  expect(response.status).toBe(201);
  const { data } = await json<{ data: { id: string } }>(response);
  return { pageId, accountId: data.id };
}

function pageDelivery(pageId: string, ...messaging: unknown[]) {
  return {
    object: "page",
    entry: [{ id: pageId, time: Date.now(), messaging }],
  };
}

function fromCustomer(
  pageId: string,
  psid: string,
  extra: Record<string, unknown>,
  timestamp = Date.now(),
) {
  return {
    sender: { id: psid },
    recipient: { id: pageId },
    timestamp,
    ...extra,
  };
}

function echoOf(
  pageId: string,
  psid: string,
  message: Record<string, unknown>,
  timestamp = Date.now(),
) {
  return {
    sender: { id: pageId },
    recipient: { id: psid },
    timestamp,
    message: {
      is_echo: true,
      app_id:
        typeof message.metadata === "string"
          ? META_TEST_APP.appId
          : 263902037430900,
      ...message,
    },
  };
}

/** Run the same durable inbox poller production uses, without starting timers. */
async function drainMessengerFollowUp(): Promise<void> {
  for (let pass = 0; pass < 30; pass += 1) {
    if (!(await dispatchMessengerFollowUp()).worked) return;
  }
  throw new Error("Messenger inbox did not drain");
}

/** Deliver a webhook, then process due follow-ups independently of the ACK. */
async function deliver(pageId: string, ...messaging: unknown[]) {
  const response = await postMetaWebhook(
    loaded,
    pageDelivery(pageId, ...messaging),
  );
  await drainMessengerFollowUp();
  return response;
}

async function drainOutbound(): Promise<void> {
  while ((await dispatchNextChannelOutbound()) > 0) {
    // Drain this workspace's intents.
  }
  await drainMessengerFollowUp();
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
      "metadata",
      "provider_metadata",
      "quoted_message_id",
    ])
    .orderBy("timestamp")
    .orderBy("created_at")
    .execute();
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

describe("Messenger: connecting a Page", () => {
  integration(
    "validates the token, subscribes the Page and lists the account",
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
              entry.provider === "meta_cloud" && entry.channel === "messenger",
          ),
        ).toMatchObject({ available: true });

        const pageId = newPage("Acme Support");
        const response = await connectRequest(workspace, pageId);
        expect(response.status).toBe(201);
        const { data } = await json<{
          data: Record<string, unknown> & { id: string };
        }>(response);
        expect(data).toMatchObject({
          channel: "messenger",
          provider: "meta_cloud",
          displayName: "Acme Support",
          externalAccountId: pageId,
          username: "acmesupport",
          status: "connected",
        });
        expect(JSON.stringify(data)).not.toContain(TOKEN);
        // Exactly the fields this channel reads.
        expect(meta.subscribed.get(pageId)?.split(",").sort()).toEqual([
          "message_deliveries",
          "message_echoes",
          "message_reactions",
          "message_reads",
          "messages",
          "messaging_postbacks",
          "messaging_referrals",
        ]);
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
          channel: "messenger",
          provider: "meta_cloud",
          status: "connected",
          external_scope_id: "meta:messenger",
          external_account_id: pageId,
          capabilities_revision: "messenger:v1",
        });
        // Human Agent is opt-in: off unless asked for.
        expect(account.provider_metadata).toMatchObject({ humanAgent: false });
        expect(JSON.stringify(account.provider_metadata)).not.toContain(TOKEN);
        const credential = await workspace.tenantDb
          .selectFrom("channel_account_credentials")
          .selectAll()
          .where("channel_account_id", "=", data.id)
          .executeTakeFirstOrThrow();
        expect(JSON.stringify(credential)).not.toContain(TOKEN);
        const binding = await db
          .selectFrom("channel_external_bindings")
          .select(["channel", "state", "subscription_key"])
          .where("channel_account_id", "=", data.id)
          .executeTakeFirstOrThrow();
        expect(binding).toMatchObject({
          channel: "messenger",
          state: "active",
          subscription_key: null,
        });

        // The same Page twice, here or in another workspace, is refused.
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
      const refused = async (pageId: string) => {
        const response = await connectRequest(workspace, pageId);
        return {
          status: response.status,
          ...(await json<{ code?: string; error?: string }>(response)),
        };
      };
      const pageId = newPage();

      meta.tokenAppId = "9999999999999999";
      expect(await refused(pageId)).toMatchObject({
        status: 400,
        code: "META_TOKEN_WRONG_APP",
      });
      meta.tokenAppId = META_TEST_APP.appId;

      meta.tokenValid = false;
      expect(await refused(pageId)).toMatchObject({
        status: 400,
        code: "META_TOKEN_INVALID",
      });
      meta.tokenValid = true;

      meta.tokenScopes = ["pages_show_list", "pages_messaging"];
      const missing = await refused(pageId);
      expect(missing).toMatchObject({
        status: 400,
        code: "MESSENGER_PERMISSION_MISSING",
      });
      expect(missing.error).toContain("pages_manage_metadata");
      meta.tokenScopes = ["pages_messaging", "pages_manage_metadata"];

      // A short-lived token would go quiet within the hour.
      meta.tokenExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      expect(await refused(pageId)).toMatchObject({
        status: 400,
        code: "MESSENGER_TOKEN_SHORT_LIVED",
      });
      meta.tokenExpiresAt = 0;

      // A user token, or the token of another Page.
      meta.tokenPage = null;
      expect(await refused(pageId)).toMatchObject({
        status: 400,
        code: "MESSENGER_TOKEN_NOT_FOR_PAGE",
      });
      const otherPage = uniqueId("1045");
      meta.pages.set(otherPage, { name: "Another Page" });
      meta.tokenPage = otherPage;
      expect(await refused(pageId)).toMatchObject({
        status: 400,
        code: "MESSENGER_TOKEN_NOT_FOR_PAGE",
      });

      expect(
        (
          await app.request("/api/channel-accounts/meta/messenger", {
            method: "POST",
            headers: workspace.headers,
            body: JSON.stringify({ pageId: "acme", accessToken: TOKEN }),
          })
        ).status,
      ).toBe(400);
      // Nothing was created, bound or subscribed along the way.
      expect(
        await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select("id")
          .execute(),
      ).toEqual([]);
      expect(meta.subscribed.size).toBe(0);
      expect(
        await db
          .selectFrom("channel_external_bindings")
          .select("id")
          .where("company_id", "=", workspace.companyId)
          .execute(),
      ).toEqual([]);
    });
  });

  integration(
    "a refused subscription leaves an account that receives nothing",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const pageId = newPage();
        meta.failSubscribe = true;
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
              pageId,
              fromCustomer(pageId, customer, {
                message: { mid: "m_early", text: "anyone?" },
              }),
            )
          ).status,
        ).toBe(200);
        expect(await messages(workspace)).toEqual([]);

        // Fixed at Meta: reconnecting brings it to life.
        meta.failSubscribe = false;
        expect(
          (
            await app.request(`/api/channel-accounts/${account.id}/resume`, {
              method: "POST",
              headers: workspace.headers,
            })
          ).status,
        ).toBe(200);
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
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
    "a successful disconnect is not undone by a late subscribe",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const pageId = newPage();
        const entering = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        meta.beforeSubscribe = async () => {
          entering.resolve();
          await release.promise;
        };
        const connecting = connectRequest(workspace, pageId);
        const disconnected = await (async () => {
          try {
            await Promise.race([
              entering.promise,
              connecting.then(() => {
                throw new Error("connect did not enter the subscription hook");
              }),
            ]);
            const account = await workspace.tenantDb
              .selectFrom("channel_accounts")
              .select("id")
              .where("external_account_id", "=", pageId)
              .executeTakeFirstOrThrow();
            const pause = app.request(
              `/api/channel-accounts/${account.id}/disconnect`,
              {
                method: "POST",
                headers: workspace.headers,
              },
            );
            // Give pause a chance to finish first. A serialized implementation
            // will wait on the same asset lock instead.
            await Promise.race([pause, Bun.sleep(150)]);
            release.resolve();
            return await pause;
          } finally {
            release.resolve();
          }
        })();
        expect([201, 409]).toContain((await connecting).status);
        expect(disconnected.status).toBe(200);
        expect(meta.subscribed.has(pageId)).toBe(false);
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("status")
            .where("external_account_id", "=", pageId)
            .executeTakeFirst(),
        ).toEqual({ status: "disabled" });
        expect(
          await db
            .selectFrom("channel_external_bindings")
            .select("state")
            .where("company_id", "=", workspace.companyId)
            .executeTakeFirst(),
        ).toEqual({ state: "paused" });
      });
    },
  );

  integration(
    "pause stops delivery, removal unsubscribes and erases the token",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId } = await connect(workspace);
        const customer = newCustomer();
        const text = (mid: string, body: string) =>
          deliver(
            pageId,
            fromCustomer(pageId, customer, { message: { mid, text: body } }),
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
        // The Page is free to be connected again, anywhere.
        await withMetaWorkspace(loaded, {}, async (other) => {
          expect((await connectRequest(other, pageId)).status).toBe(201);
        });
      });
    },
  );
});

describe("Messenger: receiving", () => {
  integration(
    "a message opens a conversation with a named customer, once",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer("Ada", "Lovelace");
        const item = fromCustomer(pageId, customer, {
          message: { mid: "m_first", text: "Do you deliver?" },
        });
        expect((await deliver(pageId, item)).status).toBe(200);
        // Meta redelivers.
        expect((await deliver(pageId, item)).status).toBe(200);
        expect(await dispatchNextEndpointAvatar()).toBe(1);

        const stored = await messages(workspace);
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          content: "Do you deliver?",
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
          .select(["push_name", "display_name"])
          .where("id", "=", conversation.legacy_contact_id!)
          .executeTakeFirstOrThrow();
        expect(contact).toMatchObject({
          push_name: "Ada Lovelace",
          display_name: "Ada Lovelace",
        });
        const endpoint = await workspace.tenantDb
          .selectFrom("contact_endpoints")
          .select(["external_id", "identity_scope", "display_name"])
          .executeTakeFirstOrThrow();
        expect(endpoint).toMatchObject({
          external_id: customer,
          identity_scope: "messenger-user",
          display_name: "Ada Lovelace",
        });
        const state = await workspace.tenantDb
          .selectFrom("conversation_states")
          .select(["unread_count", "last_message_preview"])
          .executeTakeFirstOrThrow();
        expect(state).toMatchObject({
          unread_count: 1,
          last_message_preview: "Do you deliver?",
        });

        // A later profile refresh fills the next message's name and does
        // not overwrite the customer record's chosen name.
        const lookups = () =>
          graph.calls.filter((call) => call.path === customer).length;
        const before = lookups();
        await workspace.tenantDb
          .updateTable("contacts")
          .set({ push_name: "Countess" })
          .where("id", "=", conversation.legacy_contact_id!)
          .execute();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_second", text: "Hello?" },
          }),
        );
        expect(lookups()).toBe(before);
        await workspace.tenantDb
          .updateTable("contact_endpoints")
          .set({ avatar_fetched_at: null })
          .execute();
        expect(await dispatchNextEndpointAvatar()).toBe(1);
        expect((await messages(workspace))[1]?.sender_name).toBe(
          "Ada Lovelace",
        );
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
        const { pageId } = await connect(workspace);
        const anonymous = uniqueId("6543");
        await deliver(
          pageId,
          fromCustomer(pageId, anonymous, {
            message: { mid: "m_anon", text: "hi" },
          }),
        );
        const stored = await messages(workspace);
        expect(stored).toHaveLength(1);
        expect(stored[0]?.sender_name).toBeNull();
      });
    },
  );

  integration(
    "every inbound kind is stored in a form the inbox can show",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        let tick = Date.now() - 60_000;
        const receive = (extra: Record<string, unknown>) =>
          deliver(
            pageId,
            fromCustomer(pageId, customer, extra, (tick += 1000)),
          );

        await receive({ message: { mid: "m_1", text: "first" } });
        await receive({
          message: {
            mid: "m_2",
            text: "Yes",
            quick_reply: { payload: "CONFIRM" },
            reply_to: { mid: "m_1" },
          },
        });
        await receive({
          postback: { mid: "m_3", title: "Track order", payload: "TRACK" },
        });
        await receive({
          message: {
            mid: "m_4",
            attachments: [
              {
                type: "location",
                title: "Shop",
                payload: { coordinates: { lat: 16.8, long: 96.15 } },
              },
            ],
          },
        });
        await receive({
          message: {
            mid: "m_5",
            text: "look",
            attachments: [
              {
                type: "fallback",
                title: "Menu",
                url: "https://example.com/menu",
              },
            ],
          },
        });
        await receive({
          message: {
            mid: "m_6",
            attachments: [{ type: "hologram", payload: {} }],
          },
        });
        await receive({
          referral: { source: "SHORTLINK", type: "OPEN_THREAD", ref: "spring" },
        });

        const stored = await messages(workspace);
        expect(
          stored.map((m) => [m.direction, m.normalized_type, m.content]),
        ).toEqual([
          ["inbound", "text", "first"],
          ["inbound", "text", "Yes"],
          ["inbound", "text", "Track order"],
          [
            "inbound",
            "location",
            "Shop\nhttps://maps.google.com/?q=16.8,96.15",
          ],
          ["inbound", "text", "look\nMenu\nhttps://example.com/menu"],
          [
            "inbound",
            "text",
            "[Unsupported Messenger message (hologram). Open the Page inbox to see it.]",
          ],
          ["system", "system", "[Came from an m.me link - ref: spring]"],
        ]);
        expect(stored[1]).toMatchObject({
          quoted_message_id: "m_1",
          provider_metadata: { quickReplyPayload: "CONFIRM" },
        });
        expect(stored[2]?.provider_metadata).toMatchObject({
          postback: true,
          postbackPayload: "TRACK",
        });
        // A referral is context: it is not an unread customer message.
        expect(
          (
            await workspace.tenantDb
              .selectFrom("conversation_states")
              .select("unread_count")
              .executeTakeFirstOrThrow()
          ).unread_count,
        ).toBe(6);
      });
    },
  );

  integration(
    "malformed Unicode does not poison a signed delivery or its redelivery",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        const almostFull = "a".repeat(8191);
        const almostFullTitle = "b".repeat(511);
        const limit = fromCustomer(pageId, customer, {
          message: {
            mid: "m_limit",
            text: `${almostFull}🪴!`,
          },
        });
        const nul = fromCustomer(pageId, customer, {
          message: {
            mid: "m_\u0000clean\uD800",
            text: "hello\u0000 there\uDFFF",
            quick_reply: { payload: "Y\u0000ES\uD800" },
            attachments: [
              {
                type: "fallback",
                title: `${almostFullTitle}🪴`,
                url: "https://example.com/menu",
              },
            ],
          },
        });
        const other = fromCustomer(pageId, customer, {
          message: { mid: "m_other", text: "kept" },
        });
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect((await deliver(pageId, limit, nul, other)).status).toBe(200);
        }
        const stored = await messages(workspace);
        expect(stored).toHaveLength(3);
        expect(
          stored.find((row) => row.external_message_id === "m_limit")?.content,
        ).toBe(almostFull);
        expect(
          stored.find((row) => row.external_message_id === "m_clean�"),
        ).toMatchObject({
          content: `hello there�\n${almostFullTitle}\nhttps://example.com/menu`,
          provider_metadata: { quickReplyPayload: "YES�" },
        });
        expect(
          stored.find((row) => row.external_message_id === "m_other")?.content,
        ).toBe("kept");
      });
    },
  );

  integration(
    "attachments are fetched from Meta's CDN without the token",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        const good = "https://scontent.xx.fbcdn.net/v/t1/photo.png?oh=1";
        const second = "https://scontent.xx.fbcdn.net/v/t1/second.png?oh=2";
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: {
              mid: "m_img",
              text: "two pictures",
              attachments: [
                { type: "image", payload: { url: good } },
                { type: "image", payload: { url: second } },
              ],
            },
          }),
          fromCustomer(pageId, customer, {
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
          fromCustomer(pageId, customer, {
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
        // Only Meta's hosts were contacted, and never with the Page token.
        expect(meta.mediaRequests.map((request) => request.url).sort()).toEqual(
          [good, second, "https://cdn.fbsbx.com/v/gone/report.pdf"].sort(),
        );
        expect(meta.mediaRequests.every((request) => !request.token)).toBe(
          true,
        );
        // The caption stays with the first picture only.
        const stored = await messages(workspace);
        expect(
          stored
            .filter((m) => m.external_message_id?.startsWith("m_img"))
            .map((m) => m.content),
        ).toEqual(["two pictures", ""]);
      });
    },
  );

  integration(
    "reactions are added and taken back on the stored message",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_r", text: "nice" },
          }),
        );
        const reactions = () =>
          workspace.tenantDb
            .selectFrom("message_reactions")
            .select(["emoji", "reactor_jid"])
            .execute();
        const stamp = Date.now();
        const react = fromCustomer(
          pageId,
          customer,
          {
            reaction: {
              mid: "m_r",
              action: "react",
              emoji: "❤",
              reaction: "love",
            },
          },
          stamp,
        );
        await deliver(pageId, react);
        await deliver(pageId, react);
        expect(await reactions()).toEqual([
          { emoji: "❤", reactor_jid: customer },
        ]);
        await deliver(
          pageId,
          fromCustomer(
            pageId,
            customer,
            { reaction: { mid: "m_r", action: "react", emoji: "👍" } },
            stamp + 1000,
          ),
        );
        expect((await reactions()).map((r) => r.emoji)).toEqual(["👍"]);
        await deliver(
          pageId,
          fromCustomer(
            pageId,
            customer,
            { reaction: { mid: "m_r", action: "unreact" } },
            stamp + 2000,
          ),
        );
        expect(await reactions()).toEqual([]);
      });
    },
  );

  integration(
    "a delivery for another workspace's Page never crosses over",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        const mine = await connect(first);
        await withMetaWorkspace(loaded, {}, async (second) => {
          const theirs = await connect(second);
          const customer = newCustomer();
          // One signed delivery carrying both Pages, as Meta batches them.
          const response = await postMetaWebhook(loaded, {
            object: "page",
            entry: [
              {
                id: mine.pageId,
                time: Date.now(),
                messaging: [
                  fromCustomer(mine.pageId, customer, {
                    message: { mid: "m_mine", text: "for the first" },
                  }),
                ],
              },
              {
                id: theirs.pageId,
                time: Date.now(),
                messaging: [
                  fromCustomer(theirs.pageId, customer, {
                    message: { mid: "m_theirs", text: "for the second" },
                  }),
                ],
              },
              {
                id: "999999999999999",
                time: Date.now(),
                messaging: [
                  fromCustomer("999999999999999", customer, {
                    message: { mid: "m_nobody", text: "for nobody" },
                  }),
                ],
              },
            ],
          });
          expect(response.status).toBe(200);
          await drainMessengerFollowUp();
          expect((await messages(first)).map((m) => m.content)).toEqual([
            "for the first",
          ]);
          expect((await messages(second)).map((m) => m.content)).toEqual([
            "for the second",
          ]);
        });
      });
    },
  );
});

describe("Messenger: sending", () => {
  integration(
    "a reply is sent once and its echo does not duplicate it",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "Do you deliver?" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        const inboundId = (await messages(workspace))[0]!.id;

        const reply = () =>
          send(workspace, conversationId, "reply-1", {
            content: "Yes, until 8pm.",
            replyToMessageId: inboundId,
          });
        expect((await reply()).status).toBe(202);
        // A double click, or a client retry, is the same message.
        expect((await reply()).status).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(1);
        const intent = await workspace.tenantDb
          .selectFrom("outbound_message_intents")
          .select(["id", "status"])
          .where("operation", "=", "send")
          .executeTakeFirstOrThrow();
        expect(intent.status).toBe("confirmed");
        expect(meta.sends[0]).toMatchObject({
          pageId,
          upload: false,
          body: {
            recipient: { id: customer },
            messaging_type: "RESPONSE",
            reply_to: { mid: "m_in" },
            message: {
              text: "Yes, until 8pm.",
              metadata: `wateaminbox:${intent.id}`,
            },
          },
        });
        const sent = (await messages(workspace)).find(
          (m) => m.direction === "outbound",
        )!;
        expect(sent).toMatchObject({
          status: "sent",
          external_message_id: "m_OUT1",
          sent_by_user_id: workspace.userId,
        });

        // Meta echoes it back, more than once.
        const echo = echoOf(pageId, customer, {
          mid: "m_OUT1",
          text: "Yes, until 8pm.",
          app_id: Number(META_TEST_APP.appId),
          metadata: `wateaminbox:${intent.id}`,
        });
        expect((await deliver(pageId, echo)).status).toBe(200);
        expect((await deliver(pageId, echo)).status).toBe(200);
        const after = await messages(workspace);
        expect(after).toHaveLength(2);
        expect(after[1]).toMatchObject({
          id: sent.id,
          status: "sent",
          sent_by_user_id: workspace.userId,
        });
      });
    },
  );

  integration(
    "delivery and read receipts move sent messages forward, never back",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        for (const key of ["one", "two"]) {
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
        ]);

        // Named one by one.
        await deliver(
          pageId,
          fromCustomer(pageId, customer, { delivery: { mids: ["m_OUT1"] } }),
        );
        expect(await statuses()).toEqual([
          ["one", "delivered"],
          ["two", "sent"],
        ]);
        // A watermark covers everything sent up to it.
        const now = Date.now() + 1000;
        await deliver(
          pageId,
          fromCustomer(pageId, customer, { read: { watermark: now } }),
        );
        expect(await statuses()).toEqual([
          ["one", "read"],
          ["two", "read"],
        ]);
        // A late delivery receipt does not undo a read, and a repeated
        // watermark writes nothing new.
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            delivery: { mids: ["m_OUT2"], watermark: now },
          }),
          fromCustomer(pageId, customer, { read: { watermark: now } }),
        );
        expect(await statuses()).toEqual([
          ["one", "read"],
          ["two", "read"],
        ]);
        const events = await workspace.tenantDb
          .selectFrom("message_delivery_events")
          .select("status")
          .execute();
        expect(events.map((event) => event.status).sort()).toEqual([
          "delivered",
          "read",
          "read",
        ]);
        // The customer's own messages are never marked by a receipt.
        expect(
          (await messages(workspace)).find((m) => m.direction === "inbound")
            ?.status,
        ).toBe("delivered");
        // A watermark older than the messages covers none of them.
        await send(workspace, conversationId, "three", { content: "three" });
        await drainOutbound();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            read: { watermark: Date.now() - 60 * 60 * 1000 },
          }),
        );
        expect((await statuses()).at(-1)).toEqual(["three", "sent"]);
        // Unknown named messages get a bounded dependency wait, then a
        // terminal row, rather than retrying forever.
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            delivery: { mids: ["m_never_sent"] },
          }),
        );
        const missing = workspace.tenantDb
          .selectFrom("channel_event_inbox")
          .where("external_event_scope", "=", "messenger:follow-up:v1")
          .where("last_error_code", "=", "message_dependency_missing");
        expect(
          (await missing.select("status").executeTakeFirstOrThrow()).status,
        ).toBe("pending");
        await workspace.tenantDb
          .updateTable("channel_event_inbox")
          .set({
            received_at: new Date(Date.now() - 60 * 60_000),
            next_attempt_at: new Date(0),
          })
          .where("external_event_scope", "=", "messenger:follow-up:v1")
          .where("last_error_code", "=", "message_dependency_missing")
          .execute();
        await drainMessengerFollowUp();
        expect(
          (await missing.select("status").executeTakeFirstOrThrow()).status,
        ).toBe("quarantined");
      });
    },
  );

  integration(
    "a read watermark survives when the Page-inbox echo is still queued",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const timestamp = Date.now();
        const adapter = new MessengerAdapter({
          resolveAppSecret: () => META_TEST_APP.appSecret,
        });
        const echo = echoOf(
          pageId,
          customer,
          { mid: "m_deferred", text: "from Page inbox" },
          timestamp,
        );
        const events = adapter.normalizeDelivery(
          { externalAccountId: pageId, payload: { messaging: [echo] } },
          {
            companyId: workspace.companyId,
            channelAccountId: accountId,
            receivedAt: new Date(timestamp).toISOString(),
          },
        );
        // Simulate the shared ingress exhausting its inline apply budget.
        await reserveNormalizedChannelEvents(
          workspace.tenantDb,
          events,
          new Date(timestamp + 60_000),
        );
        await deliver(
          pageId,
          fromCustomer(pageId, customer, { read: { watermark: timestamp } }),
        );
        const inbox = workspace.tenantDb
          .selectFrom("channel_event_inbox")
          .select("status")
          .where("kind", "=", "messenger.receipt");
        expect((await inbox.executeTakeFirstOrThrow()).status).toBe("pending");
        for (const event of events)
          await applyNormalizedChannelEvent(workspace.tenantDb, event);
        await workspace.tenantDb
          .updateTable("channel_event_inbox")
          .set({ next_attempt_at: new Date(0) })
          .where("kind", "=", "messenger.receipt")
          .execute();
        await drainMessengerFollowUp();
        expect((await inbox.executeTakeFirstOrThrow()).status).toBe("applied");
        expect(
          (await messages(workspace)).find(
            (m) => m.external_message_id === "m_deferred",
          )?.status,
        ).toBe("read");
      });
    },
  );

  integration(
    "a message sent from the Page's own inbox appears as outbound",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const human = echoOf(pageId, customer, {
          mid: "m_page_inbox",
          text: "Answered from Meta Business Suite",
        });
        await deliver(pageId, human);
        await deliver(pageId, human);
        const stored = await messages(workspace);
        expect(stored).toHaveLength(2);
        expect(stored[1]).toMatchObject({
          direction: "outbound",
          status: "sent",
          content: "Answered from Meta Business Suite",
          external_message_id: "m_page_inbox",
          sent_by_user_id: null,
          provider_metadata: { echo: true },
        });
        // An outbound message raises no unread count and is not a customer.
        expect(
          (
            await workspace.tenantDb
              .selectFrom("conversation_states")
              .select("unread_count")
              .executeTakeFirstOrThrow()
          ).unread_count,
        ).toBe(1);
        expect(
          await workspace.tenantDb
            .selectFrom("contact_endpoints")
            .select("external_id")
            .execute(),
        ).toEqual([{ external_id: customer }]);
        // And it does not open the reply window: only the customer does.
        await ageInbound(workspace, 30);
        const conversationId = await conversationOf(workspace);
        const refused = await send(workspace, conversationId, "late", {
          content: "too late",
        });
        expect(refused.status).toBe(409);

        // The Page writing first, to someone not seen here before, still
        // opens their conversation.
        const stranger = newCustomer("Grace", "Hopper");
        await deliver(
          pageId,
          echoOf(pageId, stranger, { mid: "m_first_out", text: "Welcome" }),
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
        const { pageId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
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
        expect(open.messageTypes.every((type) => type.enabled)).toBe(true);

        // Queued while open, dispatched after the window closed: the
        // transport refuses it without contacting Meta.
        expect(
          (await send(workspace, conversationId, "queued", { content: "soon" }))
            .status,
        ).toBe(202);
        await ageInbound(workspace, 25);
        await drainOutbound();
        expect(meta.sends).toHaveLength(0);
        const queued = await workspace.tenantDb
          .selectFrom("outbound_message_intents as intent")
          .innerJoin("messages as message", "message.id", "intent.message_id")
          .select([
            "intent.status as intent_status",
            "intent.last_error_code",
            "message.status as message_status",
          ])
          .where("intent.idempotency_key", "=", "queued")
          .executeTakeFirstOrThrow();
        expect(queued).toMatchObject({
          intent_status: "failed",
          last_error_code: "messenger_window_closed",
          message_status: "failed",
        });

        const closed = await capabilities(workspace, accountId, conversationId);
        expect(closed.constraints).toMatchObject({
          messagingWindowOpen: false,
          messagingWindowMode: "closed",
        });
        expect(closed.attachment.enabled).toBe(false);
        expect(
          closed.messageTypes.every(
            (type) =>
              !type.enabled &&
              type.unavailableReasonCode === "messenger_window_closed",
          ),
        ).toBe(true);
        const refused = await send(workspace, conversationId, "late", {
          content: "too late",
        });
        expect(refused.status).toBe(409);
        expect(
          await json<{ code: string; reason: string }>(refused),
        ).toMatchObject({
          code: "MESSAGING_WINDOW_CLOSED",
          reason: "messenger_window_closed",
        });
        expect(meta.sends).toHaveLength(0);

        // The customer writes again: the window is open again.
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_again", text: "still there?" },
          }),
        );
        expect(
          (await send(workspace, conversationId, "back", { content: "yes" }))
            .status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends).toHaveLength(1);
        expect(meta.sends[0]?.body.messaging_type).toBe("RESPONSE");
      });
    },
  );

  integration(
    "the HUMAN_AGENT tag extends the window to 7 days only when opted in",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId } = await connect(workspace, {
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
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        await ageInbound(workspace, 48);
        expect(
          (await capabilities(workspace, accountId, conversationId))
            .constraints,
        ).toMatchObject({
          messagingWindowOpen: true,
          messagingWindowMode: "human_agent",
          humanAgentTag: true,
        });
        expect(
          (await send(workspace, conversationId, "day-2", { content: "sorry" }))
            .status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends[0]?.body).toMatchObject({
          messaging_type: "MESSAGE_TAG",
          tag: "HUMAN_AGENT",
          message: { text: "sorry" },
        });

        await ageInbound(workspace, 8 * 24);
        expect(
          (await capabilities(workspace, accountId, conversationId)).constraints
            .messagingWindowOpen,
        ).toBe(false);
        expect(
          (await send(workspace, conversationId, "day-8", { content: "late" }))
            .status,
        ).toBe(409);
        expect(meta.sends).toHaveLength(1);
      });
    },
  );

  integration(
    "files are uploaded with the message, a caption first as text",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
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
        expect(meta.sends[0]).toMatchObject({
          upload: false,
          body: { message: { text: "here" } },
        });
        expect(meta.sends[1]).toMatchObject({
          upload: true,
          body: {
            recipient: { id: customer },
            messaging_type: "RESPONSE",
            message: {
              attachment: { type: "image", payload: { is_reusable: false } },
            },
            filedata: { type: "image/png", size: PIXEL.byteLength },
          },
        });
        const sent = (await messages(workspace)).find(
          (m) => m.direction === "outbound",
        )!;
        // The stored message is the file, under the file's ID.
        expect(sent).toMatchObject({
          status: "sent",
          normalized_type: "image",
          external_message_id: "m_OUT2",
        });
        // The caption's own echo is recognised and not stored.
        const intent = await workspace.tenantDb
          .selectFrom("outbound_message_intents")
          .select("id")
          .where("idempotency_key", "=", "image-1")
          .executeTakeFirstOrThrow();
        await deliver(
          pageId,
          echoOf(pageId, customer, {
            mid: "m_OUT1",
            text: "here",
            metadata: `wateaminbox:${intent.id}:caption`,
          }),
        );
        expect(
          (await messages(workspace)).filter((m) => m.direction === "outbound"),
        ).toHaveLength(1);

        // Another workspace's file is never sent.
        await withMetaWorkspace(loaded, {}, async (other) => {
          const foreign = await uploadMedia(
            Buffer.from(PIXEL),
            "image/png",
            other.companyId,
            "theirs.png",
          );
          const response = await send(workspace, conversationId, "image-2", {
            messageType: "image",
            mediaUrl: foreign.reference,
          });
          if (response.status === 202) await drainOutbound();
          expect(meta.sends).toHaveLength(2);
        });
      });
    },
  );

  integration(
    "failures are named, and an unanswered send is settled by its echo",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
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
        };

        meta.nextSend = () =>
          Response.json(
            { error: { code: 551, error_subcode: 1545041, message: "x" } },
            { status: 400 },
          );
        expect(await outcome("blocked")).toMatchObject({
          intent_status: "failed",
          last_error_code: "messenger_recipient_unavailable",
          message_status: "failed",
        });

        // No answer at all: it may have been delivered, so it is neither
        // failed nor sent again.
        meta.nextSend = () => {
          throw new Error("socket hang up");
        };
        const lost = await outcome("lost");
        expect(lost).toMatchObject({
          intent_status: "uncertain",
          last_error_code: "messenger_send_outcome_unknown",
          message_status: "pending",
          metadata: { error: "send_outcome_unknown" },
        });
        const sendsBefore = meta.sends.length;
        await drainOutbound();
        expect(meta.sends).toHaveLength(sendsBefore);

        // Its echo is committed before ACK, without a background task or
        // a running poller. The next process can settle it independently.
        const echo = pageDelivery(
          pageId,
          echoOf(pageId, customer, {
            mid: "m_recovered",
            text: "lost",
            metadata: `wateaminbox:${lost.intent_id}`,
          }),
        );
        expect((await postMetaWebhook(loaded, echo)).status).toBe(200);
        expect((await postMetaWebhook(loaded, echo)).status).toBe(200);
        expect(
          await workspace.tenantDb
            .selectFrom("channel_event_inbox")
            .select(["kind", "status"])
            .where("external_event_scope", "=", "messenger:follow-up:v1")
            .execute(),
        ).toEqual([{ kind: "messenger.echo", status: "pending" }]);
        expect(
          (await messages(workspace)).find((m) => m.id === lost.message_id)
            ?.status,
        ).toBe("pending");
        await drainMessengerFollowUp();
        const settled = await workspace.tenantDb
          .selectFrom("outbound_message_intents as intent")
          .innerJoin("messages as message", "message.id", "intent.message_id")
          .select([
            "intent.status as intent_status",
            "message.status as message_status",
            "message.external_message_id",
            "message.metadata",
          ])
          .where("intent.id", "=", lost.intent_id)
          .executeTakeFirstOrThrow();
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
          pageId,
          fromCustomer(pageId, customer, {
            read: { watermark: Date.now() + 1000 },
          }),
        );
        expect(
          (await messages(workspace)).find((m) => m.content === "lost")?.status,
        ).toBe("read");

        // An echo naming an intent of another account settles nothing.
        await deliver(
          pageId,
          echoOf(pageId, customer, {
            mid: "m_forged",
            text: "x",
            metadata: `wateaminbox:${crypto.randomUUID()}`,
          }),
        );
        expect(
          (await messages(workspace)).some(
            (m) => m.external_message_id === "m_forged",
          ),
        ).toBe(false);
      });
    },
  );

  integration(
    "durable echo can confirm an in-flight send without a second message",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        meta.nextSend = async (sent) => {
          // Receipt arrives before either the send response or the echo.
          const stamp = Date.now();
          await deliver(
            pageId,
            fromCustomer(pageId, customer, { read: { watermark: stamp } }),
          );
          await deliver(
            pageId,
            echoOf(
              pageId,
              customer,
              {
                mid: "m_fast_echo",
                text: "reply",
                metadata: (sent.body.message as { metadata: string }).metadata,
              },
              stamp,
            ),
          );
          throw new Error("send response lost");
        };
        expect(
          (
            await send(workspace, conversationId, "fast-echo", {
              content: "reply",
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(
          (await messages(workspace)).filter((m) => m.direction === "outbound"),
        ).toMatchObject([
          {
            external_message_id: "m_fast_echo",
            status: "sent",
            sent_by_user_id: workspace.userId,
          },
        ]);
        await workspace.tenantDb
          .updateTable("channel_event_inbox")
          .set({ next_attempt_at: new Date(0) })
          .where("external_event_scope", "=", "messenger:follow-up:v1")
          .where("status", "=", "pending")
          .execute();
        await drainMessengerFollowUp();
        expect(
          (await messages(workspace)).filter((m) => m.direction === "outbound"),
        ).toMatchObject([
          {
            external_message_id: "m_fast_echo",
            status: "read",
            sent_by_user_id: workspace.userId,
          },
        ]);
      });
    },
  );

  integration(
    "an invalid Page token flags the account and replacement preserves history",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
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
        const account = workspace.tenantDb
          .selectFrom("channel_accounts")
          .select(["status", "provider_status"])
          .where("id", "=", accountId);
        expect(await account.executeTakeFirst()).toEqual({
          status: "error",
          provider_status: "token_invalid",
        });
        const replacement = await connectRequest(workspace, pageId, {
          accessToken: `${TOKEN}_replacement`,
        });
        expect(replacement.status).toBe(201);
        expect(await json(replacement)).toMatchObject({
          data: { id: accountId, status: "connected" },
        });
        expect(await conversationOf(workspace)).toBe(conversationId);
        expect(await messages(workspace)).toHaveLength(2);
      });
    },
  );

  integration(
    "a late token error cannot disable a replacement token",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);
        let replaced = false;
        meta.nextSend = async () => {
          const pause = await app.request(
            `/api/channel-accounts/${accountId}/disconnect`,
            {
              method: "POST",
              headers: workspace.headers,
            },
          );
          const replacement = await connectRequest(workspace, pageId, {
            accessToken: `${TOKEN}_replacement`,
          });
          replaced = pause.status === 200 && replacement.status === 201;
          return Response.json({ error: { code: 190 } }, { status: 401 });
        };
        expect(
          (
            await send(workspace, conversationId, "revoked", {
              content: "reply",
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(replaced).toBe(true);
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select(["status", "provider_status"])
            .where("id", "=", accountId)
            .executeTakeFirst(),
        ).toEqual({ status: "connected", provider_status: null });
      });
    },
  );

  integration(
    "opening a conversation marks it seen, and a Page cannot write first",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId, accountId } = await connect(workspace);
        const customer = newCustomer();
        await deliver(
          pageId,
          fromCustomer(pageId, customer, {
            message: { mid: "m_in", text: "hello" },
          }),
        );
        const conversationId = await conversationOf(workspace);

        // "Add contact" is refused: the person has to write first.
        for (const lookup of [
          { kind: "handle", value: "ada.lovelace" },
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

        // The Page cannot react through the API.
        const inbound = (await messages(workspace))[0]!;
        const reaction = await app.request(
          `/api/conversations/${conversationId}/actions`,
          {
            method: "POST",
            headers: { ...workspace.headers, "Idempotency-Key": "react-1" },
            body: JSON.stringify({
              operation: "reaction",
              messageId: inbound.id,
              emoji: "👍",
            }),
          },
        );
        expect(reaction.status).toBe(400);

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
      });
    },
  );

  integration(
    "a customer's profile picture is fetched from Meta's CDN",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { pageId } = await connect(workspace);
        const withPicture = newCustomer("Ada", "Lovelace");
        meta.profiles.set(withPicture, {
          first: "Ada",
          last: "Lovelace",
          picture: "https://platform-lookaside.fbsbx.com/platform/profilepic/1",
        });
        const offHost = newCustomer("Eve", "Elsewhere");
        meta.profiles.set(offHost, {
          first: "Eve",
          last: "Elsewhere",
          picture: "https://attacker.example.com/p.jpg",
        });
        for (const [index, psid] of [withPicture, offHost].entries()) {
          await deliver(
            pageId,
            fromCustomer(pageId, psid, {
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
              request.url.startsWith("https://platform-lookaside.fbsbx.com/") &&
              !request.token,
          ),
        ).toBe(true);
      });
    },
  );
});
