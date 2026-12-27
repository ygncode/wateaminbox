import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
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
const {
  dispatchNextChannelOutbound,
  recoverExpiredLeases,
  runChannelOutboundPollerPass,
  settleChannelOutboundInFlight,
  TRANSIENT_RETRY_EXPIRED_CODE,
  TRANSIENT_RETRY_MIN_ATTEMPTS,
  withLeaseRenewal,
} = await import("../services/channel-outbound.service.js");
const { dispatchNextChannelEventRetry, resetChannelEventRetryCursor } =
  await import("../services/channel-event-retry.service.js");
const {
  applyNormalizedChannelEvent,
  MESSAGE_DEPENDENCY_EXPIRED,
  MESSAGE_DEPENDENCY_MISSING,
} = await import("../channel-spine/application/event-processor.js");
const { MetaIngestRequest, storeMetaEvents } = await import(
  "../services/meta-ingest.service.js"
);
const { metaChannelModuleFor } = await import(
  "../channel-spine/providers/meta/modules.js"
);
const { deleteCompany } = await import("../services/company/core.js");
const {
  connectMetaAccount,
  deletedWorkspacesHoldingMetaAccounts,
  releaseMetaAccountsOfCompany,
  resumeMetaAccount,
} = await import("../services/meta-account.service.js");
const { runDeletedWorkspaceMetaCleanupCycle } = await import(
  "../services/deleted-workspace-meta-cleanup.service.js"
);
const { createApiToken } = await import("../services/api-token.service.js");
const { clearWhatsAppTemplateCache } = await import(
  "../services/whatsapp-template.service.js"
);
const { uploadMedia } = await import("../lib/storage.js");

/**
 * How the Meta channels behave when things go wrong: text the database
 * cannot store, customers without a phone number, racing connects and
 * removals, deleted workspaces, slow sends, expired tokens and closed reply
 * windows. Everything runs through the routes, the real Graph client, the
 * webhook, the dispatcher and the queues, against a stand-in for Meta at the
 * network edge.
 */
const TOKEN = "EAAreliabilitytokenreliabilitytoken01";
const WABA = "302290129340398";
const BSUID = "US.13491208655302741918";

interface FakeMeta {
  phones: Map<string, string>;
  sends: { phoneNumberId: string; body: Record<string, unknown> }[];
  subscribes: number;
  unsubscribes: number;
  /** Meta answers `DELETE /{waba}/subscribed_apps` with an outage. */
  unsubscribeDown: boolean;
  wamid: number;
  /** Runs inside the next `POST /{waba}/subscribed_apps`, before it answers. */
  onSubscribe: (() => Promise<void>) | null;
  /** The next send is answered with this Graph error. */
  failNextSend: { status: number; code: number } | null;
  /** `contacts[]` of the next send answer. */
  nextSendContact: Record<string, unknown> | null;
  /** A send from this phone number ID waits for the promise. */
  hold: Map<string, Promise<void>>;
  debugToken: Record<string, unknown>;
  templateQueries: (string | null)[];
}
const meta: FakeMeta = {
  phones: new Map(),
  sends: [],
  subscribes: 0,
  unsubscribes: 0,
  unsubscribeDown: false,
  wamid: 0,
  onSubscribe: null,
  failNextSend: null,
  nextSendContact: null,
  hold: new Map(),
  debugToken: {},
  templateQueries: [],
};

const LISTED_TEMPLATE = {
  id: "1",
  name: "hello_world",
  language: "en_US",
  status: "APPROVED",
  category: "UTILITY",
  components: [{ type: "BODY", text: "Hello World" }],
};
/** Approved, but beyond the pages the account's list holds. */
const UNLISTED_TEMPLATE = {
  id: "777",
  name: "template_number_777",
  language: "en_US",
  status: "APPROVED",
  category: "UTILITY",
  components: [{ type: "BODY", text: "Beyond the first pages" }],
};

async function respond(call: MetaGraphCall): Promise<Response | undefined> {
  if (call.path === "debug_token") {
    return metaDebugTokenResponse(meta.debugToken);
  }
  const [id, edge] = call.path.split("/");
  if (edge === "phone_numbers") {
    return Response.json({
      data: [...meta.phones].map(([phoneId, display]) => ({
        id: phoneId,
        display_phone_number: display,
        verified_name: "Acme Support",
      })),
    });
  }
  if (edge === "subscribed_apps") {
    if (call.method === "DELETE") {
      meta.unsubscribes += 1;
      if (meta.unsubscribeDown) throw new Error("network unreachable");
    } else {
      meta.subscribes += 1;
      const hook = meta.onSubscribe;
      meta.onSubscribe = null;
      if (hook) await hook();
    }
    return Response.json({ success: true });
  }
  if (edge === "message_templates") {
    const name = call.query.get("name");
    meta.templateQueries.push(name);
    return Response.json({
      data:
        name === UNLISTED_TEMPLATE.name
          ? [UNLISTED_TEMPLATE]
          : [LISTED_TEMPLATE],
    });
  }
  if (edge === "media") return Response.json({ id: "UPLOADED" });
  if (edge === "messages") {
    const body = call.body as Record<string, unknown>;
    if (body.status === "read") return Response.json({ success: true });
    const held = meta.hold.get(id!);
    if (held) await held;
    if (meta.failNextSend) {
      const { status, code } = meta.failNextSend;
      meta.failNextSend = null;
      return Response.json({ error: { code, message: "Refused" } }, { status });
    }
    meta.sends.push({ phoneNumberId: id!, body });
    meta.wamid += 1;
    const contact = meta.nextSendContact;
    meta.nextSendContact = null;
    return Response.json({
      ...(contact ? { contacts: [contact] } : {}),
      messages: [{ id: `wamid.OUT${meta.wamid}` }],
    });
  }
  return undefined;
}

const graph = installFakeMetaGraph(respond);
afterAll(() => graph.restore());
beforeEach(() => {
  meta.phones.clear();
  meta.sends = [];
  meta.subscribes = 0;
  meta.unsubscribes = 0;
  meta.unsubscribeDown = false;
  meta.onSubscribe = null;
  meta.failNextSend = null;
  meta.nextSendContact = null;
  meta.hold.clear();
  meta.debugToken = {};
  meta.templateQueries = [];
  graph.calls.length = 0;
  clearWhatsAppTemplateCache();
  resetChannelEventRetryCursor();
});

let counter = 0;
function unique(): string {
  counter += 1;
  return `${Date.now()}${counter}`.slice(-9);
}
function newPhone(): { id: string; digits: string } {
  const suffix = unique();
  const id = `3065${suffix.padStart(11, "0")}`;
  const digits = `1557${suffix.slice(-7)}`;
  meta.phones.set(id, `+${digits}`);
  return { id, digits };
}
function newCustomer(): string {
  return `1650${unique().slice(-7)}`;
}
async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function connectRequest(
  workspace: MetaTestWorkspace,
  phoneNumberId: string,
  accessToken = TOKEN,
): Promise<Response> {
  return Promise.resolve(
    app.request("/api/channel-accounts/meta/whatsapp", {
      method: "POST",
      headers: workspace.headers,
      body: JSON.stringify({ wabaId: WABA, phoneNumberId, accessToken }),
    }),
  );
}

