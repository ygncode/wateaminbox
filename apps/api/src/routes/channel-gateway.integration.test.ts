import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  db,
  reconcileChannelSpineConcurrentIndexes,
} from "@wateaminbox/database";
import { DEFAULT_SLA_WEEKLY_SCHEDULE } from "@wateaminbox/shared";
import { sql } from "kysely";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

// The gateway map is built from the environment when the app is first
// imported, so the fake gateway's address is set before the app is loaded.
// Each integration file runs in its own process, which keeps this contained.
const GATEWAY_URL = "http://line-gateway.test";
const API_SECRET = "integration-gateway-secret-not-a-real-one";
process.env.CHANNEL_GATEWAYS = `line=${GATEWAY_URL}`;
process.env.CHANNEL_GATEWAY_SECRET = API_SECRET;
process.env.CHANNEL_GATEWAY_INGRESS_URL = "http://api.internal";

const { app } = await import("../app.js");
const { hashPassword } = await import("../lib/password.js");
const { dispatchNextChannelOutbound } = await import(
  "../services/channel-outbound.service.js"
);
const { dispatchNextEndpointAvatar } = await import(
  "../services/channel-endpoint-avatar.service.js"
);
const { dispatchNextChannelAttachmentFetch } = await import(
  "../services/channel-attachment-fetch.service.js"
);
const {
  clearTenantConnection,
  createTenantSchema,
  getSchemaName,
  getTenantConnection,
} = await import("../services/tenant.service.js");
const { signGatewayIngress, signGatewayRequest } = await import(
  "../channel-spine/providers/external-gateway/signature.js"
);
const { gatewayCapabilitiesFixture } = await import(
  "../channel-spine/providers/external-gateway/test-fixtures.js"
);

const PASSWORD = "Gateway-test-123!";
const PIXEL = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

/** The two-step password the fake network expects. */
const FAKE_PASSWORD = "correct horse battery staple";

interface FakePairing {
  companyId: string;
  state: "qr" | "code" | "password" | "authenticated" | "activated" | "failed";
  /** Set when a wrong password was given, as a network reports it. */
  errorCode?: string;
  inputs: string[];
  claimToken?: string;
  accountId?: string;
  externalAccountId: string;
}

interface FakeAccount {
  companyId: string;
  ingressUrl: string;
  ingressSecret: string;
  paused: boolean;
}

/**
 * A gateway at the network edge, so the real client, adapter, routes and
 * dispatcher all run. It enforces what a real gateway enforces: signed
 * requests, pairings and accounts scoped to the workspace that owns them, and
 * a single winner for each pairing.
 */
class FakeGateway {
  pairings = new Map<string, FakePairing>();
  accounts = new Map<string, FakeAccount>();
  sends: Record<string, unknown>[] = [];
  /** When set, the next send is refused for good with this error code. */
  refuseNextSend: string | null = null;
  avatarRequests: string[] = [];
  historyRequests: Record<string, unknown>[] = [];
  historyFails = false;
  lookups: Record<string, unknown>[] = [];
  removed: string[] = [];
  unsigned = 0;
  private counter = 0;

  async handle(input: string, init: RequestInit): Promise<Response> {
    const url = new URL(input);
    const path = url.pathname + url.search;
    const raw = typeof init.body === "string" ? init.body : "";
    const headers = init.headers as Record<string, string>;
    const expected = signGatewayRequest(
      API_SECRET,
      init.method ?? "GET",
      path,
      raw,
      Number(headers["x-gateway-timestamp"]),
    ).signature;
    if (headers["x-gateway-signature"] !== expected) {
      this.unsigned += 1;
      return Response.json({ error: "signature_rejected" }, { status: 401 });
    }
    const body = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    const method = init.method ?? "GET";
    const segments = url.pathname.split("/").filter(Boolean);
    const company = body.companyId ?? url.searchParams.get("companyId") ?? "";
    const notFound = () =>
      Response.json({ error: "not_found" }, { status: 404 });

    if (url.pathname === "/v1/capabilities") {
      return Response.json({
        ...gatewayCapabilitiesFixture,
        outboundInitiation: true,
        constraints: { contactLookup: ["handle"] },
      });
    }
    if (url.pathname === "/v1/pairings" && method === "POST") {
      const pairingId = (++this.counter).toString(16).padStart(32, "0");
      this.pairings.set(pairingId, {
        companyId: company,
        state: "qr",
        externalAccountId: `Uline${pairingId}`,
        inputs: [],
      });
      return Response.json({ pairingId }, { status: 201 });
    }
    if (segments[1] === "pairings") {
      const pairing = this.pairings.get(segments[2] ?? "");
      // Another workspace's pairing does not exist as far as this one knows.
      if (!pairing || pairing.companyId !== company) return notFound();
      if (segments.length === 3 && method === "GET") {
        return Response.json({
          state: pairing.state,
          ...(pairing.state === "qr"
            ? { qr: "https://line.test/qr", notices: ["single_session"] }
            : {}),
          ...(pairing.state === "code" ? { code: "123456" } : {}),
          ...(pairing.state === "password"
            ? {
                // A hint is the owner's own text and may contain anything.
                hint: "first pet\u0000\u0007 <b>name</b>",
                notices: ["single_session"],
                ...(pairing.errorCode ? { errorCode: pairing.errorCode } : {}),
              }
            : {}),
          ...(pairing.state === "authenticated" || pairing.state === "activated"
            ? {
                identity: {
                  externalAccountId: pairing.externalAccountId,
                  displayName: "Aung's shop",
                },
              }
            : {}),
          ...(pairing.accountId ? { accountId: pairing.accountId } : {}),
        });
      }
      if (segments.length === 3 && method === "DELETE") {
        this.pairings.delete(segments[2] ?? "");
        return Response.json({ ok: true });
      }
      if (segments[3] === "input" && method === "POST") {
        if (pairing.state !== "password") {
          return Response.json(
            { error: "input_not_expected" },
            { status: 409 },
          );
        }
        pairing.inputs.push(String(body.value));
        if (pairing.inputs.length > 3) {
          return Response.json({ error: "input_limited" }, { status: 429 });
        }
        if (body.value !== FAKE_PASSWORD) {
          pairing.errorCode = "password_invalid";
          return Response.json({ error: "input_rejected" }, { status: 422 });
        }
        pairing.errorCode = undefined;
        pairing.state = "authenticated";
        return Response.json({ ok: true });
      }
      if (segments[3] === "claim") {
        if (pairing.state !== "authenticated" || pairing.claimToken) {
          return Response.json({ error: "pairing_claimed" }, { status: 409 });
        }
        pairing.claimToken = `claim-${segments[2]}`;
        return Response.json({ claimToken: pairing.claimToken });
      }
      if (segments[3] === "activate") {
        if (body.claimToken !== pairing.claimToken) {
          return Response.json({ error: "pairing_claimed" }, { status: 409 });
        }
        pairing.state = "activated";
        pairing.accountId = body.accountId;
        this.accounts.set(body.accountId as string, {
          companyId: company,
          ingressUrl: body.ingressUrl as string,
          ingressSecret: body.ingressSecret as string,
          paused: false,
        });
        return Response.json({
          identity: { externalAccountId: pairing.externalAccountId },
        });
      }
    }
    if (segments[1] === "accounts") {
      const accountId = segments[2] ?? "";
      const account = this.accounts.get(accountId);
      if (method === "DELETE") {
        if (account?.companyId === company) {
          this.accounts.delete(accountId);
          this.removed.push(accountId);
        }
        return Response.json({ ok: true });
      }
      if (!account || account.companyId !== company) return notFound();
      if (segments[3] === "send") {
        this.sends.push(body);
        if (this.refuseNextSend) {
          const errorCode = this.refuseNextSend;
          this.refuseNextSend = null;
          return Response.json({ outcome: "permanent_failure", errorCode });
        }
        return Response.json({
          outcome: "confirmed",
          externalMessageId: `line-out-${this.sends.length}`,
          externalIdentityScope: "line",
        });
      }
      if (segments[3] === "contacts") {
        this.lookups.push(body);
        if (body.value === "nobody") {
          return Response.json({ error: "contact_not_found" }, { status: 404 });
        }
        const id = `Ufound${String(body.value).padEnd(28, "0")}`;
        return Response.json({
          endpoint: {
            externalId: id,
            identityScope: "line-user",
            endpointKind: "person",
            displayName: "Ko Zaw",
          },
          conversation: {
            externalThreadId: id,
            clientThreadKey: `line:${id}`,
            kind: "direct",
          },
          // A network that needs the person to accept first says so, having
          // already asked them.
          ...(String(body.value).startsWith("ask")
            ? { reachability: "pending" }
            : {}),
        });
      }
      if (segments[3] === "history") {
        this.historyRequests.push(body);
        if (this.historyFails) {
          return Response.json({ error: "gateway_error" }, { status: 502 });
        }
        // A gateway delivers the older page through ingress before it
        // answers.
        const before = String(body.beforeExternalMessageId);
        const older = before === "950" ? ["948", "949"] : [];
        if (older.length > 0) {
          const delivered = await this.deliver(
            segments[2] ?? "",
            older.map((id) => ({
              eventId: `line:message:${id}:history`,
              kind: "message.upsert",
              providerOccurredAt: new Date(
                Date.parse(MESSAGE_TIME) - (1000 - Number(id)) * 60_000,
              ).toISOString(),
              payload: {
                conversation: thread,
                externalMessageId: id,
                externalIdentityScope: "line",
                direction: "inbound",
                sender: customer,
                normalizedType: "text",
                textContent: `older ${id}`,
                historySync: true,
              },
            })),
          );
          if (delivered.status !== 200) {
            return Response.json({ error: "gateway_error" }, { status: 502 });
          }
        }
        return Response.json({
          count: older.length,
          exhausted: older.length === 0,
        });
      }
      if (segments[3] === "avatars") {
        if (body.externalThreadId) {
          // A group's own picture.
          this.avatarRequests.push(`thread:${String(body.externalThreadId)}`);
          return new Response(PIXEL, {
            headers: { "content-type": "image/png" },
          });
        }
        this.avatarRequests.push(String(body.externalId));
        if (String(body.externalId).endsWith("2")) {
          return Response.json({ error: "avatar_not_found" }, { status: 404 });
        }
        // The third person's "picture" is not an image at all.
        return new Response(
          String(body.externalId).endsWith("3")
            ? "<svg onload=alert(1)>"
            : PIXEL,
          { headers: { "content-type": "image/png" } },
        );
      }
      if (segments[3] === "attachments") {
        return new Response(PIXEL, {
          headers: {
            "content-type": "image/png",
            "x-gateway-file-name": encodeURIComponent("photo of menu.png"),
          },
        });
      }
      if (segments[3] === "pause") {
        account.paused = true;
        return Response.json({ ok: true });
      }
      if (segments[3] === "resume") {
        account.paused = false;
        account.ingressUrl = body.ingressUrl as string;
        account.ingressSecret = body.ingressSecret as string;
        return Response.json({ ok: true });
      }
    }
    return notFound();
  }

