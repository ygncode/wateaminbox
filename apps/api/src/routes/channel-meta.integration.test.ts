import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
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

/**
 * The shared Meta foundation, exercised through WhatsApp (the first channel
 * built on it): configuration, the app-level webhook, the global
 * asset-to-account binding and the account lifecycle.
 */
const TOKEN = "EAAintegrationtokenintegrationtoken0001";
const WABA = "102290129340398";

interface FakeMeta {
  /** phone number ID -> the business account that owns it */
  phones: Map<string, { waba: string; display: string; name?: string }>;
  subscribed: Set<string>;
  failSubscribe: boolean;
  tokenAppId: string;
  tokenValid: boolean;
}
const meta: FakeMeta = {
  phones: new Map(),
  subscribed: new Set(),
  failSubscribe: false,
  tokenAppId: META_TEST_APP.appId,
  tokenValid: true,
};

function respond(call: MetaGraphCall): Response | undefined {
  if (call.path === "debug_token") {
    return metaDebugTokenResponse({
      app_id: meta.tokenAppId,
      is_valid: meta.tokenValid,
    });
  }
  const [id, edge] = call.path.split("/");
  if (edge === "phone_numbers") {
    return Response.json({
      data: [...meta.phones.entries()]
        .filter(([, phone]) => phone.waba === id)
        .map(([phoneId, phone]) => ({
          id: phoneId,
          display_phone_number: phone.display,
          verified_name: phone.name,
          quality_rating: "GREEN",
        })),
    });
  }
  if (edge === "subscribed_apps") {
    if (call.method === "DELETE") {
      meta.subscribed.delete(id!);
      return Response.json({ success: true });
    }
    if (meta.failSubscribe) {
      return Response.json(
        { error: { code: 200, message: "Permissions error" } },
        { status: 403 },
      );
    }
    meta.subscribed.add(id!);
    return Response.json({ success: true });
  }
  return undefined;
}

const graph = installFakeMetaGraph(respond);
afterAll(() => graph.restore());
beforeEach(() => {
  meta.phones.clear();
  meta.subscribed.clear();
  meta.failSubscribe = false;
  meta.tokenAppId = META_TEST_APP.appId;
  meta.tokenValid = true;
  graph.calls.length = 0;
});

let phoneCounter = 0;
/** A phone number nobody else in this database has bound. */
function newPhone(waba = WABA): { id: string; digits: string } {
  phoneCounter += 1;
  const suffix = `${Date.now()}${phoneCounter}`.slice(-9);
  const id = `1065${suffix.padStart(11, "0")}`;
  const digits = `1555${suffix.slice(-7)}`;
  meta.phones.set(id, { waba, display: `+${digits}`, name: "Acme Support" });
  return { id, digits };
}