async function connect(
  workspace: MetaTestWorkspace,
): Promise<{ accountId: string; phone: { id: string; digits: string } }> {
  const phone = newPhone();
  const response = await connectRequest(workspace, phone.id);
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
const seconds = (at = Date.now()) => String(Math.floor(at / 1000));

function inbound(
  phoneNumberId: string,
  from: string,
  id: string,
  body: string,
  at = Date.now(),
  extra: Record<string, unknown> = {},
) {
  return delivery(phoneNumberId, {
    contacts: [{ profile: { name: "Ada Lovelace" }, wa_id: from }],
    messages: [
      {
        from,
        id,
        timestamp: seconds(at),
        type: "text",
        text: { body },
        ...extra,
      },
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
    statuses: [{ id, status: state, timestamp: seconds(), ...extra }],
  });
}

async function webhook(body: unknown): Promise<number> {
  return (await postMetaWebhook(loaded, body)).status;
}

async function drainOutbound(): Promise<void> {
  while ((await dispatchNextChannelOutbound()) > 0) {
    // Drain every due intent.
  }
}

function send(
  workspace: MetaTestWorkspace,
  conversationId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return Promise.resolve(
    app.request(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { ...workspace.headers, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify(body),
    }),
  );
}

const conversations = (workspace: MetaTestWorkspace) =>
  workspace.tenantDb
    .selectFrom("conversations")
    .select(["id", "external_thread_id", "legacy_contact_id"])
    .orderBy("created_at")
    .execute();

const messages = (workspace: MetaTestWorkspace) =>
  workspace.tenantDb
    .selectFrom("messages")
    .select([
      "id",
      "content",
      "direction",
      "status",
      "external_message_id",
      "conversation_id",
      "metadata",
    ])
    .orderBy("timestamp")
    .orderBy("created_at")
    .execute();

const account = (workspace: MetaTestWorkspace, id: string) =>
  workspace.tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "status", "provider_status", "archived_at"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

const bindings = (workspace: MetaTestWorkspace) =>
  db
    .selectFrom("channel_external_bindings")
    .select(["state", "external_account_id"])
    .where("company_id", "=", workspace.companyId)
    .orderBy("created_at")
    .execute();

const tokens = (workspace: MetaTestWorkspace) =>
  workspace.tenantDb
    .selectFrom("channel_account_credentials")
    .select("channel_account_id")
    .execute();

/** The status changes in the database; none of the API's own code runs. */
async function deleteFromOutside(workspace: MetaTestWorkspace): Promise<void> {
  await db
    .updateTable("companies")
    .set({ status: "deleted" })
    .where("id", "=", workspace.companyId)
    .execute();
}

const inbox = (workspace: MetaTestWorkspace, kind?: string) =>
  workspace.tenantDb
    .selectFrom("channel_event_inbox")
    .select([
      "external_event_id",
      "kind",
      "status",
      "attempts",
      "last_error_code",
    ])
    .$if(Boolean(kind), (qb) => qb.where("kind", "=", kind as string))
    .orderBy("received_at")
    .execute();

async function makeDue(workspace: MetaTestWorkspace): Promise<void> {
  await workspace.tenantDb
    .updateTable("channel_event_inbox")
    .set({ next_attempt_at: new Date(Date.now() - 1_000) })
    .where("status", "=", "pending")
    .execute();
}

describe("a message PostgreSQL cannot store", () => {
  integration(
    "is cleaned, stored and acknowledged, on the first delivery and on a redelivery",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        // 8192 is the text limit: the cut used to land inside an emoji.
        const surrogate = inbound(
          phone.id,
          customer,
          "wamid.P1",
          `a${"😀".repeat(5000)}`,
        );
        expect(await webhook(surrogate)).toBe(200);
        expect(await webhook(surrogate)).toBe(200);
        expect(
          await webhook(inbound(phone.id, customer, "wamid.P2", "x\u0000y")),
        ).toBe(200);
        expect(
          await webhook(
            inbound(phone.id, customer, "wamid.P3", "half \ud83d emoji"),
          ),
        ).toBe(200);
        const stored = await messages(workspace);
        expect(stored.map((message) => message.external_message_id)).toEqual([
          "wamid.P1",
          "wamid.P2",
          "wamid.P3",
        ]);
        expect(stored[0]!.content?.length).toBe(8191);
        expect(stored[0]!.content?.endsWith("😀")).toBe(true);
        expect(stored[1]!.content).toBe("xy");
        expect(stored[2]!.content).toBe("half \ufffd emoji");
        expect(
          (await inbox(workspace)).every((row) => row.status === "applied"),
        ).toBe(true);
      });
    },
    120_000,
  );

  integration(
    "an event the database will never take is dropped, and its neighbours are kept",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId, phone } = await connect(workspace);
        const module = metaChannelModuleFor("whatsapp")!;
        const body = inbound(phone.id, newCustomer(), "wamid.K1", "kept");
        const [share] = module.adapter.splitEntry({
          id: WABA,
          raw: body.entry[0] as unknown as Record<string, unknown>,
        });
        const events = module.adapter.normalizeDelivery(share!, {
          companyId: workspace.companyId,
          channelAccountId: accountId,
          receivedAt: new Date().toISOString(),
        });
        // Too long for the inbox's primary key (SQLSTATE 54000): the same
        // failure on every attempt, whatever Meta resends.
        const random = new Uint8Array(24_000);
        for (let offset = 0; offset < random.length; offset += 65_536) {
          crypto.getRandomValues(random.subarray(offset, offset + 65_536));
        }
        const poison = {
          ...events[0]!,
          eventId: Buffer.from(random).toString("base64"),
        } as NormalizedChannelEvent;
        // And one that is not an event at all.
        const malformed = {
          ...events[0]!,
          eventId: "",
        } as NormalizedChannelEvent;
        let rejected = 0;
        expect(
          await storeMetaEvents(
            workspace.tenantDb,
            [poison, malformed, ...events],
            {
              companyId: workspace.companyId,
              channel: "whatsapp",
              onRejected: () => {
                rejected += 1;
              },
            },
          ),
        ).toBe("stored");
        expect(rejected).toBe(2);
        expect((await messages(workspace)).map((row) => row.content)).toEqual([
          "kept",
        ]);
        expect(await inbox(workspace)).toHaveLength(events.length);
      });
    },
    120_000,
  );
});

describe("business-scoped user IDs", () => {
  const fromBsuid = (
    phoneNumberId: string,
    id: string,
    body: string,
    phone?: string,
  ) =>
    delivery(phoneNumberId, {
      contacts: [
        {
          profile: { name: "Sheena Nelson", username: "realsheenanelson" },
          ...(phone ? { wa_id: phone } : {}),
          user_id: BSUID,
        },
      ],
      messages: [
        {
          ...(phone ? { from: phone } : {}),
          from_user_id: BSUID,
          id,
          timestamp: seconds(),
          type: "text",
          text: { body },
        },
      ],
    });

  integration(
    "a customer with a username and no phone number is stored, answered, and stays one person",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        // Before: 200, nothing stored, nothing logged.
        expect(await webhook(fromBsuid(phone.id, "wamid.B1", "hello"))).toBe(
          200,
        );
        const [conversation] = await conversations(workspace);
        expect(conversation?.external_thread_id).toBe(BSUID);
        const endpoint = await workspace.tenantDb
          .selectFrom("contact_endpoints")
          .select([
            "external_id",
            "display_name",
            "address_display",
            "normalized_address",
            "provider_metadata",
            "contact_id",
          ])
          .where("identity_scope", "=", "whatsapp-cloud-user")
          .executeTakeFirstOrThrow();
        expect(endpoint).toMatchObject({
          external_id: BSUID,
          display_name: "Sheena Nelson",
          address_display: "@realsheenanelson",
          normalized_address: null,
          provider_metadata: { bsuid: BSUID, username: "realsheenanelson" },
        });
        expect(endpoint.contact_id).not.toBeNull();

        // A reply is addressed to the BSUID, with `recipient`.
        expect(
          (await send(workspace, conversation!.id, { content: "Hi Sheena" }))
            .status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends[0]!.body).toMatchObject({
          recipient: BSUID,
          type: "text",
        });
        expect(meta.sends[0]!.body.to).toBeUndefined();

        // Later WhatsApp shares the number too. Same person, same thread.
        expect(
          await webhook(fromBsuid(phone.id, "wamid.B2", "me again", customer)),
        ).toBe(200);
        // And then only the number, as an older API version would send it.
        expect(
          await webhook(inbound(phone.id, customer, "wamid.B3", "and again")),
        ).toBe(200);
        expect(await conversations(workspace)).toHaveLength(1);
        expect(
          (await messages(workspace))
            .filter((message) => message.direction === "inbound")
            .map((message) => message.conversation_id),
        ).toEqual([conversation!.id, conversation!.id, conversation!.id]);
        const people = await workspace.tenantDb
          .selectFrom("contact_endpoints")
          .select(["external_id", "identity_scope", "normalized_address"])
          .orderBy("identity_scope")
          .execute();
        expect(people).toEqual([
          {
            external_id: customer,
            identity_scope: "whatsapp-cloud-alias",
            normalized_address: null,
          },
          {
            external_id: BSUID,
            identity_scope: "whatsapp-cloud-user",
            normalized_address: customer,
          },
        ]);
        expect(
          await workspace.tenantDb
            .selectFrom("contacts")
            .select("id")
            .execute(),
        ).toHaveLength(1);

        // With the number known, it is what the next reply is sent to: Meta
        // gives it precedence and every message type can use it.
        await send(workspace, conversation!.id, { content: "Got it" });
        await drainOutbound();
        expect(meta.sends[1]!.body).toMatchObject({ to: customer });
        expect(meta.sends[1]!.body.recipient).toBeUndefined();
      });
    },
    120_000,
  );

  integration(
    "a customer known by phone number does not split when the number disappears",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        expect(
          await webhook(inbound(phone.id, customer, "wamid.C1", "first")),
        ).toBe(200);
        const [conversation] = await conversations(workspace);
        await send(workspace, conversation!.id, { content: "hello" });
        await drainOutbound();
        const sent = (await messages(workspace)).find(
          (message) => message.direction === "outbound",
        )!;
        // The status of our own message names the customer both ways; that
        // is where their BSUID is learnt, before they ever write with it.
        expect(
          await webhook(
            status(phone.id, sent.external_message_id!, "delivered", {
              recipient_id: customer,
              recipient_user_id: BSUID,
            }),
          ),
        ).toBe(200);
        // They adopt a username; the next webhook carries no number.
        expect(await webhook(fromBsuid(phone.id, "wamid.C2", "second"))).toBe(
          200,
        );
        expect(await conversations(workspace)).toHaveLength(1);
        const inboundMessages = (await messages(workspace)).filter(
          (message) => message.direction === "inbound",
        );
        expect(inboundMessages.map((message) => message.content)).toEqual([
          "first",
          "second",
        ]);
        // The number the workspace knew is kept although the webhook left it
        // out, so the customer is still found by it.
        expect(
          await workspace.tenantDb
            .selectFrom("contact_endpoints")
            .select(["external_id", "normalized_address", "address_display"])
            .where("identity_scope", "=", "whatsapp-cloud-user")
            .execute(),
        ).toEqual([
          {
            external_id: customer,
            normalized_address: customer,
            address_display: `+${customer}`,
          },
        ]);
      });
    },
    120_000,
  );
});

