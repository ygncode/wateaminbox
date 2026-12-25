import { signMetaPayload } from "@wateaminbox/adapter-meta";
import {
  db,
  reconcileChannelSpineConcurrentIndexes,
  type TenantDatabase,
} from "@wateaminbox/database";
import { DEFAULT_SLA_WEEKLY_SCHEDULE } from "@wateaminbox/shared";
import { type Kysely, sql } from "kysely";

/**
 * Shared scaffolding for integration tests of the Meta channels.
 *
 * Importing this module configures a Meta app in the environment, so it has
 * to be imported before anything that reads `lib/env.ts`; the application is
 * then loaded with {@link loadMetaTestApp}. Each integration file runs in
 * its own process, which keeps the configuration contained.
 *
 * Nothing here is a real credential.
 */
export const META_TEST_APP = {
  appId: "1234567890123456",
  appSecret: "0123456789abcdef0123456789abcdef",
  verifyToken: "integration-verify-token-0001",
  graphVersion: "v24.0",
} as const;

process.env.META_APP_ID = META_TEST_APP.appId;
process.env.META_APP_SECRET = META_TEST_APP.appSecret;
process.env.META_WEBHOOK_VERIFY_TOKEN = META_TEST_APP.verifyToken;
process.env.META_GRAPH_API_VERSION = META_TEST_APP.graphVersion;
process.env.CHANNEL_INGRESS_PUBLIC_URL = "https://inbox.example.test";

const PASSWORD = "Meta-test-123!";

/** Load the application after the environment above is in place. */
export async function loadMetaTestApp() {
  const [{ app }, tenant, password, ingest] = await Promise.all([
    import("../../../app.js"),
    import("../../../services/tenant.service.js"),
    import("../../../lib/password.js"),
    import("../../../services/meta-ingest.service.js"),
  ]);
  // A webhook normally applies events for a few seconds and leaves the rest
  // to the retry queue. Tests read what a delivery stored as soon as it is
  // answered, so here every event is applied before the answer.
  ingest.metaIngestSettings.applyBudgetMs = 120_000;
  return { app, ...tenant, hashPassword: password.hashPassword };
}

type MetaTestApp = Awaited<ReturnType<typeof loadMetaTestApp>>;

export interface MetaTestWorkspace {
  companyId: string;
  userId: string;
  headers: Record<string, string>;
  tenantDb: Kysely<TenantDatabase>;
}

/**
 * Run `run` inside a throwaway workspace that has neutral write authority
 * and the given providers enabled (`meta_cloud` by default), then remove
 * every trace of it.
 */
export async function withMetaWorkspace(
  loaded: MetaTestApp,
  options: { maxConnections?: number; providers?: string[] },
  run: (workspace: MetaTestWorkspace) => Promise<void>,
): Promise<void> {
  const companyId = crypto.randomUUID();
  const schemaName = loaded.getSchemaName(companyId);
  const userId = crypto.randomUUID();
  const email = `meta-${userId}@example.com`;
  const providers = options.providers ?? ["meta_cloud"];
  try {
    await db
      .insertInto("users")
      .values({
        id: userId,
        email,
        password_hash: await loaded.hashPassword(PASSWORD),
        email_verified_at: new Date(),
      })
      .execute();
    await db
      .insertInto("companies")
      .values({
        id: companyId,
        name: "Meta integration",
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
        neutral_read_revision: "meta-test",
        write_authority: "neutral",
        write_authority_revision: "meta-test",
        enabled_providers: sql<
          string[]
        >`${sql.raw(`ARRAY[${providers.map((p) => `'${p}'`).join(",")}]`)}::text[]`,
        provider_enable_revision: "meta-test",
        revision: "1",
        created_by: userId,
        updated_by: userId,
      })
      .execute();
    await loaded.createTenantSchema(companyId);
    await reconcileChannelSpineConcurrentIndexes(db, schemaName);
    const login = await loaded.app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    if (login.status !== 200) throw new Error("test login failed");
    const { tokens } = (await login.json()) as {
      tokens: { accessToken: string };
    };
    await run({
      companyId,
      userId,
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        "x-company-id": companyId,
        "content-type": "application/json",
      },
      tenantDb: loaded.getTenantConnection(companyId),
    });
  } finally {
    await loaded.clearTenantConnection(companyId);
    await sql`DELETE FROM public.channel_external_bindings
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

/** Deliver a webhook the way Meta does: signed with the app secret. */
export async function postMetaWebhook(
  loaded: MetaTestApp,
  body: unknown,
  options: { secret?: string; signature?: string | null } = {},
): Promise<Response> {
  const raw = JSON.stringify(body);
  const signature =
    options.signature === undefined
      ? signMetaPayload(raw, options.secret ?? META_TEST_APP.appSecret)
      : options.signature;
  return loaded.app.request("/api/channel-ingress/meta", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(signature ? { "x-hub-signature-256": signature } : {}),
    },
    body: raw,
  });
}

export interface MetaGraphCall {
  method: string;
  /** Path below the version, e.g. `1234/messages`. */
  path: string;
  query: URLSearchParams;
  /** The bearer token the request carried. */
  token: string;
  body: unknown;
}

type GraphHandler = (
  call: MetaGraphCall,
) => Response | Promise<Response> | undefined | Promise<Response | undefined>;

/**
 * Stand in for Meta at the network edge, so the real Graph client, modules,
 * routes and dispatcher all run.
 *
 * Every request to a Graph origin is recorded and offered to `handler`;
 * returning nothing answers 404 the way Graph does for an unknown object.
 * Requests to any other host go to the real network (object storage). Call
 * `restore()` in `afterAll`.
 */
export function installFakeMetaGraph(
  handler: GraphHandler,
  /**
   * Answers downloads from Meta's media hosts (`*.fbsbx.com`, `*.fbcdn.net`,
   * `*.cdninstagram.com`). Without it they answer 404; they never reach the
   * real network.
   */
  media?: (url: URL, token: string) => Response | Promise<Response>,
): {
  calls: MetaGraphCall[];
  restore(): void;
} {
  const realFetch = globalThis.fetch;
  const calls: MetaGraphCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (/\.(fbsbx\.com|fbcdn\.net|cdninstagram\.com)$/.test(url.hostname)) {
      const token = (
        ((init?.headers ?? {}) as Record<string, string>).authorization ?? ""
      ).replace(/^Bearer /, "");
      return media ? media(url, token) : new Response(null, { status: 404 });
    }
    if (
      url.origin !== "https://graph.facebook.com" &&
      url.origin !== "https://graph.instagram.com"
    ) {
      return realFetch(input, init);
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: MetaGraphCall = {
      method: init?.method ?? "GET",
      path: url.pathname.replace(/^\/v\d+\.\d+\//, ""),
      query: url.searchParams,
      token: (headers.authorization ?? "").replace(/^Bearer /, ""),
      body:
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as unknown)
          : init?.body,
    };
    calls.push(call);
    const response = await handler(call);
    return (
      response ??
      Response.json(
        {
          error: {
            code: 100,
            type: "GraphMethodException",
            message: "Unknown object",
          },
        },
        { status: 400 },
      )
    );
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = realFetch;
    },
  };
}

/** The `debug_token` answer for a token issued by the test app. */
export function metaDebugTokenResponse(
  overrides: Record<string, unknown> = {},
): Response {
  return Response.json({
    data: {
      app_id: META_TEST_APP.appId,
      is_valid: true,
      type: "SYSTEM_USER",
      scopes: [],
      ...overrides,
    },
  });
}