  /** Deliver events the way the gateway does: signed, to the account's route. */
  async deliver(
    accountId: string,
    events: unknown[],
    options: { secret?: string } = {},
  ): Promise<Response> {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error("fake gateway has no such account");
    const body = JSON.stringify({ events });
    const { timestamp, signature } = signGatewayIngress(
      options.secret ?? account.ingressSecret,
      body,
      Date.now(),
    );
    return app.request(new URL(account.ingressUrl).pathname, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gateway-timestamp": timestamp,
        "x-gateway-signature": signature,
      },
      body,
    });
  }
}

const gateway = new FakeGateway();
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(GATEWAY_URL)) return gateway.handle(url, init ?? {});
    return realFetch(input, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

interface Workspace {
  companyId: string;
  headers: Record<string, string>;
  tenantDb: ReturnType<typeof getTenantConnection>;
}

async function withWorkspace(
  options: { maxConnections?: number; providers?: string[] },
  run: (workspace: Workspace) => Promise<void>,
): Promise<void> {
  const companyId = crypto.randomUUID();
  const schemaName = getSchemaName(companyId);
  const userId = crypto.randomUUID();
  const email = `gateway-${userId}@example.com`;
  const providers = options.providers ?? ["external_gateway"];
  try {
    await db
      .insertInto("users")
      .values({
        id: userId,
        email,
        password_hash: await hashPassword(PASSWORD),
        email_verified_at: new Date(),
      })
      .execute();
    await db
      .insertInto("companies")
      .values({
        id: companyId,
        name: "Gateway integration",
        schema_name: schemaName,
        status: "active",
        max_whatsapp_connections: options.maxConnections ?? 3,
      })
      .execute();
    await db
      .insertInto("company_members")
      .values({ company_id: companyId, user_id: userId, role: "owner" })
      .execute();
    await db
      .insertInto("sla_policies")
      .values({
        company_id: companyId,
        target_minutes: 60,
        direct_resolution_target_minutes: 480,
        group_response_target_minutes: 120,
        group_resolution_target_minutes: 960,
        timezone: "UTC",
        weekly_schedule: JSON.stringify(DEFAULT_SLA_WEEKLY_SCHEDULE),
        exceptions: JSON.stringify([]),
        effective_from: new Date("1970-01-01T00:00:00Z"),
      })
      .execute();
    await db
      .insertInto("channel_spine_workspace_flags")
      .values({
        company_id: companyId,
        neutral_reads_enabled: true,
        neutral_read_revision: "gateway-test",
        write_authority: "neutral",
        write_authority_revision: "gateway-test",
        enabled_providers: sql<
          string[]
        >`${sql.raw(`ARRAY[${providers.map((p) => `'${p}'`).join(",")}]`)}::text[]`,
        provider_enable_revision: "gateway-test",
        revision: "1",
        created_by: userId,
        updated_by: userId,
      })
      .execute();
    await createTenantSchema(companyId);
    await reconcileChannelSpineConcurrentIndexes(db, schemaName);
    const login = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const { tokens } = (await login.json()) as {
      tokens: { accessToken: string };
    };
    await run({
      companyId,
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        "x-company-id": companyId,
        "content-type": "application/json",
      },
      tenantDb: getTenantConnection(companyId),
    });
  } finally {
    await clearTenantConnection(companyId);
    await sql`DELETE FROM public.channel_ingress_routes
      WHERE company_id = ${companyId}`.execute(db);
    await sql`DELETE FROM public.channel_message_delivery_outbox
      WHERE company_id = ${companyId}`.execute(db);
    await sql.raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).execute(db);
    for (const table of [
      "channel_spine_workspace_flags",
      "sla_policies",
      "company_members",
    ] as const) {
      await db.deleteFrom(table).where("company_id", "=", companyId).execute();
    }
    await db.deleteFrom("companies").where("id", "=", companyId).execute();
    await db.deleteFrom("users").where("id", "=", userId).execute();
  }
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface PairingView {
  state: string;
  qr?: string;
  code?: string;
  hint?: string;
  errorCode?: string;
  notices?: string[];
  account?: { id: string; displayName: string; status: string };
}

async function startPairing(
  workspace: Workspace,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return app.request("/api/channel-accounts/gateway/line/pairings", {
    method: "POST",
    headers: workspace.headers,
    body: JSON.stringify(body),
  });
}

async function poll(
  workspace: Workspace,
  pairingId: string,
): Promise<Response> {
  return app.request(
    `/api/channel-accounts/gateway/line/pairings/${pairingId}`,
    { headers: workspace.headers },
  );
}

/** Pair an account all the way through and return its inbox ID. */
async function link(workspace: Workspace): Promise<string> {
  const started = await startPairing(workspace);
  expect(started.status).toBe(201);
  const { data } = await json<{ data: { pairingId: string } }>(started);
  gateway.pairings.get(data.pairingId)!.state = "authenticated";
  const finished = await json<{ data: PairingView }>(
    await poll(workspace, data.pairingId),
  );
  expect(finished.data.state).toBe("connected");
  return finished.data.account!.id;
}

const customer = {
  externalId: "Ucustomer0000000000000000000000001",
  identityScope: "line-user",
  endpointKind: "person",
  displayName: "Ma Hnin",
};
const thread = {
  externalThreadId: customer.externalId,
  clientThreadKey: `line:${customer.externalId}`,
  kind: "direct",
};

const MESSAGE_TIME = new Date().toISOString();

function inbound(id: string, payload: Record<string, unknown> = {}) {
  return [
    {
      eventId: `line:endpoint:${customer.externalId}:endpoint.upsert:1`,
      kind: "endpoint.upsert",
      payload: { endpoint: customer, verificationState: "provider_verified" },
    },
    {
      eventId: `line:conversation:${customer.externalId}:conversation.upsert:1`,
      kind: "conversation.upsert",
      payload: { conversation: thread },
    },
    {
      eventId: `line:message:${id}:message.upsert:1`,
      kind: "message.upsert",
      // Fixed per message, as it is on the wire: a replay of the same
      // message must be byte-identical or the inbox treats it as a collision.
      providerOccurredAt: MESSAGE_TIME,
      payload: {
        conversation: thread,
        externalMessageId: id,
        externalIdentityScope: "line",
        direction: "inbound",
        sender: customer,
        normalizedType: "text",
        textContent: "Do you deliver?",
        ...payload,
      },
    },
  ];
}