describe("racing connect, pause and removal", () => {
  integration(
    "a pause while Meta is being asked stays a pause",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phone = newPhone();
        let pauseStatus = 0;
        meta.onSubscribe = async () => {
          const row = await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("id")
            .executeTakeFirstOrThrow();
          pauseStatus = (
            await app.request(`/api/channel-accounts/${row.id}/disconnect`, {
              method: "POST",
              headers: workspace.headers,
            })
          ).status;
        };
        const response = await connectRequest(workspace, phone.id);
        expect(pauseStatus).toBe(200);
        // The operator's pause won; the connect says so instead of quietly
        // switching delivery back on.
        expect(response.status).toBe(409);
        expect((await json<{ code: string }>(response)).code).toBe(
          "META_ACCOUNT_STATE_CHANGED",
        );
        const row = await workspace.tenantDb
          .selectFrom("channel_accounts")
          .select(["id", "status"])
          .executeTakeFirstOrThrow();
        expect(row.status).toBe("disabled");
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "paused",
        ]);
        // Nothing else uses the subscription the connect just made.
        expect(meta.unsubscribes).toBeGreaterThanOrEqual(1);
        expect(
          await webhook(inbound(phone.id, newCustomer(), "wamid.X1", "hi")),
        ).toBe(200);
        expect(await messages(workspace)).toHaveLength(0);
      });
    },
    120_000,
  );

  integration(
    "a removal while a resume is waiting on Meta stays a removal",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId } = await connect(workspace);
        expect(
          (
            await app.request(`/api/channel-accounts/${accountId}/disconnect`, {
              method: "POST",
              headers: workspace.headers,
            })
          ).status,
        ).toBe(200);
        let removeStatus = 0;
        meta.onSubscribe = async () => {
          removeStatus = (
            await app.request(`/api/channel-accounts/${accountId}`, {
              method: "DELETE",
              headers: workspace.headers,
            })
          ).status;
        };
        const resumed = await app.request(
          `/api/channel-accounts/${accountId}/resume`,
          { method: "POST", headers: workspace.headers },
        );
        expect(removeStatus).toBe(200);
        expect(resumed.status).toBe(409);
        const row = await account(workspace, accountId);
        // Never "archived and connected".
        expect(row.status).toBe("archived");
        expect(row.archived_at).not.toBeNull();
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "released",
        ]);
        expect(
          await workspace.tenantDb
            .selectFrom("channel_account_credentials")
            .select("channel_account_id")
            .execute(),
        ).toHaveLength(0);
      });
    },
    120_000,
  );

  integration(
    "removing one number never unsubscribes a sibling that is connecting",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const first = await connect(workspace);
        const second = newPhone();
        meta.unsubscribes = 0;
        // The second number of the same business account is being connected
        // when the first is removed: the subscription they share must stay.
        meta.onSubscribe = async () => {
          await app.request(`/api/channel-accounts/${first.accountId}`, {
            method: "DELETE",
            headers: workspace.headers,
          });
        };
        expect((await connectRequest(workspace, second.id)).status).toBe(201);
        expect(meta.unsubscribes).toBe(0);
        expect(
          await webhook(inbound(second.id, newCustomer(), "wamid.S1", "hi")),
        ).toBe(200);
        expect(await messages(workspace)).toHaveLength(1);
      });
    },
    120_000,
  );

  integration(
    "a delivery that arrives while the account is being activated is redelivered, not lost",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        const early = inbound(phone.id, customer, "wamid.E1", "too early?");
        await db
          .updateTable("channel_external_bindings")
          .set({ state: "pending", updated_at: new Date() })
          .where("company_id", "=", workspace.companyId)
          .execute();
        // Meta resends anything that is not a 200.
        expect(await webhook(early)).toBe(503);
        expect(await messages(workspace)).toHaveLength(0);
        await db
          .updateTable("channel_external_bindings")
          .set({ state: "active" })
          .where("company_id", "=", workspace.companyId)
          .execute();
        expect(await webhook(early)).toBe(200);
        expect((await messages(workspace)).map((row) => row.content)).toEqual([
          "too early?",
        ]);
        // A connect that never finished is not waited on for ever.
        await db
          .updateTable("channel_external_bindings")
          .set({
            state: "pending",
            updated_at: new Date(Date.now() - 10 * 60_000),
          })
          .where("company_id", "=", workspace.companyId)
          .execute();
        expect(
          await webhook(inbound(phone.id, customer, "wamid.E2", "stale")),
        ).toBe(200);
        expect(await messages(workspace)).toHaveLength(1);
      });
    },
    120_000,
  );
});