async function connect(
  workspace: MetaTestWorkspace,
  phoneNumberId: string,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  return app.request("/api/channel-accounts/meta/whatsapp", {
    method: "POST",
    headers: workspace.headers,
    body: JSON.stringify({
      wabaId: WABA,
      phoneNumberId,
      accessToken: TOKEN,
      ...extra,
    }),
  });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function inboundText(
  phoneNumberId: string,
  from: string,
  id: string,
  body: string,
) {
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
              metadata: {
                display_phone_number: "1",
                phone_number_id: phoneNumberId,
              },
              contacts: [{ profile: { name: "Ada" }, wa_id: from }],
              messages: [
                {
                  from,
                  id,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

async function messagesOf(workspace: MetaTestWorkspace): Promise<string[]> {
  return (
    await workspace.tenantDb
      .selectFrom("messages")
      .select("content")
      .orderBy("created_at")
      .execute()
  ).map((row) => row.content ?? "");
}

// Every case is gated, including the ones that need no database: the Meta app
// is read from the environment when the application is first imported, and
// only an integration file runs in a process of its own.
describe("Meta webhook endpoint", () => {
  integration(
    "answers the subscription handshake only with the configured token",
    async () => {
      const ok = await app.request(
        `/api/channel-ingress/meta?hub.mode=subscribe&hub.verify_token=${META_TEST_APP.verifyToken}&hub.challenge=1158201444`,
      );
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("1158201444");
      expect(ok.headers.get("content-type")).toContain("text/plain");
      const wrong = await app.request(
        "/api/channel-ingress/meta?hub.mode=subscribe&hub.verify_token=guess&hub.challenge=1",
      );
      expect(wrong.status).toBe(403);
      expect(
        (await app.request("/api/channel-ingress/meta?hub.challenge=1")).status,
      ).toBe(403);
    },
  );

  integration(
    "rejects an unsigned or wrongly signed delivery before reading it",
    async () => {
      const body = inboundText("1", "16505550001", "wamid.X", "forged");
      expect(
        (await postMetaWebhook(loaded, body, { signature: null })).status,
      ).toBe(401);
      expect(
        (await postMetaWebhook(loaded, body, { secret: "f".repeat(32) }))
          .status,
      ).toBe(401);
      expect(
        (await postMetaWebhook(loaded, body, { signature: "sha256=nonsense" }))
          .status,
      ).toBe(401);
    },
  );

  integration(
    "acknowledges what it cannot route instead of making Meta retry",
    async () => {
      // An asset nobody connected, another product, and unreadable JSON.
      expect(
        (
          await postMetaWebhook(
            loaded,
            inboundText("999999999999999", "16505550001", "wamid.U", "x"),
          )
        ).status,
      ).toBe(200);
      expect(
        (await postMetaWebhook(loaded, { object: "user", entry: [] })).status,
      ).toBe(200);
      expect(
        (
          await postMetaWebhook(loaded, {
            object: "page",
            entry: [{ id: "1" }],
          })
        ).status,
      ).toBe(200);
      expect(
        (await postMetaWebhook(loaded, ["not", "an", "envelope"])).status,
      ).toBe(200);
    },
  );
});

describe("Meta accounts, end to end through the routes", () => {
  integration(
    "the channel is offered only to a workspace enabled for meta_cloud",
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
              entry.provider === "meta_cloud" && entry.channel === "whatsapp",
          ),
        ).toMatchObject({ available: true });
        const setup = await json<{ data: Record<string, unknown> }>(
          await app.request("/api/channel-accounts/meta/setup", {
            headers: workspace.headers,
          }),
        );
        expect(setup.data).toMatchObject({
          appId: META_TEST_APP.appId,
          webhookCallbackUrl:
            "https://inbox.example.test/api/channel-ingress/meta",
        });
        // Neither secret is ever returned.
        expect(JSON.stringify(setup)).not.toContain(META_TEST_APP.appSecret);
        expect(JSON.stringify(setup)).not.toContain(META_TEST_APP.verifyToken);
      });
      await withMetaWorkspace(
        loaded,
        { providers: ["telegram_bot"] },
        async (workspace) => {
          const providers = await json<{
            data: {
              provider: string;
              available: boolean;
              unavailableReason: string | null;
            }[];
          }>(
            await app.request("/api/channel-accounts/providers", {
              headers: workspace.headers,
            }),
          );
          // Not listed at all, rather than listed as unavailable: the
          // picker of a workspace without the provider keeps the channel on
          // its roadmap line.
          expect(
            providers.data.filter((entry) => entry.provider === "meta_cloud"),
          ).toEqual([]);
          // Everything else the workspace has is still listed.
          expect(
            providers.data.find((entry) => entry.provider === "telegram_bot"),
          ).toMatchObject({ available: true });
          const phone = newPhone();
          expect((await connect(workspace, phone.id)).status).toBe(404);
          expect(
            (
              await app.request("/api/channel-accounts/meta/setup", {
                headers: workspace.headers,
              })
            ).status,
          ).toBe(404);
          // Nothing was asked of Meta on behalf of a workspace that may not use it.
          expect(graph.calls).toHaveLength(0);
        },
      );
    },
  );

  integration(
    "a workspace given meta_cloud is told why it cannot use it; one without neutral authority is not offered it",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const metaEntries = async () =>
          (
            await json<{
              data: {
                channel: string;
                provider: string;
                available: boolean;
                unavailableReason: string | null;
              }[];
            }>(
              await app.request("/api/channel-accounts/providers", {
                headers: workspace.headers,
              }),
            )
          ).data.filter((entry) => entry.provider === "meta_cloud");

        // Enabled, but one of the tenant's indexes is missing: still listed,
        // unavailable, with the reason.
        const schemaName = loaded.getSchemaName(workspace.companyId);
        await sql
          .raw(`DROP INDEX "${schemaName}"."msg_external_uidx"`)
          .execute(db);
        const notReady = await metaEntries();
        expect(notReady.map((entry) => entry.channel).sort()).toEqual([
          "instagram",
          "messenger",
          "whatsapp",
        ]);
        for (const entry of notReady) {
          expect(entry).toMatchObject({
            available: false,
            unavailableReason: "Channel storage indexes are not ready",
          });
        }
        const phone = newPhone();
        expect((await connect(workspace, phone.id)).status).toBe(503);

        // The provider is in the list, but the workspace does not write
        // through the neutral spine: not offered, and connect still refuses.
        await db
          .updateTable("channel_spine_workspace_flags")
          .set({
            write_authority: "legacy",
            // The flag row's guard wants every change to advance it by one.
            revision: sql<string>`revision + 1`,
          })
          .where("company_id", "=", workspace.companyId)
          .execute();
        expect(await metaEntries()).toEqual([]);
        expect((await connect(workspace, phone.id)).status).toBe(404);
        expect(graph.calls).toHaveLength(0);
      });
    },
  );

  integration(
    "connecting validates with Meta, subscribes, encrypts the token and binds the number",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phone = newPhone();
        const response = await connect(workspace, phone.id, {
          displayName: "Sales line",
        });
        expect(response.status).toBe(201);
        const { data } = await json<{ data: Record<string, unknown> }>(
          response,
        );
        expect(data).toMatchObject({
          channel: "whatsapp",
          provider: "meta_cloud",
          displayName: "Sales line",
          externalAccountId: phone.id,
          displayAddress: `+${phone.digits}`,
          status: "connected",
        });
        expect(JSON.stringify(data)).not.toContain(TOKEN);
        expect(meta.subscribed.has(WABA)).toBe(true);

        const account = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .selectAll()
          .where("id", "=", String(data.id))
          .executeTakeFirstOrThrow();
        expect(account).toMatchObject({
          status: "connected",
          external_scope_id: "meta:whatsapp",
          capabilities_revision: "whatsapp-cloud:v2",
        });
        expect(account.provider_metadata).toMatchObject({
          wabaId: WABA,
          phoneNumber: phone.digits,
          verifiedName: "Acme Support",
        });
        expect(JSON.stringify(account)).not.toContain(TOKEN);
        // The token is stored only as ciphertext.
        const credential = await workspace.tenantDb
          .selectFrom("channel_account_credentials")
          .select(["credential_kind", "encrypted_value"])
          .where("channel_account_id", "=", account.id)
          .executeTakeFirstOrThrow();
        expect(credential.credential_kind).toBe("meta_access_token");
        expect(
          Buffer.from(credential.encrypted_value).toString("utf8"),
        ).not.toContain(TOKEN);
        const binding = await db
          .selectFrom("channel_external_bindings")
          .selectAll()
          .where("channel_account_id", "=", account.id)
          .executeTakeFirstOrThrow();
        expect(binding).toMatchObject({
          provider: "meta_cloud",
          channel: "whatsapp",
          external_account_id: phone.id,
          subscription_key: WABA,
          company_id: workspace.companyId,
          state: "active",
        });

        // The list shows the number, never the token.
        const listed = await json<{ data: Record<string, unknown>[] }>(
          await app.request("/api/channel-accounts", {
            headers: workspace.headers,
          }),
        );
        expect(listed.data[0]).toMatchObject({
          displayAddress: `+${phone.digits}`,
          provider: "meta_cloud",
        });
        // Connecting it again is refused, not duplicated.
        const again = await connect(workspace, phone.id);
        expect(again.status).toBe(409);
        expect((await json<{ code: string }>(again)).code).toBe(
          "META_ACCOUNT_ALREADY_CONNECTED",
        );
      });
    },
  );

  integration(
    "refuses bad input and credentials with a reason, and stores nothing",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phone = newPhone();
        const count = async () =>
          Number(
            (
              await workspace.tenantDb
                .selectFrom("channel_accounts")
                .select((eb) => eb.fn.countAll<string>().as("n"))
                .executeTakeFirstOrThrow()
            ).n,
          );
        const malformed = await connect(workspace, "abc");
        expect(malformed.status).toBe(400);
        expect((await json<{ code: string }>(malformed)).code).toBe(
          "META_INPUT_INVALID",
        );
        expect(graph.calls).toHaveLength(0);

        meta.tokenAppId = "9999999999";
        const wrongApp = await connect(workspace, phone.id);
        expect(wrongApp.status).toBe(400);
        expect((await json<{ code: string }>(wrongApp)).code).toBe(
          "META_TOKEN_WRONG_APP",
        );
        meta.tokenAppId = META_TEST_APP.appId;

        meta.tokenValid = false;
        expect(
          (await json<{ code: string }>(await connect(workspace, phone.id)))
            .code,
        ).toBe("META_TOKEN_INVALID");
        meta.tokenValid = true;

        // A number that exists, but under another business account.
        const foreign = newPhone("555555555555555");
        const mismatch = await connect(workspace, foreign.id);
        expect(mismatch.status).toBe(400);
        expect((await json<{ code: string }>(mismatch)).code).toBe(
          "WHATSAPP_PHONE_NOT_IN_ACCOUNT",
        );

        expect(await count()).toBe(0);
        expect(meta.subscribed.size).toBe(0);
        const bindings = await db
          .selectFrom("channel_external_bindings")
          .select("id")
          .where("company_id", "=", workspace.companyId)
          .execute();
        expect(bindings).toHaveLength(0);

        const member = await app.request(
          "/api/channel-accounts/meta/whatsapp",
          {
            method: "POST",
            headers: { ...workspace.headers, authorization: "Bearer nope" },
            body: "{}",
          },
        );
        expect(member.status).toBe(401);
      });
    },
  );

  integration(
    "a subscription Meta refuses leaves an account that receives nothing and can be retried",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phone = newPhone();
        meta.failSubscribe = true;
        const failed = await connect(workspace, phone.id);
        expect(failed.status).toBe(502);
        const body = await json<{ code: string; accountId: string }>(failed);
        expect(body.code).toBe("META_SUBSCRIPTION_FAILED");
        const account = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select(["id", "status", "provider_status"])
          .executeTakeFirstOrThrow();
        expect(account).toMatchObject({
          status: "error",
          provider_status: "webhook_subscription_failed",
        });
        // Not live: a delivery for the number is dropped.
        expect(
          (
            await postMetaWebhook(
              loaded,
              inboundText(phone.id, "16505550002", "wamid.E1", "too early"),
            )
          ).status,
        ).toBe(200);
        expect(await messagesOf(workspace)).toEqual([]);

        meta.failSubscribe = false;
        const resumed = await app.request(
          `/api/channel-accounts/${account.id}/resume`,
          {
            method: "POST",
            headers: workspace.headers,
          },
        );
        expect(resumed.status).toBe(200);
        expect(meta.subscribed.has(WABA)).toBe(true);
        expect(
          (
            await postMetaWebhook(
              loaded,
              inboundText(phone.id, "16505550002", "wamid.E2", "now it works"),
            )
          ).status,
        ).toBe(200);
        expect(await messagesOf(workspace)).toEqual(["now it works"]);
      });
    },
  );

  integration(
    "one number is bound to one workspace, and a delivery reaches only its owner",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          const phone = newPhone();
          const other = newPhone();
          expect((await connect(first, phone.id)).status).toBe(201);
          // The same number cannot be taken by another workspace, and the
          // refusal does not say whose it is.
          const stolen = await connect(second, phone.id);
          expect(stolen.status).toBe(409);
          const refusal = await json<{ code: string; error: string }>(stolen);
          expect(refusal.code).toBe("META_ACCOUNT_BOUND_ELSEWHERE");
          expect(JSON.stringify(refusal)).not.toContain(first.companyId);
          expect((await connect(second, other.id)).status).toBe(201);

          // One delivery carrying both numbers' messages: each workspace
          // gets its own and never the other's.
          const delivery = inboundText(
            phone.id,
            "16505550010",
            "wamid.A",
            "for the first",
          );
          delivery.entry[0]!.changes.push(
            inboundText(other.id, "16505550011", "wamid.B", "for the second")
              .entry[0]!.changes[0]!,
          );
          expect((await postMetaWebhook(loaded, delivery)).status).toBe(200);
          expect(await messagesOf(first)).toEqual(["for the first"]);
          expect(await messagesOf(second)).toEqual(["for the second"]);

          // Meta redelivers: nothing is stored twice.
          expect((await postMetaWebhook(loaded, delivery)).status).toBe(200);
          expect(await messagesOf(first)).toEqual(["for the first"]);

          // The customer was resolved, with a phone-shaped identity.
          const endpoint = await first.tenantDb
            .selectFrom("contact_endpoints")
            .select([
              "external_id",
              "identity_scope",
              "normalized_address",
              "contact_id",
              "display_name",
            ])
            .executeTakeFirstOrThrow();
          expect(endpoint).toMatchObject({
            external_id: "16505550010",
            identity_scope: "whatsapp-cloud-user",
            normalized_address: "16505550010",
            display_name: "Ada",
          });
          expect(endpoint.contact_id).toBeTruthy();
        });
      });
    },
  );

  integration(
    "pause stops delivery, resume restores it, removal releases the number",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phone = newPhone();
        const sibling = newPhone();
        const { data } = await json<{ data: { id: string } }>(
          await connect(workspace, phone.id),
        );
        const second = await json<{ data: { id: string } }>(
          await connect(workspace, sibling.id),
        );
        const post = (path: string, method = "POST") =>
          app.request(`/api/channel-accounts/${data.id}${path}`, {
            method,
            headers: workspace.headers,
          });

        expect((await post("/disconnect")).status).toBe(200);
        // The sibling number shares the business account's subscription, so
        // pausing one must not unsubscribe the app.
        expect(meta.subscribed.has(WABA)).toBe(true);
        expect((await post("/disconnect")).status).toBe(409);
        expect(
          (
            await postMetaWebhook(
              loaded,
              inboundText(phone.id, "16505550020", "wamid.P1", "while paused"),
            )
          ).status,
        ).toBe(200);
        expect(await messagesOf(workspace)).toEqual([]);
        // The sibling keeps receiving.
        await postMetaWebhook(
          loaded,
          inboundText(sibling.id, "16505550021", "wamid.S1", "sibling"),
        );
        expect(await messagesOf(workspace)).toEqual(["sibling"]);

        expect((await post("/resume")).status).toBe(200);
        expect((await post("/resume")).status).toBe(409);
        await postMetaWebhook(
          loaded,
          inboundText(phone.id, "16505550020", "wamid.P2", "after resume"),
        );
        expect(await messagesOf(workspace)).toEqual([
          "sibling",
          "after resume",
        ]);

        const removed = await post("", "DELETE");
        expect(removed.status).toBe(200);
        expect(await json<{ webhookRemoved: boolean }>(removed)).toMatchObject({
          webhookRemoved: true,
        });
        expect(meta.subscribed.has(WABA)).toBe(true);
        const archived = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select(["status", "archived_at"])
          .where("id", "=", data.id)
          .executeTakeFirstOrThrow();
        expect(archived.status).toBe("archived");
        expect(archived.archived_at).not.toBeNull();
        // The token is erased with the account.
        expect(
          await workspace.tenantDb
            .selectFrom("channel_account_credentials")
            .select("credential_kind")
            .where("channel_account_id", "=", data.id)
            .execute(),
        ).toEqual([]);
        await postMetaWebhook(
          loaded,
          inboundText(phone.id, "16505550020", "wamid.P3", "after removal"),
        );
        expect(await messagesOf(workspace)).toEqual([
          "sibling",
          "after resume",
        ]);

        // Removing the last number of the business account unsubscribes.
        await app.request(`/api/channel-accounts/${second.data.id}`, {
          method: "DELETE",
          headers: workspace.headers,
        });
        expect(meta.subscribed.has(WABA)).toBe(false);

        // The number is free again, here or anywhere.
        await withMetaWorkspace(loaded, {}, async (elsewhere) => {
          expect((await connect(elsewhere, phone.id)).status).toBe(201);
        });
      });
    },
  );

  integration(
    "a workspace at its plan's limit cannot connect another account",
    async () => {
      await withMetaWorkspace(
        loaded,
        { maxConnections: 1 },
        async (workspace) => {
          expect((await connect(workspace, newPhone().id)).status).toBe(201);
          const blocked = await connect(workspace, newPhone().id);
          expect(blocked.status).toBe(402);
          expect(await json<Record<string, unknown>>(blocked)).toMatchObject({
            code: "MAX_CONNECTIONS_EXCEEDED",
            used: 1,
            max: 1,
          });
        },
      );
    },
  );

  integration(
    "two simultaneous connects of one number produce one account",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          const phone = newPhone();
          const results = await Promise.all([
            connect(first, phone.id),
            connect(second, phone.id),
          ]);
          expect(results.map((result) => result.status).sort()).toEqual([
            201, 409,
          ]);
          const live = await db
            .selectFrom("channel_external_bindings")
            .select("company_id")
            .where("external_account_id", "=", phone.id)
            .where("state", "!=", "released")
            .execute();
          expect(live).toHaveLength(1);
        });
      });
    },
  );
});