describe("channel gateway, end to end through the routes", () => {
  integration(
    "a channel with a gateway is offered only to a workspace enabled for it",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const providers = await json<{
          data: { channel: string; provider: string; available: boolean }[];
        }>(
          await app.request("/api/channel-accounts/providers", {
            headers: workspace.headers,
          }),
        );
        expect(
          providers.data.find((entry) => entry.provider === "external_gateway"),
        ).toMatchObject({ channel: "line", available: true });
      });
      await withWorkspace(
        { providers: ["telegram_bot"] },
        async (workspace) => {
          const providers = await json<{
            data: { provider: string; available: boolean }[];
          }>(
            await app.request("/api/channel-accounts/providers", {
              headers: workspace.headers,
            }),
          );
          expect(
            providers.data.find(
              (entry) => entry.provider === "external_gateway",
            )?.available,
          ).toBe(false);
          // And the route agrees with the picker.
          expect((await startPairing(workspace)).status).toBe(404);
        },
      );
    },
  );

  integration(
    "pairing shows the code, then the PIN, then creates a connected account",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const started = await startPairing(workspace);
        expect(started.status).toBe(201);
        const { pairingId } = (
          await json<{ data: { pairingId: string } }>(started)
        ).data;
        const pairing = gateway.pairings.get(pairingId)!;
        expect(pairing.companyId).toBe(workspace.companyId);

        const qr = await poll(workspace, pairingId);
        expect(qr.headers.get("cache-control")).toBe("no-store");
        expect((await json<{ data: PairingView }>(qr)).data).toEqual({
          state: "qr",
          qr: "https://line.test/qr",
          notices: ["single_session"],
        });

        pairing.state = "code";
        expect(
          (await json<{ data: PairingView }>(await poll(workspace, pairingId)))
            .data,
        ).toMatchObject({ state: "code", code: "123456" });
        // Nothing exists until the operator finishes on their phone.
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("id")
            .execute(),
        ).toEqual([]);

        pairing.state = "authenticated";
        const done = (
          await json<{ data: PairingView }>(await poll(workspace, pairingId))
        ).data;
        expect(done.state).toBe("connected");
        expect(done.account).toMatchObject({
          displayName: "Aung's shop",
          status: "connected",
        });

        const account = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .selectAll()
          .executeTakeFirstOrThrow();
        expect(account).toMatchObject({
          id: done.account!.id,
          channel: "line",
          provider: "external_gateway",
          status: "connected",
          external_account_id: pairing.externalAccountId,
          external_scope_id: "gateway:line",
          capabilities_revision: "test-gateway:v1",
        });
        // The gateway was pointed at this account's own route on the
        // internal base URL, with a secret that is stored only encrypted.
        const live = gateway.accounts.get(account.id)!;
        expect(live.ingressUrl).toMatch(
          /^http:\/\/api\.internal\/api\/channel-ingress\/external_gateway\/[A-Za-z0-9_-]{43}$/,
        );
        const stored = await workspace.tenantDb
          .selectFrom("channel_account_credentials")
          .select(["credential_kind", "encrypted_value"])
          .where("channel_account_id", "=", account.id)
          .execute();
        expect(stored.map((row) => row.credential_kind)).toEqual([
          "gateway_ingress_secret",
        ]);
        expect(
          Buffer.from(stored[0]!.encrypted_value).includes(live.ingressSecret),
        ).toBe(false);
        const routes = await db
          .selectFrom("channel_ingress_routes")
          .select(["provider", "state"])
          .where("channel_account_id", "=", account.id)
          .execute();
        expect(routes).toEqual([
          { provider: "external_gateway", state: "active" },
        ]);

        // A second poller, or a slow tab, learns the same outcome and does
        // not create a second account or rotate the route.
        const again = (
          await json<{ data: PairingView }>(await poll(workspace, pairingId))
        ).data;
        expect(again).toMatchObject({
          state: "connected",
          account: { id: account.id },
        });
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("id")
            .execute(),
        ).toHaveLength(1);
        expect(gateway.accounts.get(account.id)!.ingressUrl).toBe(
          live.ingressUrl,
        );
      });
    },
  );

  integration(
    "a pairing that asks for a password takes it once and keeps it nowhere",
    async () => {
      await withWorkspace({}, async (workspace) => {
        await withWorkspace({}, async (stranger) => {
          const { pairingId } = (
            await json<{ data: { pairingId: string } }>(
              await startPairing(workspace),
            )
          ).data;
          const pairing = gateway.pairings.get(pairingId)!;
          const submit = (from: Workspace, value: unknown) =>
            app.request(
              `/api/channel-accounts/gateway/line/pairings/${pairingId}/input`,
              {
                method: "POST",
                headers: from.headers,
                body: JSON.stringify({ value }),
              },
            );

          // Not asked for yet: nothing is passed on as a password.
          const early = await submit(workspace, FAKE_PASSWORD);
          expect(early.status).toBe(409);
          expect(await json(early)).toMatchObject({
            code: "PAIRING_INPUT_NOT_EXPECTED",
          });

          pairing.state = "password";
          const asking = (
            await json<{ data: PairingView }>(await poll(workspace, pairingId))
          ).data;
          expect(asking.state).toBe("password");
          // The owner's hint arrives as plain text with control characters
          // removed; markup in it is the client's to render as text.
          expect(asking.hint).toBe("first pet <b>name</b>");
          expect(asking.notices).toEqual(["single_session"]);

          // Another workspace cannot answer, and learns nothing.
          expect((await submit(stranger, FAKE_PASSWORD)).status).toBe(404);
          // An empty or oversized value never reaches the gateway.
          expect((await submit(workspace, "")).status).toBe(400);
          expect((await submit(workspace, "x".repeat(2000))).status).toBe(400);
          expect(pairing.inputs).toEqual([]);

          const wrong = await submit(workspace, "a guess");
          expect(wrong.status).toBe(422);
          const wrongBody = await json<Record<string, unknown>>(wrong);
          expect(wrongBody).toMatchObject({ code: "PAIRING_INPUT_REJECTED" });
          // The refusal does not repeat what was typed.
          expect(JSON.stringify(wrongBody)).not.toContain("a guess");
          expect(wrong.headers.get("Cache-Control")).toBe("no-store");
          expect(
            (
              await json<{ data: PairingView }>(
                await poll(workspace, pairingId),
              )
            ).data,
          ).toMatchObject({ state: "password", errorCode: "password_invalid" });

          const right = await submit(workspace, FAKE_PASSWORD);
          expect(right.status).toBe(200);
          expect(JSON.stringify(await json(right))).not.toContain(
            FAKE_PASSWORD,
          );
          const linked = (
            await json<{ data: PairingView }>(await poll(workspace, pairingId))
          ).data;
          expect(linked.state).toBe("connected");

          // Nothing the application stores holds the password: not the
          // account, its credential or the event log.
          for (const table of [
            "channel_accounts",
            "channel_account_credentials",
            "channel_event_inbox",
          ] as const) {
            const rows = await workspace.tenantDb
              .selectFrom(table)
              .selectAll()
              .execute();
            expect(JSON.stringify(rows)).not.toContain(FAKE_PASSWORD);
            expect(JSON.stringify(rows)).not.toContain("a guess");
          }

          // A second pairing: the gateway's limit on guesses is passed on.
          const again = (
            await json<{ data: { pairingId: string } }>(
              await startPairing(workspace),
            )
          ).data.pairingId;
          gateway.pairings.get(again)!.state = "password";
          let last = 0;
          for (let attempt = 0; attempt < 4; attempt++) {
            last = (
              await app.request(
                `/api/channel-accounts/gateway/line/pairings/${again}/input`,
                {
                  method: "POST",
                  headers: workspace.headers,
                  body: JSON.stringify({ value: `guess ${attempt}` }),
                },
              )
            ).status;
          }
          expect(last).toBe(429);
        });
      });
    },
  );

  integration(
    "one workspace cannot see or finish another workspace's pairing",
    async () => {
      await withWorkspace({}, async (owner) => {
        const { pairingId } = (
          await json<{ data: { pairingId: string } }>(await startPairing(owner))
        ).data;
        gateway.pairings.get(pairingId)!.state = "authenticated";
        await withWorkspace({}, async (stranger) => {
          expect((await poll(stranger, pairingId)).status).toBe(404);
          expect(
            await stranger.tenantDb
              .selectFrom("channel_accounts")
              .select("id")
              .execute(),
          ).toEqual([]);
        });
        // Still the owner's to finish.
        expect(
          (await json<{ data: PairingView }>(await poll(owner, pairingId))).data
            .state,
        ).toBe("connected");
      });
    },
  );

  integration(
    "a customer's message arrives, and a forged or malformed delivery does not",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);

        const forged = await gateway.deliver(accountId, inbound("900"), {
          secret: "not-this-accounts-secret-not-this-accounts",
        });
        expect(forged.status).toBe(401);
        const malformed = await gateway.deliver(accountId, [
          { eventId: "x", kind: "message.upsert", payload: { nope: true } },
        ]);
        // Authentic but unusable: the gateway is told to drop it, not that
        // it is unauthorized, so one bad event cannot take the account down.
        expect(malformed.status).toBe(422);
        expect(
          await workspace.tenantDb
            .selectFrom("messages")
            .select("id")
            .execute(),
        ).toEqual([]);

        expect((await gateway.deliver(accountId, inbound("901"))).status).toBe(
          200,
        );
        const message = await workspace.tenantDb
          .selectFrom("messages")
          .select([
            "content",
            "from_me",
            "message_type",
            "sender_name",
            "channel_account_id",
            "external_message_id",
            "conversation_id",
            "contact_id",
          ])
          .executeTakeFirstOrThrow();
        expect(message).toMatchObject({
          content: "Do you deliver?",
          from_me: false,
          message_type: "text",
          sender_name: "Ma Hnin",
          channel_account_id: accountId,
          external_message_id: "901",
        });
        // The customer exists as a contact, named, and owns the conversation.
        const contact = await workspace.tenantDb
          .selectFrom("contacts")
          .select(["display_name", "record_kind"])
          .where("id", "=", message.contact_id!)
          .executeTakeFirstOrThrow();
        expect(contact).toEqual({
          display_name: "Ma Hnin",
          record_kind: "customer",
        });

        // The gateway replays after a reconnect. Nothing is duplicated.
        expect((await gateway.deliver(accountId, inbound("901"))).status).toBe(
          200,
        );
        expect(
          await workspace.tenantDb
            .selectFrom("messages")
            .select("id")
            .execute(),
        ).toHaveLength(1);
      });
    },
  );

  integration(
    "an operator's reply reaches the gateway once, addressed to the right chat",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        await gateway.deliver(accountId, inbound("910"));
        const conversation = await workspace.tenantDb
          .selectFrom("conversations")
          .select("id")
          .executeTakeFirstOrThrow();
        gateway.sends = [];

        const send = () =>
          app.request(`/api/conversations/${conversation.id}/messages`, {
            method: "POST",
            headers: { ...workspace.headers, "Idempotency-Key": "reply-1" },
            body: JSON.stringify({ content: "Yes, until 8pm." }),
          });
        const accepted = await send();
        expect(accepted.status).toBe(202);
        // A double click, or a client retry, is the same message.
        expect((await send()).status).toBe(202);

        while ((await dispatchNextChannelOutbound()) > 0) {
          // Drain this workspace's intents.
        }
        const mine = gateway.sends.filter(
          (request) => request.companyId === workspace.companyId,
        );
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatchObject({
          companyId: workspace.companyId,
          conversation: {
            externalThreadId: customer.externalId,
            kind: "direct",
          },
          messageType: "text",
          textContent: "Yes, until 8pm.",
        });
        const reply = await workspace.tenantDb
          .selectFrom("messages")
          .select(["status", "external_message_id", "from_me"])
          .where("from_me", "=", true)
          .executeTakeFirstOrThrow();
        expect(reply.status).toBe("sent");
        expect(reply.external_message_id).toMatch(/^line-out-/);

        // The network reports the same message back, as it does for an echo
        // or when history is imported again. It is still this operator's.
        const sender = async () =>
          (
            await workspace.tenantDb
              .selectFrom("messages")
              .select(["sent_by_user_id", "text_content"])
              .where("from_me", "=", true)
              .execute()
          ).map((row) => [row.sent_by_user_id, row.text_content]);
        const before = await sender();
        expect(before).toHaveLength(1);
        expect(before[0]?.[0]).toBeTruthy();
        expect(
          (
            await gateway.deliver(accountId, [
              {
                eventId: "line:message:echo:1",
                kind: "message.upsert",
                providerOccurredAt: MESSAGE_TIME,
                payload: {
                  conversation: thread,
                  externalMessageId: reply.external_message_id,
                  externalIdentityScope: "line",
                  direction: "outbound",
                  normalizedType: "text",
                  textContent: "Yes, until 8pm.",
                  historySync: true,
                },
              },
            ])
          ).status,
        ).toBe(200);
        expect(await sender()).toEqual(before);
      });
    },
  );

  integration(
    "an inbound photo is fetched from the gateway into this workspace's media",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        const delivered = await gateway.deliver(
          accountId,
          inbound("920", {
            normalizedType: "image",
            textContent: "",
            attachments: [
              {
                ordinal: 0,
                kind: "image",
                status: "pending",
                providerAttachmentId: "sealed-reference-920",
              },
            ],
          }),
        );
        expect(delivered.status).toBe(200);
        let fetched = 0;
        for (let attempt = 0; attempt < 20 && fetched === 0; attempt += 1) {
          fetched = await dispatchNextChannelAttachmentFetch();
        }
        const attachment = await workspace.tenantDb
          .selectFrom("message_attachments")
          .select(["status", "storage_uri", "content_type", "byte_size"])
          .executeTakeFirstOrThrow();
        expect(attachment.status).toBe("available");
        expect(attachment.content_type).toBe("image/png");
        expect(Number(attachment.byte_size)).toBe(PIXEL.byteLength);
        // Stored under this workspace, which is what scopes who can read it.
        expect(attachment.storage_uri).toContain(workspace.companyId);
      });
    },
  );

  integration(
    "a workspace at its plan's limit cannot link another account",
    async () => {
      await withWorkspace({ maxConnections: 1 }, async (workspace) => {
        await link(workspace);
        const refused = await startPairing(workspace);
        expect(refused.status).toBe(402);
        expect(await json(refused)).toMatchObject({
          code: "MAX_CONNECTIONS_EXCEEDED",
          used: 1,
          max: 1,
        });
      });
    },
  );

  integration(
    "a pairing that finishes after the last slot was taken creates nothing",
    async () => {
      await withWorkspace({ maxConnections: 1 }, async (workspace) => {
        // Two codes are on screen at once; both are scanned.
        const first = (
          await json<{ data: { pairingId: string } }>(
            await startPairing(workspace),
          )
        ).data.pairingId;
        const second = (
          await json<{ data: { pairingId: string } }>(
            await startPairing(workspace),
          )
        ).data.pairingId;
        gateway.pairings.get(first)!.state = "authenticated";
        gateway.pairings.get(second)!.state = "authenticated";
        expect(
          (await json<{ data: PairingView }>(await poll(workspace, first))).data
            .state,
        ).toBe("connected");
        const late = await poll(workspace, second);
        expect(late.status).toBe(402);
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("id")
            .execute(),
        ).toHaveLength(1);
        // The gateway was told to let the unused session go.
        expect(gateway.pairings.has(second)).toBe(false);
      });
    },
  );

  integration(
    "pausing stops delivery, resuming rotates the route, removing unlinks",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        const firstUrl = gateway.accounts.get(accountId)!.ingressUrl;
        const firstSecret = gateway.accounts.get(accountId)!.ingressSecret;

        const paused = await app.request(
          `/api/channel-accounts/${accountId}/disconnect`,
          { method: "POST", headers: workspace.headers, body: "{}" },
        );
        expect(paused.status).toBe(200);
        expect(gateway.accounts.get(accountId)!.paused).toBe(true);
        expect(
          (
            await workspace.tenantDb
              .selectFrom("channel_accounts")
              .select("status")
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe("disabled");
        // An event that was already on its way is refused.
        expect((await gateway.deliver(accountId, inbound("930"))).status).toBe(
          404,
        );

        const resumed = await app.request(
          `/api/channel-accounts/${accountId}/resume`,
          { method: "POST", headers: workspace.headers, body: "{}" },
        );
        expect(resumed.status).toBe(200);
        const live = gateway.accounts.get(accountId)!;
        expect(live.paused).toBe(false);
        // The old URL and secret are dead for good, not merely unused.
        expect(live.ingressUrl).not.toBe(firstUrl);
        expect(live.ingressSecret).not.toBe(firstSecret);
        expect((await gateway.deliver(accountId, inbound("931"))).status).toBe(
          200,
        );
        const stale = JSON.stringify({ events: inbound("932") });
        const signed = signGatewayIngress(firstSecret, stale, Date.now());
        expect(
          (
            await app.request(new URL(firstUrl).pathname, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-gateway-timestamp": signed.timestamp,
                "x-gateway-signature": signed.signature,
              },
              body: stale,
            })
          ).status,
        ).toBe(404);

        const removed = await app.request(
          `/api/channel-accounts/${accountId}`,
          { method: "DELETE", headers: workspace.headers },
        );
        expect(await json(removed)).toEqual({
          success: true,
          webhookRemoved: true,
        });
        expect(gateway.removed).toContain(accountId);
        const archived = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select(["status", "archived_at"])
          .executeTakeFirstOrThrow();
        expect(archived.status).toBe("archived");
        expect(archived.archived_at).not.toBeNull();
        expect(
          await workspace.tenantDb
            .selectFrom("channel_account_credentials")
            .select("credential_kind")
            .execute(),
        ).toEqual([]);
        // Its history stays, as it does for every other channel.
        expect(
          await workspace.tenantDb
            .selectFrom("messages")
            .select("id")
            .execute(),
        ).toHaveLength(1);
      });
    },
  );

  integration(
    "a session ended by the network marks the account, which can be linked again",
    async () => {
      await withWorkspace({ maxConnections: 1 }, async (workspace) => {
        const accountId = await link(workspace);
        await gateway.deliver(accountId, inbound("940"));
        const ended = await gateway.deliver(accountId, [
          {
            eventId: `account:${accountId}:ended`,
            kind: "account.status",
            payload: {
              status: "error",
              providerStatus:
                "session_ended:AUTHENTICATION_DIVESTED_BY_OTHER_DEVICE",
            },
          },
        ]);
        expect(ended.status).toBe(200);
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select(["status", "provider_status"])
            .executeTakeFirstOrThrow(),
        ).toEqual({
          status: "error",
          provider_status:
            "session_ended:AUTHENTICATION_DIVESTED_BY_OTHER_DEVICE",
        });

        // Linking again reuses the account: no new slot, same conversations.
        // The workspace is at its limit of one, so this also proves a
        // re-link is not counted as a new connection.
        const relink = await startPairing(workspace, { accountId });
        expect(relink.status).toBe(201);
        const { pairingId } = (
          await json<{ data: { pairingId: string } }>(relink)
        ).data;
        const pairing = gateway.pairings.get(pairingId)!;
        // The same LINE account scans again.
        pairing.externalAccountId = (
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("external_account_id")
            .executeTakeFirstOrThrow()
        ).external_account_id as string;
        pairing.state = "authenticated";
        const done = (
          await json<{ data: PairingView }>(await poll(workspace, pairingId))
        ).data;
        expect(done).toMatchObject({
          state: "connected",
          account: { id: accountId },
        });
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select(["id", "status", "provider_status"])
            .execute(),
        ).toEqual([
          { id: accountId, status: "connected", provider_status: null },
        ]);
        expect((await gateway.deliver(accountId, inbound("941"))).status).toBe(
          200,
        );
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
    "a stored message reported in another thread moves there, with both previews",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        await gateway.deliver(
          accountId,
          inbound("960", { historySync: true, textContent: "about memes" }),
        );
        await gateway.deliver(
          accountId,
          inbound("961", { historySync: true, textContent: "general talk" }),
        );
        // The channel now says message 960 belongs to a thread of its own.
        const topic = {
          ...thread,
          externalThreadId: `${thread.externalThreadId}t40`,
          clientThreadKey: `${thread.clientThreadKey}t40`,
          kind: "group",
          subject: "Memes",
        };
        const placed = (id: string, extra: Record<string, unknown>) =>
          inbound(id, { conversation: topic, ...extra }).map((event) =>
            event.kind === "endpoint.upsert"
              ? event
              : {
                  ...event,
                  eventId: `${event.eventId}:topic`,
                  payload: { ...event.payload, conversation: topic },
                },
          );
        const delivered = await gateway.deliver(
          accountId,
          placed("960", { historySync: true, textContent: "about memes" }),
        );
        expect(delivered.status).toBe(200);

        const rows = await workspace.tenantDb
          .selectFrom("messages")
          .innerJoin(
            "conversations",
            "conversations.id",
            "messages.conversation_id",
          )
          .innerJoin(
            "conversation_states",
            "conversation_states.conversation_id",
            "conversations.id",
          )
          .select([
            "messages.external_message_id as message",
            "conversations.external_thread_id as thread",
            "conversation_states.last_message_preview as preview",
          ])
          .orderBy("messages.external_message_id")
          .execute();
        expect(rows).toEqual([
          {
            message: "960",
            thread: topic.externalThreadId,
            preview: "about memes",
          },
          {
            message: "961",
            thread: thread.externalThreadId,
            preview: "general talk",
          },
        ]);
      });
    },
  );

  integration(
    "imported history is stored and previewed without unread counts or cases",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        // 99 characters and then an emoji: a preview cut at 100 UTF-16 units
        // lands inside the emoji, which PostgreSQL rejects as invalid UTF-8.
        const text = `${"a".repeat(99)}😀 and the rest`;
        const delivered = await gateway.deliver(
          accountId,
          inbound("950", { historySync: true, textContent: text }),
        );
        expect(delivered.status).toBe(200);
        // Marked on the row, which is what lets the realtime event tell
        // clients not to ring for it.
        expect(
          await workspace.tenantDb
            .selectFrom("messages")
            .select(["content", "metadata"])
            .execute(),
        ).toEqual([{ content: text, metadata: { historySync: true } }]);
        const state = await workspace.tenantDb
          .selectFrom("conversation_states")
          .select(["unread_count", "last_message_preview"])
          .executeTakeFirstOrThrow();
        expect(state.unread_count).toBe(0);
        expect(state.last_message_preview).toBe(`${"a".repeat(99)}😀`);
        expect(
          await workspace.tenantDb
            .selectFrom("conversation_cases")
            .select("id")
            .execute(),
        ).toEqual([]);

        // A live message after the import behaves as usual.
        await gateway.deliver(accountId, inbound("951"));
        expect(
          (
            await workspace.tenantDb
              .selectFrom("conversation_states")
              .select("unread_count")
              .executeTakeFirstOrThrow()
          ).unread_count,
        ).toBe(1);
      });
    },
  );

  integration(
    "a group is its own conversation: listed with groups, kept out of a member's thread",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        // The customer writes directly, and also in a group they belong to.
        await gateway.deliver(accountId, inbound("960"));
        const group = {
          externalThreadId: "cgroup00000000000000000000000000001",
          clientThreadKey: "line:cgroup00000000000000000000000000001",
          kind: "group",
          subject: "Regulars",
        };
        const delivered = await gateway.deliver(accountId, [
          {
            eventId: "line:conversation:group:1",
            kind: "conversation.upsert",
            payload: { conversation: group },
          },
          {
            eventId: "line:message:961:1",
            kind: "message.upsert",
            providerOccurredAt: MESSAGE_TIME,
            payload: {
              conversation: group,
              externalMessageId: "961",
              externalIdentityScope: "line",
              direction: "inbound",
              sender: customer,
              normalizedType: "sticker",
            },
          },
        ]);
        expect(delivered.status).toBe(200);

        const list = async (query: string) =>
          (
            await json<{
              data: {
                type: string;
                conversation?: {
                  kind: string;
                  subject: string | null;
                  lastMessagePreview: string | null;
                };
              }[];
            }>(
              await app.request(`/api/inbox?conversationStatus=all&${query}`, {
                headers: workspace.headers,
              }),
            )
          ).data;
        // The Groups view: channel groups and nothing else. A sticker has
        // no text, and the row still says what was last sent.
        const groups = await list("channelGroupsOnly=true");
        expect(groups).toHaveLength(1);
        expect(groups[0]?.conversation).toMatchObject({
          kind: "group",
          subject: "Regulars",
          lastMessagePreview: "Sticker",
        });
        // The same person's direct thread does not absorb the group.
        const contactId = (
          await workspace.tenantDb
            .selectFrom("contacts")
            .select("id")
            .executeTakeFirstOrThrow()
        ).id;
        const chats = await json<{ data: { chats: unknown[] } }>(
          await app.request(`/api/contacts/${contactId}/chats`, {
            headers: workspace.headers,
          }),
        );
        expect(chats.data.chats).toHaveLength(1);
      });
    },
  );

  integration(
    "the first reply in an imported conversation is sent, in a direct chat and in a group",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        // Imported history opens no case, so nothing is "open" to reply into.
        await gateway.deliver(accountId, inbound("970", { historySync: true }));
        const group = {
          externalThreadId: "cgroup00000000000000000000000000002",
          clientThreadKey: "line:cgroup00000000000000000000000000002",
          kind: "group",
          subject: "Suppliers",
        };
        await gateway.deliver(accountId, [
          {
            eventId: "line:message:971:1",
            kind: "message.upsert",
            providerOccurredAt: MESSAGE_TIME,
            payload: {
              conversation: group,
              externalMessageId: "971",
              externalIdentityScope: "line",
              direction: "inbound",
              sender: customer,
              normalizedType: "text",
              textContent: "Stock arrives Friday",
              historySync: true,
            },
          },
        ]);
        expect(
          await workspace.tenantDb
            .selectFrom("conversation_cases")
            .select("id")
            .execute(),
        ).toEqual([]);
        gateway.sends = [];
        const conversations = await workspace.tenantDb
          .selectFrom("conversations")
          .select(["id", "kind"])
          .orderBy("kind")
          .execute();
        expect(conversations.map((row) => row.kind)).toEqual([
          "direct",
          "group",
        ]);
        for (const conversation of conversations) {
          const sent = await app.request(
            `/api/conversations/${conversation.id}/messages`,
            {
              method: "POST",
              headers: {
                ...workspace.headers,
                "Idempotency-Key": `first-${conversation.kind}`,
              },
              body: JSON.stringify({ content: `Hello ${conversation.kind}` }),
            },
          );
          expect(sent.status).toBe(202);
        }
        while ((await dispatchNextChannelOutbound()) > 0) {
          // Drain this workspace's intents.
        }
        expect(
          gateway.sends
            .filter((request) => request.companyId === workspace.companyId)
            .map((request) => request.textContent)
            .sort(),
        ).toEqual(["Hello direct", "Hello group"]);
        // Each reply started its conversation's first case.
        expect(
          await workspace.tenantDb
            .selectFrom("conversation_cases")
            .select("status")
            .execute(),
        ).toEqual([{ status: "open" }, { status: "open" }]);
      });
    },
  );

  integration(
    "a reaction made on the network shows on its message and can be taken back",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        await gateway.deliver(accountId, inbound("980"));
        const reaction = (kind: string, eventId: string, emoji: string) => ({
          eventId,
          kind,
          payload: {
            conversation: thread,
            messageExternalId: "980",
            messageIdentityScope: "line",
            externalReactionId: `line:980:${customer.externalId}`,
            externalEventScope: "line",
            reactor: customer,
            emoji,
          },
        });
        const reactions = () =>
          workspace.tenantDb
            .selectFrom("message_reactions")
            .select("emoji")
            .execute();
        expect(
          (
            await gateway.deliver(accountId, [
              reaction("reaction.upsert", "r:1", "👍"),
            ])
          ).status,
        ).toBe(200);
        expect(await reactions()).toEqual([{ emoji: "👍" }]);
        // One reaction per person: changing it replaces the first.
        await gateway.deliver(accountId, [
          reaction("reaction.upsert", "r:2", "❤️"),
        ]);
        expect(await reactions()).toEqual([{ emoji: "❤️" }]);
        await gateway.deliver(accountId, [
          reaction("reaction.delete", "r:3", "❤️"),
        ]);
        expect(await reactions()).toEqual([]);
      });
    },
  );

  integration(
    "adding a contact opens a conversation with someone new, and the first message is sent",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        const add = (body: Record<string, unknown>) =>
          app.request(`/api/channel-accounts/${accountId}/contacts`, {
            method: "POST",
            headers: workspace.headers,
            body: JSON.stringify(body),
          });

        // Only by a kind of lookup the channel itself offers.
        expect(
          (await add({ kind: "phone", value: "+66812345678" })).status,
        ).toBe(400);
        const missing = await add({ kind: "handle", value: "nobody" });
        expect(missing.status).toBe(404);
        expect(await json(missing)).toMatchObject({
          code: "CONTACT_NOT_FOUND",
        });
        expect(
          await workspace.tenantDb
            .selectFrom("conversations")
            .select("id")
            .execute(),
        ).toEqual([]);

        const added = await add({ kind: "handle", value: "kozaw" });
        expect(added.status).toBe(201);
        const { data } = await json<{
          data: { conversationId: string; displayName: string };
        }>(added);
        expect(data.displayName).toBe("Ko Zaw");
        expect(gateway.lookups.at(-1)).toMatchObject({
          companyId: workspace.companyId,
          kind: "handle",
          value: "kozaw",
        });
        // Adding the same person again finds the conversation that exists.
        const again = await json<{ data: { conversationId: string } }>(
          await add({ kind: "handle", value: "kozaw" }),
        );
        expect(again.data.conversationId).toBe(data.conversationId);
        expect(
          await workspace.tenantDb
            .selectFrom("conversations")
            .select(["id", "kind"])
            .execute(),
        ).toEqual([{ id: data.conversationId, kind: "direct" }]);

        // It is listed, under the person's name, before anything is said.
        const inbox = await json<{
          data: { conversation?: { id: string; subject: string | null } }[];
        }>(
          await app.request("/api/inbox?conversationStatus=all", {
            headers: workspace.headers,
          }),
        );
        expect(inbox.data.map((row) => row.conversation?.subject)).toEqual([
          "Ko Zaw",
        ]);

        // And the first message goes out to them.
        gateway.sends = [];
        const sent = await app.request(
          `/api/conversations/${data.conversationId}/messages`,
          {
            method: "POST",
            headers: { ...workspace.headers, "Idempotency-Key": "first-hello" },
            body: JSON.stringify({ content: "Hello Ko Zaw" }),
          },
        );
        expect(sent.status).toBe(202);
        while ((await dispatchNextChannelOutbound()) > 0) {
          // Drain this workspace's intents.
        }
        const mine = gateway.sends.filter(
          (request) => request.companyId === workspace.companyId,
        );
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatchObject({
          textContent: "Hello Ko Zaw",
          conversation: { kind: "direct" },
        });
      });
    },
  );

  integration("a failed send can be retried, as the same message", async () => {
    await withWorkspace({}, async (workspace) => {
      const accountId = await link(workspace);
      await gateway.deliver(accountId, inbound("990"));
      const { id: conversationId } = await workspace.tenantDb
        .selectFrom("conversations")
        .select("id")
        .executeTakeFirstOrThrow();
      const drain = async () => {
        while ((await dispatchNextChannelOutbound()) > 0) {
          // Drain this workspace's intents.
        }
      };
      const outgoing = () =>
        workspace.tenantDb
          .selectFrom("messages")
          .select(["id", "status"])
          .where("from_me", "=", true)
          .execute();

      gateway.sends = [];
      gateway.refuseNextSend = "telegram_photo_ext_invalid";
      const sent = await app.request(
        `/api/conversations/${conversationId}/messages`,
        {
          method: "POST",
          headers: { ...workspace.headers, "Idempotency-Key": "will-fail" },
          body: JSON.stringify({ content: "Here it is" }),
        },
      );
      expect(sent.status).toBe(202);
      await drain();
      const [failed] = await outgoing();
      expect(failed?.status).toBe("failed");

      const retry = () =>
        app.request(`/api/messages/${failed!.id}/retry`, {
          method: "POST",
          headers: workspace.headers,
          body: "{}",
        });
      const retried = await retry();
      expect(retried.status).toBe(200);
      expect(await json(retried)).toMatchObject({
        success: true,
        message: { id: failed!.id, conversationId },
      });
      await drain();
      // The same message went out; no second copy was written.
      const after = await outgoing();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: failed!.id });
      expect(after[0]?.status).not.toBe("failed");
      const attempts = gateway.sends.filter(
        (request) => request.companyId === workspace.companyId,
      );
      expect(attempts).toHaveLength(2);
      // The intent is the same message; the attempt key is what tells a
      // gateway that a person asked for it to be sent again.
      expect(attempts[0]?.intentId).toBe(attempts[1]?.intentId);
      expect(typeof attempts[1]?.attemptKey).toBe("string");
      expect(attempts[1]?.attemptKey).not.toBe(attempts[0]?.attemptKey);
      // A message that went out cannot be retried into a duplicate.
      expect((await retry()).status).toBe(400);
    });
  });

  integration(
    "a conversation the account has left is out of the inbox until it is back",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        await gateway.deliver(accountId, inbound("980"));
        const { id: conversationId } = await workspace.tenantDb
          .selectFrom("conversations")
          .select("id")
          .executeTakeFirstOrThrow();
        const own = {
          externalId: "Uself000000000000000000000000001",
          identityScope: "line-user",
          endpointKind: "person",
          displayName: "The shop",
        };
        const left = (conversation: typeof thread, round: number) => [
          {
            eventId: `line:membership:${conversation.externalThreadId}:${round}`,
            kind: "participant.remove",
            payload: { conversation, endpoint: own, isSelf: true },
          },
        ];
        const state = async () =>
          (
            await json<{ data: { leftConversation: boolean } }>(
              await app.request(`/api/conversations/${conversationId}`, {
                headers: workspace.headers,
              }),
            )
          ).data.leftConversation;
        const listed = async () =>
          (
            await json<{ data: Array<{ id: string }> }>(
              await app.request("/api/conversations", {
                headers: workspace.headers,
              }),
            )
          ).data.map((conversation) => conversation.id);
        const send = (key: string) =>
          app.request(`/api/conversations/${conversationId}/messages`, {
            method: "POST",
            headers: { ...workspace.headers, "Idempotency-Key": key },
            body: JSON.stringify({ content: "Hello" }),
          });

        expect(await state()).toBe(false);
        expect(await listed()).toEqual([conversationId]);
        expect((await gateway.deliver(accountId, left(thread, 1))).status).toBe(
          200,
        );
        // It is out of the inbox, with its messages kept.
        expect(await listed()).toEqual([]);
        expect(
          await workspace.tenantDb
            .selectFrom("messages")
            .select("id")
            .where("conversation_id", "=", conversationId)
            .execute(),
        ).toHaveLength(1);
        expect((await send("after-leaving")).status).toBe(404);
        expect(
          await workspace.tenantDb
            .selectFrom("outbound_message_intents")
            .select("id")
            .execute(),
        ).toEqual([]);

        // Leaving a group the inbox never held does not make it appear.
        const unseen = {
          externalThreadId: "Cunseen0000000000000000000000001",
          clientThreadKey: "line:Cunseen0000000000000000000000001",
          kind: "group",
        };
        expect((await gateway.deliver(accountId, left(unseen, 1))).status).toBe(
          200,
        );
        expect(
          await workspace.tenantDb
            .selectFrom("conversations")
            .select("id")
            .execute(),
        ).toHaveLength(1);

        // Back in: the same endpoint is reported as a participant again.
        await gateway.deliver(accountId, [
          {
            eventId: `line:membership:${thread.externalThreadId}:back`,
            kind: "participant.upsert",
            payload: {
              conversation: thread,
              endpoint: own,
              participantKind: "account",
              role: "member",
              isSelf: true,
            },
          },
        ]);
        expect(await state()).toBe(false);
        expect(await listed()).toEqual([conversationId]);
      });
    },
  );

  integration(
    "a contact who has not accepted yet cannot be written to, by any road",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        const add = async (value: string) =>
          (
            await json<{
              data: { conversationId: string; awaitingAcceptance: boolean };
            }>(
              await app.request(`/api/channel-accounts/${accountId}/contacts`, {
                method: "POST",
                headers: workspace.headers,
                body: JSON.stringify({ kind: "handle", value }),
              }),
            )
          ).data;
        const send = (conversationId: string, key: string) =>
          app.request(`/api/conversations/${conversationId}/messages`, {
            method: "POST",
            headers: { ...workspace.headers, "Idempotency-Key": key },
            body: JSON.stringify({ content: "Hello" }),
          });
        const detail = async (conversationId: string) =>
          (
            await json<{ data: { awaitingAcceptance: boolean } }>(
              await app.request(`/api/conversations/${conversationId}`, {
                headers: workspace.headers,
              }),
            )
          ).data.awaitingAcceptance;
        const endpointOf = (value: string) => ({
          externalId: `Ufound${value.padEnd(28, "0")}`,
          identityScope: "line-user",
          endpointKind: "person",
          displayName: "Ko Zaw",
        });
        const threadOf = (value: string) => ({
          externalThreadId: endpointOf(value).externalId,
          clientThreadKey: `line:${endpointOf(value).externalId}`,
          kind: "direct",
        });

        // Locked from the moment the conversation exists.
        const first = await add("askone");
        expect(first.awaitingAcceptance).toBe(true);
        expect(await detail(first.conversationId)).toBe(true);
        gateway.sends = [];
        const refused = await send(first.conversationId, "too-early");
        expect(refused.status).toBe(409);
        expect(await json(refused)).toMatchObject({
          code: "RECIPIENT_PENDING",
        });
        // Nothing was stored or queued, so nothing can leak out later.
        expect(
          await workspace.tenantDb
            .selectFrom("outbound_message_intents")
            .select("id")
            .execute(),
        ).toEqual([]);
        expect(
          await workspace.tenantDb
            .selectFrom("messages")
            .select("id")
            .execute(),
        ).toEqual([]);

        // The network reports that they accepted: now it can be written to.
        expect(
          (
            await gateway.deliver(accountId, [
              {
                eventId: "accepted:askone",
                kind: "endpoint.state",
                payload: {
                  endpoint: endpointOf("askone"),
                  reachability: "reachable",
                },
              },
            ])
          ).status,
        ).toBe(200);
        expect(await detail(first.conversationId)).toBe(false);
        expect((await send(first.conversationId, "after-accept")).status).toBe(
          202,
        );

        // Adding them again must not lock an accepted conversation.
        expect((await add("askone")).awaitingAcceptance).toBe(false);

        // Someone who writes first has accepted, whatever the network says.
        const second = await add("asktwo");
        expect(second.awaitingAcceptance).toBe(true);
        await gateway.deliver(accountId, [
          {
            eventId: "line:message:990:1",
            kind: "message.upsert",
            providerOccurredAt: MESSAGE_TIME,
            payload: {
              conversation: threadOf("asktwo"),
              externalMessageId: "990",
              externalIdentityScope: "line",
              direction: "inbound",
              sender: endpointOf("asktwo"),
              normalizedType: "text",
              textContent: "Hi, who is this?",
            },
          },
        ]);
        expect(await detail(second.conversationId)).toBe(false);

        // A message already queued when the person turns out to be pending
        // (a schedule or an automation queues by another road) is stopped
        // at the dispatcher rather than sent.
        const third = await add("three");
        expect(third.awaitingAcceptance).toBe(false);
        expect((await send(third.conversationId, "queued")).status).toBe(202);
        await gateway.deliver(accountId, [
          {
            eventId: "pending:three",
            kind: "endpoint.state",
            payload: { endpoint: endpointOf("three"), reachability: "pending" },
          },
        ]);
        gateway.sends = [];
        while ((await dispatchNextChannelOutbound()) > 0) {
          // Drain this workspace's intents.
        }
        expect(
          gateway.sends
            .filter((request) => request.companyId === workspace.companyId)
            .map((request) => request.textContent),
        ).toEqual(["Hello"]);
      });
    },
  );

  integration(
    "a report that carries no name does not erase the name already known",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        const named = {
          externalThreadId: "cnamedgroup0000000000000000000000001",
          clientThreadKey: "line:cnamedgroup0000000000000000000000001",
          kind: "group",
          subject: "Weekend market",
        };
        const member = {
          externalId: "Umember00000000000000000000000001",
          identityScope: "line-user",
          endpointKind: "person",
          displayName: "Daw Mya",
        };
        const message = (
          id: string,
          conversation: Record<string, unknown>,
          sender: Record<string, unknown>,
        ) => [
          {
            eventId: `line:message:${id}:1`,
            kind: "message.upsert",
            providerOccurredAt: new Date().toISOString(),
            payload: {
              conversation,
              externalMessageId: id,
              externalIdentityScope: "line",
              direction: "inbound",
              sender,
              normalizedType: "text",
              textContent: `message ${id}`,
            },
          },
        ];
        await gateway.deliver(accountId, message("n1", named, member));
        // A network does not always say what a group is called or who a
        // sender is: this message names both only by ID.
        const { subject: _subject, ...unnamedThread } = named;
        const { displayName: _name, ...unnamedMember } = member;
        expect(
          (
            await gateway.deliver(
              accountId,
              message("n2", unnamedThread, unnamedMember),
            )
          ).status,
        ).toBe(200);
        expect(
          (
            await workspace.tenantDb
              .selectFrom("conversations")
              .select("subject")
              .where("external_thread_id", "=", named.externalThreadId)
              .executeTakeFirstOrThrow()
          ).subject,
        ).toBe("Weekend market");
        expect(
          (
            await workspace.tenantDb
              .selectFrom("contact_endpoints")
              .select("display_name")
              .where("external_id", "=", member.externalId)
              .executeTakeFirstOrThrow()
          ).display_name,
        ).toBe("Daw Mya");
        // A real rename still takes effect.
        await gateway.deliver(
          accountId,
          message("n3", { ...named, subject: "Sunday market" }, member),
        );
        expect(
          (
            await workspace.tenantDb
              .selectFrom("conversations")
              .select("subject")
              .where("external_thread_id", "=", named.externalThreadId)
              .executeTakeFirstOrThrow()
          ).subject,
        ).toBe("Sunday market");
      });
    },
  );

  integration(
    "older messages are fetched from the gateway on request",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        await gateway.deliver(accountId, inbound("950"));
        const conversation = await workspace.tenantDb
          .selectFrom("conversations")
          .select("id")
          .executeTakeFirstOrThrow();
        const texts = async () =>
          (
            await workspace.tenantDb
              .selectFrom("messages")
              .select(["text_content", "metadata"])
              .where("conversation_id", "=", conversation.id)
              .orderBy("timestamp", "asc")
              .execute()
          ).map((row) => row.text_content);
        const request = () =>
          app.request(`/api/conversations/${conversation.id}/history`, {
            method: "POST",
            headers: workspace.headers,
            body: "{}",
          });
        const settle = async (expected: number) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            if (gateway.historyRequests.length >= expected) {
              // The request has been made; give its announcement a moment.
              await new Promise((resolve) => setTimeout(resolve, 150));
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error("the gateway was never asked for history");
        };
        gateway.historyRequests = [];

        const first = await request();
        expect(first.status).toBe(202);
        expect(await json(first)).toMatchObject({
          data: { queued: true, remoteHistoryStatus: "requesting" },
        });
        await settle(1);
        // Asked for what comes before the oldest message held, in this
        // workspace's conversation.
        expect(gateway.historyRequests[0]).toMatchObject({
          companyId: workspace.companyId,
          conversation: { externalThreadId: customer.externalId },
          beforeExternalMessageId: "950",
          limit: 50,
        });
        const afterFirst = await texts();
        expect(afterFirst.slice(0, 2)).toEqual(["older 948", "older 949"]);
        expect(afterFirst).toHaveLength(3);
        // Older messages are history: no unread count, no case.
        expect(
          await workspace.tenantDb
            .selectFrom("conversation_cases")
            .select("id")
            .where("conversation_id", "=", conversation.id)
            .execute(),
        ).toHaveLength(1);

        // A reply shows what it replies to, found within this account.
        await gateway.deliver(accountId, [
          {
            eventId: "line:message:951:1",
            kind: "message.upsert",
            providerOccurredAt: new Date().toISOString(),
            payload: {
              conversation: thread,
              externalMessageId: "951",
              externalIdentityScope: "line",
              direction: "inbound",
              sender: customer,
              normalizedType: "text",
              textContent: "about that older one",
              replyToExternalMessageId: "948",
            },
          },
        ]);
        const page = await json<{
          data: {
            messages: {
              content: string;
              replyToMessage?: { content?: string } | null;
            }[];
          };
        }>(
          await app.request(
            `/api/conversations/${conversation.id}/messages?limit=50`,
            { headers: workspace.headers },
          ),
        );
        expect(
          page.data.messages.find(
            (message) => message.content === "about that older one",
          )?.replyToMessage?.content,
        ).toBe("older 948");

        // The next request starts from the new oldest message, and finds
        // the beginning.
        expect((await request()).status).toBe(202);
        await settle(2);
        expect(gateway.historyRequests[1]).toMatchObject({
          beforeExternalMessageId: "948",
        });
        expect(await texts()).toHaveLength(4);

        // A gateway failure is not an error for the request that queued it,
        // and leaves the thread as it was.
        gateway.historyFails = true;
        expect((await request()).status).toBe(202);
        await settle(3);
        gateway.historyFails = false;
        expect(await texts()).toHaveLength(4);
      });
    },
  );

  integration(
    "profile pictures are fetched from the gateway, and only real images kept",
    async () => {
      await withWorkspace({}, async (workspace) => {
        const accountId = await link(workspace);
        const person = (suffix: string) => ({
          externalId: `Uavatar000000000000000000000000000${suffix}`,
          identityScope: "line-user",
          endpointKind: "person",
          displayName: `Person ${suffix}`,
        });
        for (const suffix of ["1", "2", "3"]) {
          await gateway.deliver(accountId, [
            {
              eventId: `line:endpoint:avatar:${suffix}`,
              kind: "endpoint.upsert",
              payload: {
                endpoint: person(suffix),
                verificationState: "provider_verified",
              },
            },
          ]);
        }
        gateway.avatarRequests = [];
        // The worker takes one endpoint per workspace per pass, across every
        // workspace; keep going until this one's three have been asked for.
        for (let pass = 0; pass < 200; pass++) {
          if (
            gateway.avatarRequests.filter((id) => id.startsWith("Uavatar"))
              .length >= 3
          ) {
            break;
          }
          await dispatchNextEndpointAvatar();
        }
        const rows = await workspace.tenantDb
          .selectFrom("contact_endpoints")
          .select(["external_id", "avatar_url", "avatar_fetched_at"])
          .where("external_id", "like", "Uavatar%")
          .orderBy("external_id")
          .execute();
        expect(rows).toHaveLength(3);
        // A real picture is stored under this workspace.
        expect(rows[0]?.avatar_url).toContain(workspace.companyId);
        expect(rows[0]?.avatar_url).toMatch(/\.png$/);
        // No picture, and something that only claims to be one: nothing kept.
        expect(rows[1]?.avatar_url).toBeNull();
        expect(rows[2]?.avatar_url).toBeNull();
        // A group that person is in does not borrow their face: only a
        // direct conversation has a counterpart.
        const groupThread = {
          externalThreadId: "cavatargroup000000000000000000000001",
          clientThreadKey: "line:cavatargroup000000000000000000000001",
          kind: "group",
          subject: "Regulars",
        };
        const directThread = {
          externalThreadId: person("1").externalId,
          clientThreadKey: `line:${person("1").externalId}`,
          kind: "direct",
        };
        for (const [id, conversation] of [
          ["g", groupThread],
          ["d", directThread],
        ] as const) {
          await gateway.deliver(accountId, [
            {
              eventId: `line:message:avatar:${id}`,
              kind: "message.upsert",
              providerOccurredAt: MESSAGE_TIME,
              payload: {
                conversation,
                externalMessageId: `avatar-${id}`,
                externalIdentityScope: "line",
                direction: "inbound",
                sender: person("1"),
                normalizedType: "text",
                textContent: "hello",
              },
            },
          ]);
        }
        const listed = (
          await json<{
            data: {
              kind: string;
              counterpart?: { avatarUrl: string | null } | null;
            }[];
          }>(
            await app.request("/api/conversations?limit=50", {
              headers: workspace.headers,
            }),
          )
        ).data;
        expect(
          listed.find((row) => row.kind === "group")?.counterpart?.avatarUrl ??
            null,
        ).toBeNull();
        expect(
          listed.find((row) => row.kind === "direct")?.counterpart?.avatarUrl,
        ).toBeTruthy();

        // The group has a picture of its own, fetched the same way.
        for (let pass = 0; pass < 200; pass++) {
          if (
            gateway.avatarRequests.includes(
              `thread:${groupThread.externalThreadId}`,
            )
          ) {
            break;
          }
          await dispatchNextEndpointAvatar();
        }
        const pictured = (
          await json<{
            data: {
              kind: string;
              counterpart?: { avatarUrl: string | null } | null;
            }[];
          }>(
            await app.request("/api/conversations?limit=50", {
              headers: workspace.headers,
            }),
          )
        ).data;
        expect(
          pictured.find((row) => row.kind === "group")?.counterpart?.avatarUrl,
        ).toBeTruthy();
        expect(
          (
            await workspace.tenantDb
              .selectFrom("conversations")
              .select("avatar_url")
              .where("kind", "=", "group")
              .executeTakeFirstOrThrow()
          ).avatar_url,
        ).toContain(workspace.companyId);

        // Once that person is a customer, their inbox row and profile keep
        // the picture rather than falling back to initials.
        const direct = await workspace.tenantDb
          .selectFrom("conversations")
          .select(["id", "legacy_contact_id"])
          .where("external_thread_id", "=", person("1").externalId)
          .executeTakeFirstOrThrow();
        if (!direct.legacy_contact_id) {
          // Replying is what turns a channel thread into a customer row.
          await app.request(`/api/conversations/${direct.id}/messages`, {
            method: "POST",
            headers: { ...workspace.headers, "Idempotency-Key": "avatar-1" },
            body: JSON.stringify({ content: "Hello" }),
          });
        }
        const contactId = (
          await workspace.tenantDb
            .selectFrom("conversations")
            .select("legacy_contact_id")
            .where("id", "=", direct.id)
            .executeTakeFirstOrThrow()
        ).legacy_contact_id;
        expect(contactId).toBeTruthy();
        {
          const inbox = await json<{
            data: {
              type: string;
              contact?: { id: string; profilePictureUrl?: string | null };
            }[];
          }>(
            await app.request("/api/inbox?limit=50", {
              headers: workspace.headers,
            }),
          );
          expect(
            inbox.data.find((row) => row.contact?.id === contactId)?.contact
              ?.profilePictureUrl,
          ).toBeTruthy();
          const profile = await json<{
            data: { profilePictureUrl: string | null };
          }>(
            await app.request(`/api/contacts/${contactId}`, {
              headers: workspace.headers,
            }),
          );
          expect(profile.data.profilePictureUrl).toBeTruthy();
        }

        // All three were attempted once and will not be asked again soon.
        expect(rows.every((row) => row.avatar_fetched_at)).toBe(true);
        const asked = gateway.avatarRequests.length;
        await dispatchNextEndpointAvatar();
        expect(
          gateway.avatarRequests
            .slice(asked)
            .filter((id) => id.startsWith("Uavatar")),
        ).toEqual([]);
      });
    },
  );

  integration("every request to the gateway was signed", () => {
    expect(gateway.unsigned).toBe(0);
  });
});