describe("deleted and suspended workspaces", () => {
  integration(
    "deleting a workspace gives up its number, its token and its subscription",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          const { accountId, phone } = await connect(first);
          await deleteCompany(first.companyId);
          expect((await bindings(first)).map((b) => b.state)).toEqual([
            "released",
          ]);
          expect(
            await first.tenantDb
              .selectFrom("channel_account_credentials")
              .select("channel_account_id")
              .execute(),
          ).toHaveLength(0);
          expect((await account(first, accountId)).status).toBe("disabled");
          expect(meta.unsubscribes).toBe(1);

          // This used to answer 409 "disconnect it there
          // first", which nobody could do any more.
          expect((await connectRequest(second, phone.id)).status).toBe(201);
          expect(
            await webhook(
              inbound(phone.id, newCustomer(), "wamid.D1", "to whom?"),
            ),
          ).toBe(200);
          expect(await messages(first)).toHaveLength(0);
          expect((await messages(second)).map((row) => row.content)).toEqual([
            "to whom?",
          ]);
        });
      });
    },
    180_000,
  );

  integration(
    "a workspace deleted outside the API is cleaned up without any webhook",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          const { accountId, phone } = await connect(first);
          await deleteFromOutside(first);
          expect(await deletedWorkspacesHoldingMetaAccounts()).toContain(
            first.companyId,
          );
          await runDeletedWorkspaceMetaCleanupCycle();
          expect((await bindings(first)).map((b) => b.state)).toEqual([
            "released",
          ]);
          expect(await tokens(first)).toHaveLength(0);
          expect(await account(first, accountId)).toMatchObject({
            status: "disabled",
            provider_status: "workspace_deleted",
          });
          expect(meta.unsubscribes).toBe(1);

          // Nothing left: another cycle does not find it or call Meta.
          expect(await deletedWorkspacesHoldingMetaAccounts()).not.toContain(
            first.companyId,
          );
          await runDeletedWorkspaceMetaCleanupCycle();
          await releaseMetaAccountsOfCompany(first.companyId);
          expect(meta.unsubscribes).toBe(1);
          expect((await connectRequest(second, phone.id)).status).toBe(201);
        });
      });
    },
    180_000,
  );

  integration(
    "a delivery for a deleted workspace is dropped and does not hide its token from the cleanup",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        await deleteFromOutside(workspace);
        expect(
          await webhook(inbound(phone.id, newCustomer(), "wamid.D2", "lost")),
        ).toBe(200);
        expect(await messages(workspace)).toHaveLength(0);
        await runDeletedWorkspaceMetaCleanupCycle();
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "released",
        ]);
        expect(await tokens(workspace)).toHaveLength(0);
      });
    },
    120_000,
  );

  integration(
    "connecting a deleted workspace's number elsewhere erases the token it left",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          const { phone } = await connect(first);
          await deleteFromOutside(first);
          expect((await connectRequest(second, phone.id)).status).toBe(201);
          expect((await bindings(first)).map((b) => b.state)).toEqual([
            "released",
          ]);
          expect(await tokens(first)).toHaveLength(0);
          // The new owner is not touched by the cleanup that follows.
          await runDeletedWorkspaceMetaCleanupCycle();
          expect(meta.unsubscribes).toBe(0);
          expect((await bindings(second)).map((b) => b.state)).toEqual([
            "active",
          ]);
          expect(await tokens(second)).toHaveLength(1);
        });
      });
    },
    180_000,
  );

  integration(
    "taking a deleted workspace's number over through another business account drops the old subscription",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          const { phone } = await connect(first);
          await deleteFromOutside(first);
          const response = await app.request(
            "/api/channel-accounts/meta/whatsapp",
            {
              method: "POST",
              headers: second.headers,
              body: JSON.stringify({
                wabaId: "302290129349999",
                phoneNumberId: phone.id,
                accessToken: TOKEN,
              }),
            },
          );
          expect(response.status).toBe(201);
          expect(
            graph.calls
              .filter((call) => call.method === "DELETE")
              .map((call) => call.path),
          ).toEqual([`${WABA}/subscribed_apps`]);
          expect(await tokens(first)).toHaveLength(0);
        });
      });
    },
    180_000,
  );

  integration(
    "a paused account's token is erased as well, and Meta being down does not keep it",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId } = await connect(workspace);
        await connect(workspace);
        await app.request(`/api/channel-accounts/${accountId}/disconnect`, {
          method: "POST",
          headers: workspace.headers,
        });
        expect(await tokens(workspace)).toHaveLength(2);
        meta.unsubscribes = 0;
        meta.unsubscribeDown = true;
        await deleteFromOutside(workspace);
        await runDeletedWorkspaceMetaCleanupCycle();
        expect(meta.unsubscribes).toBeGreaterThanOrEqual(1);
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "released",
          "released",
        ]);
        expect(await tokens(workspace)).toHaveLength(0);
      });
    },
    120_000,
  );

  integration(
    "a subscription another workspace shares is kept",
    async () => {
      await withMetaWorkspace(loaded, {}, async (first) => {
        await withMetaWorkspace(loaded, {}, async (second) => {
          await connect(first);
          const kept = await connect(second);
          await deleteFromOutside(first);
          await runDeletedWorkspaceMetaCleanupCycle();
          expect(meta.unsubscribes).toBe(0);
          expect(await tokens(first)).toHaveLength(0);
          expect(await tokens(second)).toHaveLength(1);
          expect(
            await webhook(
              inbound(kept.phone.id, newCustomer(), "wamid.K1", "still here"),
            ),
          ).toBe(200);
          expect(await messages(second)).toHaveLength(1);
        });
      });
    },
    180_000,
  );

  integration(
    "a token that could not be erased keeps the binding, so the next cycle retries",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        await connect(workspace);
        const table = `"${loaded.getSchemaName(workspace.companyId)}".channel_account_credentials`;
        const rename = (from: string, to: string) =>
          sql.raw(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
        await rename("channel_account_id", "broken").execute(db);
        await deleteFromOutside(workspace);
        await runDeletedWorkspaceMetaCleanupCycle();
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "active",
        ]);
        expect(meta.unsubscribes).toBe(0);
        await rename("broken", "channel_account_id").execute(db);
        await runDeletedWorkspaceMetaCleanupCycle();
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "released",
        ]);
        expect(await tokens(workspace)).toHaveLength(0);
        expect(meta.unsubscribes).toBe(1);
      });
    },
    120_000,
  );

  integration(
    "a token no key opens, and a schema that is gone, still give up the number",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        await connect(workspace);
        await workspace.tenantDb
          .updateTable("channel_account_credentials")
          .set({ key_version: "retired" })
          .execute();
        await deleteFromOutside(workspace);
        await runDeletedWorkspaceMetaCleanupCycle();
        expect(await tokens(workspace)).toHaveLength(0);
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "released",
        ]);
      });
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        await connect(workspace);
        await deleteFromOutside(workspace);
        await sql
          .raw(
            `DROP SCHEMA "${loaded.getSchemaName(workspace.companyId)}" CASCADE`,
          )
          .execute(db);
        await runDeletedWorkspaceMetaCleanupCycle();
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "released",
        ]);
      });
    },
    180_000,
  );

  for (const cleanedUp of [false, true]) {
    integration(
      `a workspace deleted${cleanedUp ? " and cleaned up" : ""} while a connect waits on Meta gets nothing back`,
      async () => {
        await withMetaWorkspace(loaded, {}, async (workspace) => {
          const phone = newPhone();
          meta.onSubscribe = async () => {
            await deleteFromOutside(workspace);
            if (cleanedUp) await runDeletedWorkspaceMetaCleanupCycle();
          };
          const response = await connectRequest(workspace, phone.id);
          expect(response.status).toBe(409);
          expect((await json<{ code: string }>(response)).code).toBe(
            "META_ACCOUNT_STATE_CHANGED",
          );
          await runDeletedWorkspaceMetaCleanupCycle();
          expect((await bindings(workspace)).map((b) => b.state)).toEqual([
            "released",
          ]);
          expect(await tokens(workspace)).toHaveLength(0);
          expect(meta.unsubscribes).toBe(1);
        });
      },
      120_000,
    );
  }

  integration(
    "a connect or resume that starts after the deletion is refused and stores nothing",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId } = await connect(workspace);
        await app.request(`/api/channel-accounts/${accountId}/disconnect`, {
          method: "POST",
          headers: workspace.headers,
        });
        // Past the routes' own checks, as a request already running is.
        await deleteFromOutside(workspace);
        meta.subscribes = 0;
        await expect(
          resumeMetaAccount(workspace, {
            id: accountId,
            channel: "whatsapp",
            provider: "meta_cloud",
            status: "disabled",
          }),
        ).rejects.toMatchObject({ status: 404 });
        await expect(
          connectMetaAccount(workspace, "whatsapp", {
            wabaId: WABA,
            phoneNumberId: newPhone().id,
            accessToken: TOKEN,
          }),
        ).rejects.toMatchObject({ status: 404 });
        expect(meta.subscribes).toBe(0);
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "paused",
        ]);
        expect(await tokens(workspace)).toHaveLength(1);
      });
    },
    120_000,
  );

  integration(
    "a workspace that is not deleted is never cleaned up",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        await connect(workspace);
        for (const status of ["active", "suspended"] as const) {
          await db
            .updateTable("companies")
            .set({ status })
            .where("id", "=", workspace.companyId)
            .execute();
          await runDeletedWorkspaceMetaCleanupCycle();
          await releaseMetaAccountsOfCompany(workspace.companyId);
          expect((await bindings(workspace)).map((b) => b.state)).toEqual([
            "active",
          ]);
          expect(await tokens(workspace)).toHaveLength(1);
        }
        expect(meta.unsubscribes).toBe(0);
      });
    },
    120_000,
  );

  integration(
    "a suspended workspace keeps its number but takes nothing in",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await db
          .updateTable("companies")
          .set({ status: "suspended" })
          .where("id", "=", workspace.companyId)
          .execute();
        expect(
          await webhook(inbound(phone.id, customer, "wamid.U1", "anyone?")),
        ).toBe(200);
        expect(await messages(workspace)).toHaveLength(0);
        expect((await bindings(workspace)).map((b) => b.state)).toEqual([
          "active",
        ]);
        await db
          .updateTable("companies")
          .set({ status: "active" })
          .where("id", "=", workspace.companyId)
          .execute();
        expect(
          await webhook(inbound(phone.id, customer, "wamid.U2", "back")),
        ).toBe(200);
        expect((await messages(workspace)).map((row) => row.content)).toEqual([
          "back",
        ]);
      });
    },
    120_000,
  );
});

describe("events about messages this workspace does not hold", () => {
  integration(
    "stop being retried an hour after they were first received, however often they were tried",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        // Statuses of messages another tool sent from the same number.
        for (const id of ["wamid.F1", "wamid.F2"]) {
          expect(await webhook(status(phone.id, id, "sent"))).toBe(200);
        }
        expect(await inbox(workspace, "delivery.update")).toEqual([
          {
            external_event_id: "whatsapp:wamid.F1:status:sent",
            kind: "delivery.update",
            status: "pending",
            attempts: 1,
            last_error_code: MESSAGE_DEPENDENCY_MISSING,
          },
          {
            external_event_id: "whatsapp:wamid.F2:status:sent",
            kind: "delivery.update",
            status: "pending",
            attempts: 1,
            last_error_code: MESSAGE_DEPENDENCY_MISSING,
          },
        ]);
        // The provider delivers the first one again and again while it
        // waits, as a gateway does within seconds. That is not waiting an
        // hour, and must not end the wait.
        const storedEvent = async (wamid: string) =>
          (
            await workspace.tenantDb
              .selectFrom("channel_event_inbox")
              .select("normalized_event")
              .where("external_event_id", "=", `whatsapp:${wamid}:status:sent`)
              .executeTakeFirstOrThrow()
          ).normalized_event as unknown as NormalizedChannelEvent;
        const event = await storedEvent("wamid.F1");
        for (let delivery = 0; delivery < 20; delivery += 1) {
          await applyNormalizedChannelEvent(workspace.tenantDb, event).catch(
            () => undefined,
          );
        }
        expect((await inbox(workspace, "delivery.update"))[0]).toMatchObject({
          status: "pending",
          attempts: 21,
          last_error_code: MESSAGE_DEPENDENCY_MISSING,
        });
        // The second one has waited its hour.
        await workspace.tenantDb
          .updateTable("channel_event_inbox")
          .set({ received_at: new Date(Date.now() - 61 * 60_000) })
          .where("external_event_id", "=", "whatsapp:wamid.F2:status:sent")
          .execute();
        await makeDue(workspace);
        while ((await dispatchNextChannelEventRetry()) > 0) {
          // Each is tried once more.
        }
        // By message, whatever order the rows come back in.
        const state = async () =>
          Object.fromEntries(
            (await inbox(workspace, "delivery.update")).map((row) => [
              row.external_event_id.split(":")[1],
              [row.status, row.last_error_code],
            ]),
          );
        expect(await state()).toEqual({
          "wamid.F1": ["pending", MESSAGE_DEPENDENCY_MISSING],
          "wamid.F2": ["quarantined", MESSAGE_DEPENDENCY_EXPIRED],
        });
        // A row that was given up on keeps its reason when the provider
        // delivers the event yet again.
        await applyNormalizedChannelEvent(
          workspace.tenantDb,
          await storedEvent("wamid.F2"),
        ).catch(() => undefined);
        expect((await state())["wamid.F2"]).toEqual([
          "quarantined",
          MESSAGE_DEPENDENCY_EXPIRED,
        ]);
        // The first one is given up on once its own hour has passed.
        await workspace.tenantDb
          .updateTable("channel_event_inbox")
          .set({ received_at: new Date(Date.now() - 61 * 60_000) })
          .where("external_event_id", "=", "whatsapp:wamid.F1:status:sent")
          .execute();
        await makeDue(workspace);
        while ((await dispatchNextChannelEventRetry()) > 0) {
          // Tried once more and then given up on.
        }
        expect(await state()).toEqual({
          "wamid.F1": ["quarantined", MESSAGE_DEPENDENCY_EXPIRED],
          "wamid.F2": ["quarantined", MESSAGE_DEPENDENCY_EXPIRED],
        });
        // Nothing is left for the poller to pick up, ever.
        await makeDue(workspace);
        expect(await dispatchNextChannelEventRetry()).toBe(0);
      });
    },
    120_000,
  );

  integration(
    "a status that merely overtook its message is still applied",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        expect(
          await webhook(inbound(phone.id, customer, "wamid.O1", "hi")),
        ).toBe(200);
        const [conversation] = await conversations(workspace);
        await send(workspace, conversation!.id, { content: "hello" });
        // The status arrives before the dispatcher recorded the wamid.
        const wamid = `wamid.OUT${meta.wamid + 1}`;
        expect(await webhook(status(phone.id, wamid, "delivered"))).toBe(200);
        await drainOutbound();
        await makeDue(workspace);
        while ((await dispatchNextChannelEventRetry()) > 0) {
          // Apply the waiting status.
        }
        expect(
          (await messages(workspace)).find(
            (row) => row.direction === "outbound",
          )?.status,
        ).toBe("delivered");
      });
    },
    120_000,
  );

  integration(
    "one workspace's backlog does not keep another workspace waiting",
    async () => {
      await withMetaWorkspace(loaded, {}, async (a) => {
        await withMetaWorkspace(loaded, {}, async (b) => {
          const [first, second] = [a, b].sort((left, right) =>
            left.companyId < right.companyId ? -1 : 1,
          ) as [MetaTestWorkspace, MetaTestWorkspace];
          const firstPhone = (await connect(first)).phone;
          const secondPhone = (await connect(second)).phone;
          for (let index = 0; index < 5; index += 1) {
            await webhook(status(firstPhone.id, `wamid.G${index}`, "sent"));
          }
          await webhook(status(secondPhone.id, "wamid.H", "sent"));
          await makeDue(first);
          await makeDue(second);
          resetChannelEventRetryCursor();
          // Before: after 5 ticks the second workspace's event had not
          // been touched. Two passes now serve both.
          await dispatchNextChannelEventRetry();
          await dispatchNextChannelEventRetry();
          expect(
            (await inbox(second, "delivery.update")).map((row) => row.attempts),
          ).toEqual([2]);
          expect(
            (await inbox(first, "delivery.update")).filter(
              (row) => row.attempts === 2,
            ),
          ).toHaveLength(1);
        });
      });
    },
    180_000,
  );
});

describe("slow sends, leases and retries", () => {
  integration(
    "a send in flight keeps its lease, so its result is not thrown away",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        await webhook(inbound(phone.id, newCustomer(), "wamid.L1", "hi"));
        const [conversation] = await conversations(workspace);
        await send(workspace, conversation!.id, { content: "slow one" });
        const leaseToken = crypto.randomUUID();
        const intent = await workspace.tenantDb
          .updateTable("outbound_message_intents")
          .set({
            status: "dispatching",
            lease_token: leaseToken,
            // About to run out, as after 30 s of a slow upload.
            lease_expires_at: new Date(Date.now() + 400),
          })
          .where("operation", "=", "send")
          .returning("id")
          .executeTakeFirstOrThrow();
        await withLeaseRenewal(
          workspace.tenantDb,
          { id: intent.id, leaseToken },
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 900));
            // Another replica's lease recovery runs meanwhile.
            await recoverExpiredLeases();
          },
          100,
        );
        const after = await workspace.tenantDb
          .selectFrom("outbound_message_intents")
          .select(["status", "lease_expires_at"])
          .where("id", "=", intent.id)
          .executeTakeFirstOrThrow();
        expect(after.status).toBe("dispatching");
        expect(
          new Date(after.lease_expires_at!).getTime() - Date.now(),
        ).toBeGreaterThan(20_000);
      });
    },
    120_000,
  );

  integration(
    "one account's slow send does not hold back another account, and an account's own messages keep their order",
    async () => {
      await withMetaWorkspace(
        loaded,
        { maxConnections: 3 },
        async (workspace) => {
          const slow = await connect(workspace);
          const fast = await connect(workspace);
          await webhook(inbound(slow.phone.id, newCustomer(), "wamid.Q1", "a"));
          await webhook(inbound(fast.phone.id, newCustomer(), "wamid.Q2", "b"));
          const all = await workspace.tenantDb
            .selectFrom("conversations")
            .select(["id", "channel_account_id"])
            .execute();
          const of = (accountId: string) =>
            all.find((row) => row.channel_account_id === accountId)!.id;
          let release = () => {};
          meta.hold.set(
            slow.phone.id,
            new Promise<void>((resolve) => {
              release = resolve;
            }),
          );
          await send(workspace, of(slow.accountId), { content: "slow 1" });
          await send(workspace, of(slow.accountId), { content: "slow 2" });
          await send(workspace, of(fast.accountId), { content: "fast" });
          try {
            // Starts "slow 1", which waits on Meta.
            expect((await runChannelOutboundPollerPass()).worked).toBe(true);
            // Meanwhile the other account's message leaves.
            expect((await runChannelOutboundPollerPass()).worked).toBe(true);
            for (
              let tries = 0;
              tries < 100 && meta.sends.length === 0;
              tries += 1
            ) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            expect(
              meta.sends.map(
                (entry) => (entry.body.text as { body: string }).body,
              ),
            ).toEqual(["fast"]);
            // "slow 2" waits for "slow 1": same account, in order.
            expect((await runChannelOutboundPollerPass()).worked).toBe(false);
          } finally {
            release();
            meta.hold.clear();
            await settleChannelOutboundInFlight();
          }
          await drainOutbound();
          expect(
            meta.sends.map(
              (entry) => (entry.body.text as { body: string }).body,
            ),
          ).toEqual(["fast", "slow 1", "slow 2"]);
        },
      );
    },
    120_000,
  );

  integration(
    "a restriction is a final answer, and a rate limit is not retried for ever",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        await webhook(inbound(phone.id, newCustomer(), "wamid.T1", "hi"));
        const [conversation] = await conversations(workspace);
        const failedWith = async (content: string) => {
          const row = (await messages(workspace)).find(
            (message) => message.content === content,
          )!;
          return [row.status, (row.metadata as { error?: string }).error];
        };
        // 131048: Meta restricted the number. Retrying every minute for days
        // sent an outdated message when the restriction lifted.
        meta.failNextSend = { status: 400, code: 131048 };
        await send(workspace, conversation!.id, { content: "restricted" });
        await drainOutbound();
        expect(await failedWith("restricted")).toEqual([
          "failed",
          "whatsapp_spam_rate_limited",
        ]);

        // A real throughput limit is retried...
        meta.failNextSend = { status: 400, code: 130429 };
        await send(workspace, conversation!.id, { content: "throttled" });
        await drainOutbound();
        expect((await failedWith("throttled"))[0]).toBe("pending");
        // ...and a message that is a day old is not failed for its age
        // alone: an intent is not attempted while its account is offline,
        // so a day of waiting is not a day of retrying.
        const retryAfterADay = async () => {
          await workspace.tenantDb
            .updateTable("outbound_message_intents")
            .set({
              created_at: new Date(Date.now() - 25 * 60 * 60_000),
              next_attempt_at: new Date(Date.now() - 1_000),
            })
            .where("status", "=", "pending")
            .execute();
          meta.failNextSend = { status: 400, code: 130429 };
          await drainOutbound();
        };
        // Attempts 2, 3 and 4 still leave it queued.
        for (
          let attempt = 2;
          attempt < TRANSIENT_RETRY_MIN_ATTEMPTS;
          attempt += 1
        ) {
          await retryAfterADay();
          expect((await failedWith("throttled"))[0]).toBe("pending");
        }
        // The fifth, a day on, is the last.
        await retryAfterADay();
        expect(await failedWith("throttled")).toEqual([
          "failed",
          "whatsapp_rate_limited",
        ]);
        expect(
          (
            await workspace.tenantDb
              .selectFrom("outbound_message_intents")
              .select("last_error_code")
              .where(
                "last_error_code",
                "like",
                `${TRANSIENT_RETRY_EXPIRED_CODE}%`,
              )
              .execute()
          ).map((row) => row.last_error_code),
        ).toEqual([`${TRANSIENT_RETRY_EXPIRED_CODE}:whatsapp_rate_limited`]);
        expect(meta.sends).toHaveLength(0);
      });
    },
    120_000,
  );
});

describe("the webhook under faults and load", () => {
  integration(
    "flags that cannot be read mean 'send it again', not 'this workspace is off'",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const module = metaChannelModuleFor("whatsapp")!;
        const body = inbound(phone.id, newCustomer(), "wamid.A1", "hi");
        const [share] = module.adapter.splitEntry({
          id: WABA,
          raw: body.entry[0] as unknown as Record<string, unknown>,
        });
        const unavailable = new MetaIngestRequest(
          new Date().toISOString(),
          undefined,
          async () => ({
            dualWriteEnabled: false,
            dualWriteRevision: null,
            neutralReadsEnabled: false,
            neutralReadRevision: null,
            shadowNormalizationEnabled: false,
            shadowNormalizationRevision: null,
            writeAuthority: "legacy",
            writeAuthorityRevision: null,
            enabledProviders: [],
            providerEnableRevision: null,
            revision: null,
            source: "unavailable",
          }),
        );
        // Before: authority read as "legacy", Meta got 200, message gone.
        expect(await unavailable.deliver(module, share!)).toBe("retry");
        expect(await messages(workspace)).toHaveLength(0);
        expect(
          await new MetaIngestRequest(new Date().toISOString()).deliver(
            module,
            share!,
          ),
        ).toBe("stored");
        expect(await messages(workspace)).toHaveLength(1);
      });
    },
    120_000,
  );

  integration(
    "every event is durable before the answer, and what is not applied in time is applied by the queue",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const module = metaChannelModuleFor("whatsapp")!;
        const customer = newCustomer();
        const body = delivery(phone.id, {
          contacts: [{ profile: { name: "Ada" }, wa_id: customer }],
          messages: [1, 2, 3].map((index) => ({
            from: customer,
            id: `wamid.N${index}`,
            timestamp: seconds(Date.now() + index * 1_000),
            type: "text",
            text: { body: `message ${index}` },
          })),
        });
        const [share] = module.adapter.splitEntry({
          id: WABA,
          raw: body.entry[0] as unknown as Record<string, unknown>,
        });
        // No time at all to apply: the request can still answer 200.
        const request = new MetaIngestRequest(new Date().toISOString(), 0);
        expect(await request.deliver(module, share!)).toBe("stored");
        const reserved = await inbox(workspace);
        expect(reserved).toHaveLength(9);
        expect(reserved.every((row) => row.status === "pending")).toBe(true);
        expect(await messages(workspace)).toHaveLength(0);

        // A redelivery in the meantime reserves nothing twice.
        expect(
          await new MetaIngestRequest(new Date().toISOString(), 0).deliver(
            module,
            share!,
          ),
        ).toBe("stored");
        expect(await inbox(workspace)).toHaveLength(9);

        await makeDue(workspace);
        while ((await dispatchNextChannelEventRetry()) > 0) {
          // The retry poller applies them, in delivery order.
        }
        expect((await messages(workspace)).map((row) => row.content)).toEqual([
          "message 1",
          "message 2",
          "message 3",
        ]);
        expect(await conversations(workspace)).toHaveLength(1);
      });
    },
    120_000,
  );
});

describe("retrying a message Meta failed later", () => {
  integration(
    "queues it again instead of answering 404",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        await webhook(inbound(phone.id, customer, "wamid.Y1", "hi"));
        const [conversation] = await conversations(workspace);
        const sent = await json<{ data: { messageId: string } }>(
          await send(workspace, conversation!.id, { content: "yo" }),
        );
        const messageId = sent.data.messageId;
        await drainOutbound();
        const before = (await messages(workspace)).find(
          (row) => row.id === messageId,
        )!;
        expect(before.status).toBe("sent");
        // WhatsApp took the message, then could not deliver it.
        await webhook(
          status(phone.id, before.external_message_id!, "failed", {
            errors: [{ code: 131026, title: "Message undeliverable" }],
          }),
        );
        expect(
          (await messages(workspace)).find((row) => row.id === messageId),
        ).toMatchObject({
          status: "failed",
          metadata: { error: "whatsapp_recipient_unreachable" },
        });

        const retry = () =>
          app.request(`/api/messages/${messageId}/retry`, {
            method: "POST",
            headers: workspace.headers,
            body: "{}",
          });
        // Before: 404 "Contact or JID not found".
        expect((await retry()).status).toBe(200);
        const queued = (await messages(workspace)).find(
          (row) => row.id === messageId,
        )!;
        expect(queued.status).toBe("pending");
        expect(queued.external_message_id).toBeNull();
        expect((queued.metadata as { error?: string }).error).toBeUndefined();
        await drainOutbound();
        const again = (await messages(workspace)).find(
          (row) => row.id === messageId,
        )!;
        expect(again.status).toBe("sent");
        expect(again.external_message_id).not.toBe(before.external_message_id);
        expect(meta.sends).toHaveLength(2);
        // Not a second message in the thread.
        expect(
          (await messages(workspace)).filter(
            (row) => row.direction === "outbound",
          ),
        ).toHaveLength(1);
        // A message that is not failed is not retried.
        expect((await retry()).status).toBe(400);
      });
    },
    120_000,
  );
});

describe("one window rule for every way to send", () => {
  integration(
    "the conversation route, the contact route, retry and MCP all refuse a closed window",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        // The customer last wrote 25 hours ago.
        await webhook(
          inbound(
            phone.id,
            customer,
            "wamid.W1",
            "long ago",
            Date.now() - 25 * 60 * 60_000,
          ),
        );
        const [conversation] = await conversations(workspace);
        const refusal = {
          code: "MESSAGING_WINDOW_CLOSED",
          reason: "whatsapp_window_closed",
          templatesAvailable: true,
        };

        const viaConversation = await send(workspace, conversation!.id, {
          content: "late",
        });
        expect(viaConversation.status).toBe(409);
        expect(await json(viaConversation)).toMatchObject(refusal);

        // The older route, which checked no capabilities at all.
        const viaContact = await app.request("/api/messages", {
          method: "POST",
          headers: workspace.headers,
          body: JSON.stringify({
            contactId: conversation!.legacy_contact_id,
            content: "late",
            messageType: "text",
          }),
        });
        expect(viaContact.status).toBe(409);
        expect(await json(viaContact)).toMatchObject(refusal);

        // An agent was told "queued" for a message that then failed.
        const { token } = await createApiToken({
          userId: workspace.userId,
          companyId: workspace.companyId,
          name: "reliability",
          scopes: ["read", "write"],
        });
        const viaMcp = await app.request("http://localhost/api/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "send_message",
              arguments: { conversationId: conversation!.id, content: "late" },
            },
          }),
        });
        const mcpText = await viaMcp.text();
        expect(mcpText).toContain("MESSAGING_WINDOW_CLOSED");
        expect(mcpText).not.toContain('\\"status\\":\\"queued\\"');

        // Nothing was stored or queued by any of them.
        expect(
          (await messages(workspace)).filter(
            (row) => row.direction === "outbound",
          ),
        ).toHaveLength(0);
        expect(
          await workspace.tenantDb
            .selectFrom("outbound_message_intents")
            .select("id")
            .where("operation", "=", "send")
            .execute(),
        ).toHaveLength(0);
        // A template is still the way out.
        expect(
          (
            await send(workspace, conversation!.id, {
              messageType: "template",
              template: { name: "hello_world", language: "en_US" },
            })
          ).status,
        ).toBe(202);
      });
    },
    120_000,
  );
});

describe("a token Meta stops accepting", () => {
  integration(
    "a token without the permissions, or about to expire, is refused at connect",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const phone = newPhone();
        meta.debugToken = { scopes: ["whatsapp_business_management"] };
        const missing = await connectRequest(workspace, phone.id);
        expect(missing.status).toBe(400);
        expect(
          await json<{ code: string; error: string }>(missing),
        ).toMatchObject({ code: "WHATSAPP_PERMISSION_MISSING" });
        // The temporary token of the API Setup page: gone within a day.
        meta.debugToken = {
          scopes: [
            "whatsapp_business_management",
            "whatsapp_business_messaging",
          ],
          expires_at: Math.floor(Date.now() / 1000) + 3_600,
        };
        const shortLived = await connectRequest(workspace, phone.id);
        expect(shortLived.status).toBe(400);
        expect((await json<{ code: string }>(shortLived)).code).toBe(
          "WHATSAPP_TOKEN_SHORT_LIVED",
        );
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("id")
            .execute(),
        ).toHaveLength(0);
        // A permanent token that lists its permissions connects.
        meta.debugToken = {
          scopes: [
            "whatsapp_business_management",
            "whatsapp_business_messaging",
          ],
          expires_at: 0,
        };
        expect((await connectRequest(workspace, phone.id)).status).toBe(201);
      });
    },
    120_000,
  );

  integration(
    "is noticed, keeps receiving, and is replaced without splitting the inbox",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId, phone } = await connect(workspace);
        const customer = newCustomer();
        await webhook(inbound(phone.id, customer, "wamid.V1", "hi"));
        const [conversation] = await conversations(workspace);
        // Graph code 190: the token is expired or revoked.
        meta.failNextSend = { status: 401, code: 190 };
        await send(workspace, conversation!.id, { content: "hello" });
        await drainOutbound();
        // Before: the account still read "connected".
        expect(await account(workspace, accountId)).toMatchObject({
          status: "error",
          provider_status: "token_invalid",
        });
        expect(
          (await messages(workspace)).find((row) => row.content === "hello"),
        ).toMatchObject({
          status: "failed",
          metadata: { error: "whatsapp_token_invalid" },
        });
        // Meta still delivers; the customer's messages are not lost.
        expect(
          await webhook(inbound(phone.id, customer, "wamid.V2", "still here")),
        ).toBe(200);
        expect(
          (await messages(workspace)).some(
            (row) => row.content === "still here",
          ),
        ).toBe(true);

        // Connecting the same number with a new token updates this account.
        const replaced = await connectRequest(
          workspace,
          phone.id,
          "EAAreliabilitytokenreliabilitytoken02",
        );
        expect(replaced.status).toBe(201);
        expect((await json<{ data: { id: string } }>(replaced)).data.id).toBe(
          accountId,
        );
        expect(await account(workspace, accountId)).toMatchObject({
          status: "connected",
          provider_status: null,
        });
        expect(
          await workspace.tenantDb
            .selectFrom("channel_accounts")
            .select("id")
            .execute(),
        ).toHaveLength(1);
        expect(await conversations(workspace)).toHaveLength(1);
        await send(workspace, conversation!.id, { content: "back again" });
        await drainOutbound();
        expect(graph.calls.at(-1)?.token).toBe(
          "EAAreliabilitytokenreliabilitytoken02",
        );
        expect(meta.sends).toHaveLength(1);
      });
    },
    120_000,
  );
});

describe("the number dialled is not always the WhatsApp ID", () => {
  integration(
    "a reply under another wa_id lands in the conversation the message left from",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId, phone } = await connect(workspace);
        // A Mexican mobile as people write it, and as WhatsApp knows it.
        const suffix = unique().slice(-8);
        const dialled = `5215${suffix}0`;
        const waId = `525${suffix}0`;
        const add = (value: string) =>
          app.request(`/api/channel-accounts/${accountId}/contacts`, {
            method: "POST",
            headers: workspace.headers,
            body: JSON.stringify({ kind: "phone", value }),
          });
        const added = await json<{ data: { conversationId: string } }>(
          await add(`+${dialled}`),
        );
        meta.nextSendContact = { input: dialled, wa_id: waId };
        expect(
          (
            await send(workspace, added.data.conversationId, {
              messageType: "template",
              template: { name: "hello_world", language: "en_US" },
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends[0]!.body).toMatchObject({ to: dialled });

        // Before: this opened a second conversation, and the first one
        // stayed "window closed".
        expect(await webhook(inbound(phone.id, waId, "wamid.M1", "¿sí?"))).toBe(
          200,
        );
        const all = await conversations(workspace);
        expect(all.map((row) => row.id)).toEqual([added.data.conversationId]);
        expect(
          (await messages(workspace)).map((row) => row.conversation_id),
        ).toEqual([added.data.conversationId, added.data.conversationId]);
        // The window is open in that conversation now.
        expect(
          (
            await send(workspace, added.data.conversationId, {
              content: "Hola",
            })
          ).status,
        ).toBe(202);
        // And adding the person again by either number finds them.
        for (const value of [dialled, waId]) {
          expect(
            (await json<{ data: { conversationId: string } }>(await add(value)))
              .data.conversationId,
          ).toBe(added.data.conversationId);
        }
      });
    },
    120_000,
  );
});

describe("files WhatsApp documents no way to send", () => {
  integration(
    "are refused with a reason before anything is stored",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { accountId, phone } = await connect(workspace);
        await webhook(inbound(phone.id, newCustomer(), "wamid.Z1", "hi"));
        const [conversation] = await conversations(workspace);
        const capabilities = await json<{
          data: {
            messageTypes: {
              type: string;
              attachment?: { acceptedContentTypes?: string[] };
            }[];
          };
        }>(
          await app.request(
            `/api/channel-accounts/${accountId}/capabilities?conversationId=${conversation!.id}`,
            { headers: workspace.headers },
          ),
        );
        const accepted = (type: string) =>
          capabilities.data.messageTypes.find((entry) => entry.type === type)
            ?.attachment?.acceptedContentTypes;
        expect(accepted("image")).toEqual(["image/jpeg", "image/png"]);
        expect(accepted("document")).toContain("application/pdf");

        const upload = (type: string, name: string) =>
          uploadMedia(
            new Uint8Array([1, 2, 3, 4]),
            type,
            workspace.companyId,
            name,
          );
        const gif = await upload("image/gif", "funny.gif");
        const refused = await send(workspace, conversation!.id, {
          messageType: "image",
          mediaUrl: gif.reference,
        });
        expect(refused.status).toBe(400);
        expect(
          await json<{ code: string; reason: string }>(refused),
        ).toMatchObject({
          code: "ATTACHMENT_TYPE_UNSUPPORTED",
          reason: "image/gif",
        });
        const zip = await upload("application/zip", "files.zip");
        expect(
          (
            await send(workspace, conversation!.id, {
              messageType: "document",
              mediaUrl: zip.reference,
            })
          ).status,
        ).toBe(400);
        expect(
          (await messages(workspace)).filter(
            (row) => row.direction === "outbound",
          ),
        ).toHaveLength(0);

        // A PDF goes out, as a document, even when attached as an "image".
        const pdf = await upload("application/pdf", "quote.pdf");
        expect(
          (
            await send(workspace, conversation!.id, {
              messageType: "image",
              mediaUrl: pdf.reference,
            })
          ).status,
        ).toBe(202);
        await drainOutbound();
        expect(meta.sends[0]!.body).toMatchObject({
          type: "document",
          document: { id: "UPLOADED", filename: "quote.pdf" },
        });
      });
    },
    120_000,
  );
});

describe("WhatsApp system notices", () => {
  integration(
    "a number change is not a customer message and does not open the window",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        const customer = newCustomer();
        const newNumber = newCustomer();
        await webhook(
          inbound(
            phone.id,
            customer,
            "wamid.J1",
            "long ago",
            Date.now() - 30 * 60 * 60_000,
          ),
        );
        const [conversation] = await conversations(workspace);
        const unread = async () =>
          (
            await workspace.tenantDb
              .selectFrom("conversation_states")
              .select("unread_count")
              .executeTakeFirstOrThrow()
          ).unread_count;
        expect(await unread()).toBe(1);
        expect(
          await webhook(
            delivery(phone.id, {
              messages: [
                {
                  from: customer,
                  id: "wamid.J2",
                  timestamp: seconds(),
                  type: "system",
                  system: {
                    body: `User A changed from ${customer} to ${newNumber}`,
                    wa_id: newNumber,
                    type: "user_changed_number",
                  },
                },
              ],
            }),
          ),
        ).toBe(200);
        const notice = (await messages(workspace)).find(
          (row) => row.external_message_id === "wamid.J2",
        )!;
        expect(notice.direction).toBe("system");
        expect(notice.conversation_id).toBe(conversation!.id);
        expect(await unread()).toBe(1);
        // Before: the reply was accepted and then failed with 131047.
        expect(
          (await send(workspace, conversation!.id, { content: "hello?" }))
            .status,
        ).toBe(409);
        // The customer writes from the new number: same conversation.
        expect(
          await webhook(inbound(phone.id, newNumber, "wamid.J3", "new phone")),
        ).toBe(200);
        expect(await conversations(workspace)).toHaveLength(1);
        await send(workspace, conversation!.id, { content: "welcome back" });
        await drainOutbound();
        expect(meta.sends[0]!.body).toMatchObject({ to: newNumber });
      });
    },
    120_000,
  );
});

describe("more approved templates than the list holds", () => {
  integration(
    "a template beyond the listed pages is found by name",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        await webhook(inbound(phone.id, newCustomer(), "wamid.I1", "hi"));
        const [conversation] = await conversations(workspace);
        const sendTemplate = (name: string) =>
          send(workspace, conversation!.id, {
            messageType: "template",
            template: { name, language: "en_US" },
          });
        expect((await sendTemplate(UNLISTED_TEMPLATE.name)).status).toBe(202);
        // The list once, then that one template by name: not the same first
        // pages a second time.
        expect(meta.templateQueries).toEqual([null, UNLISTED_TEMPLATE.name]);
        await drainOutbound();
        expect(meta.sends[0]!.body).toMatchObject({
          type: "template",
          template: { name: UNLISTED_TEMPLATE.name },
        });
        expect((await sendTemplate("no_such_template")).status).toBe(404);
      });
    },
    120_000,
  );
});

describe("the refusal says what the channel can do", () => {
  integration(
    "the closed-window answer carries a code and whether templates exist",
    async () => {
      await withMetaWorkspace(loaded, {}, async (workspace) => {
        const { phone } = await connect(workspace);
        await webhook(
          inbound(
            phone.id,
            newCustomer(),
            "wamid.NN1",
            "old",
            Date.now() - 26 * 60 * 60_000,
          ),
        );
        const [conversation] = await conversations(workspace);
        const refused = await send(workspace, conversation!.id, {
          content: "late",
        });
        expect(await json(refused)).toEqual({
          error:
            "This customer has not written recently enough for a free-form message. Send a template instead.",
          code: "MESSAGING_WINDOW_CLOSED",
          reason: "whatsapp_window_closed",
          templatesAvailable: true,
        });
      });
    },
    120_000,
  );
});
