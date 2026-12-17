import { afterAll, beforeAll, expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import {
  dispatchCompany,
  dispatchPendingCommands,
  enqueueCommand,
  getCommandOutboxBacklog,
  resetCommandOutboxBacklogCache,
  resetOutboxRecoverySchedule,
} from "./command-outbox.service.js";
import {
  claimReadyWorkspace,
  claimReadyWorkspaceOrNextDue,
  finishWorkspaceDispatch,
  recoverOutboxDispatch,
  settleWorkspaceDispatch,
} from "./outbox-dispatch.service.js";
import { getMessageDeliveryWaitMs } from "./message-delivery-outbox.service.js";
import {
  createTenantSchema,
  dropTenantSchema,
  getSchemaName,
  getTenantConnection,
} from "./tenant.service.js";

const enabled = process.env.RUN_DB_INTEGRATION === "1";
const integration = enabled ? test : test.skip;
const companies = [
  crypto.randomUUID(),
  crypto.randomUUID(),
  crypto.randomUUID(),
];
const [companyA, companyB, companyC] = companies as [string, string, string];
const tenant = getTenantConnection(companyA);

beforeAll(async () => {
  if (!enabled) return;
  const url = new URL(process.env.DATABASE_URL!);
  if (
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    !["/wati_dispatch_test", "/wateaminbox"].includes(url.pathname)
  )
    throw new Error("This suite requires a local integration database");
  for (const company of companies) {
    await db
      .insertInto("companies")
      .values({
        id: company,
        name: "Dispatch fixture",
        schema_name: getSchemaName(company),
        status: "active",
      })
      .execute();
    await createTenantSchema(company);
  }
}, 120_000);

afterAll(async () => {
  if (!enabled) return;
  for (const company of companies) {
    await dropTenantSchema(company);
    await sql`DELETE FROM public.outbox_dispatch_ready WHERE company_id = ${company}::uuid`.execute(
      db,
    );
    await db.deleteFrom("companies").where("id", "=", company).execute();
  }
}, 120_000);

async function reset() {
  for (const company of companies) {
    await getTenantConnection(company).deleteFrom("nats_outbox").execute();
    await sql`DELETE FROM public.outbox_dispatch_ready WHERE company_id = ${company}::uuid`.execute(
      db,
    );
  }
}
async function enqueue(company: string) {
  return enqueueCommand(getTenantConnection(company), "TEST.dispatch", {
    type: "kill",
  });
}
async function marker(company: string) {
  return (
    await sql<{
      due_at: Date | null;
      generation: string;
      claim_token: string | null;
    }>`SELECT * FROM public.outbox_dispatch_ready WHERE company_id = ${company}::uuid`.execute(
      db,
    )
  ).rows[0];
}

integration(
  "rollback removes both command and ready marker; legacy inserts also wake dispatch",
  async () => {
    await reset();
    await expect(
      tenant.transaction().execute(async (trx) => {
        await enqueueCommand(trx, "TEST.dispatch", { type: "kill" });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await marker(companyA)).toBeUndefined();
    expect(
      await tenant.selectFrom("nats_outbox").select("id").execute(),
    ).toHaveLength(0);
    await tenant
      .insertInto("nats_outbox")
      .values({ subject: "TEST.old-api", payload: { type: "kill" } })
      .execute();
    expect((await marker(companyA))?.due_at).toBeInstanceOf(Date);
  },
);

integration(
  "replicas claim distinct workspaces; busy workspace yields; empty workspace costs no claim",
  async () => {
    await reset();
    for (let i = 0; i < 30; i++) await enqueue(companyA);
    await enqueue(companyB);
    const [a, b] = await Promise.all([
      claimReadyWorkspace(),
      claimReadyWorkspace(),
    ]);
    expect(new Set([a?.company_id, b?.company_id])).toEqual(
      new Set([companyA, companyB]),
    );
    expect(await claimReadyWorkspace()).toBeUndefined();
    const busy = a!.company_id === companyA ? a! : b!;
    expect(await dispatchCompany(companyA, async () => {})).toBe(25);
    await finishWorkspaceDispatch(busy);
    const next = await claimReadyWorkspace();
    expect(next?.company_id).toBe(companyA);
    expect(await dispatchCompany(companyA, async () => {})).toBe(5);
    await finishWorkspaceDispatch(next!);
    expect((await marker(companyA))?.due_at).toBeNull();
    expect(await marker(companyC)).toBeUndefined();
  },
);

integration(
  "enqueue racing a stale empty summary cannot lose the ready marker",
  async () => {
    await reset();
    await enqueue(companyA);
    const claim = (await claimReadyWorkspace())!;
    await dispatchCompany(companyA, async () => {});
    const generation = (await marker(companyA))!.generation;
    await enqueue(companyA);
    await settleWorkspaceDispatch(claim, generation, null);
    expect((await marker(companyA))?.due_at).not.toBeNull();
    expect((await claimReadyWorkspace())?.company_id).toBe(companyA);
  },
);

integration(
  "expired workspace claims recover and stale owners cannot clear new claims",
  async () => {
    await reset();
    await enqueue(companyA);
    const stale = (await claimReadyWorkspace())!;
    await sql`UPDATE public.outbox_dispatch_ready SET claimed_until = now() - interval '1 second' WHERE company_id = ${companyA}::uuid`.execute(
      db,
    );
    const current = (await claimReadyWorkspace())!;
    expect(current.claim_token).not.toBe(stale.claim_token);
    await settleWorkspaceDispatch(
      stale,
      (await marker(companyA))!.generation,
      null,
    );
    expect((await marker(companyA))?.claim_token).toBe(current.claim_token);
  },
);

integration(
  "failed publication respects delayed retry and recovery repairs a missing marker",
  async () => {
    await reset();
    await enqueue(companyA);
    const claim = (await claimReadyWorkspace())!;
    await dispatchCompany(companyA, async () => {
      throw new Error("offline");
    });
    await finishWorkspaceDispatch(claim);
    expect((await marker(companyA))!.due_at!.getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect(await claimReadyWorkspace()).toBeUndefined();
    await sql`DELETE FROM public.outbox_dispatch_ready WHERE company_id = ${companyA}::uuid`.execute(
      db,
    );
    await sql`UPDATE public.outbox_dispatch_recovery SET cursor = NULL, next_run_at = now() WHERE id = 1`.execute(
      db,
    );
    await recoverOutboxDispatch();
    expect((await marker(companyA))?.due_at).toBeInstanceOf(Date);
    resetCommandOutboxBacklogCache();
    expect((await getCommandOutboxBacklog()).pending).toBe(1);
  },
);

integration(
  "an empty claim reports the earliest active marker's due time in the same round trip",
  async () => {
    await reset();
    expect(await claimReadyWorkspaceOrNextDue()).toEqual({
      claim: undefined,
      nextDueMs: null,
    });
    await enqueue(companyA);
    const claimed = await claimReadyWorkspaceOrNextDue();
    expect(claimed.claim?.company_id).toBe(companyA);
    // Only marker is now claimed for 2 minutes: the hint respects the lease.
    const leased = await claimReadyWorkspaceOrNextDue();
    expect(leased.claim).toBeUndefined();
    expect(leased.nextDueMs!).toBeGreaterThan(100_000);
    await sql`UPDATE public.outbox_dispatch_ready
      SET claim_token = NULL, claimed_until = NULL, due_at = now() + interval '3 seconds'
      WHERE company_id = ${companyA}::uuid`.execute(db);
    const later = await claimReadyWorkspaceOrNextDue();
    expect(later.claim).toBeUndefined();
    expect(later.nextDueMs!).toBeGreaterThan(1_000);
    expect(later.nextDueMs!).toBeLessThanOrEqual(3_000);
    // Inactive workspaces never shorten the sleep.
    await db
      .updateTable("companies")
      .set({ status: "suspended" })
      .where("id", "=", companyA)
      .execute();
    try {
      expect((await claimReadyWorkspaceOrNextDue()).nextDueMs).toBeNull();
    } finally {
      await db
        .updateTable("companies")
        .set({ status: "active" })
        .where("id", "=", companyA)
        .execute();
    }
  },
);

integration(
  "recovery reports its wait and the dispatcher skips it until due",
  async () => {
    await reset();
    await sql`UPDATE public.outbox_dispatch_recovery SET cursor = NULL, next_run_at = now() WHERE id = 1`.execute(
      db,
    );
    expect(await recoverOutboxDispatch()).toBe(60_000);
    const wait = await recoverOutboxDispatch();
    expect(wait!).toBeGreaterThan(55_000);
    expect(wait!).toBeLessThanOrEqual(60_000);

    // The dispatcher caches the wait: further turns open no recovery transaction.
    resetOutboxRecoverySchedule();
    await dispatchPendingCommands();
    await sql`UPDATE public.outbox_dispatch_recovery SET cursor = NULL, next_run_at = now() WHERE id = 1`.execute(
      db,
    );
    await dispatchPendingCommands();
    const untouched = (
      await sql<{ due: boolean }>`SELECT next_run_at <= now() AS due
      FROM public.outbox_dispatch_recovery WHERE id = 1`.execute(db)
    ).rows[0]!;
    expect(untouched.due).toBe(true);
    resetOutboxRecoverySchedule();
    await dispatchPendingCommands();
    const ran = (
      await sql<{ due: boolean }>`SELECT next_run_at <= now() AS due
      FROM public.outbox_dispatch_recovery WHERE id = 1`.execute(db)
    ).rows[0]!;
    expect(ran.due).toBe(false);
  },
);

integration(
  "message delivery lane probe reports empty, due and future work per lane",
  async () => {
    await sql`DELETE FROM public.message_delivery_outbox WHERE company_id = ${companyA}::uuid`.execute(
      db,
    );
    try {
      expect(await getMessageDeliveryWaitMs("realtime")).toBeNull();
      await sql`INSERT INTO public.message_delivery_outbox
        (company_id, connection_id, message_id, kind, next_attempt_at)
        VALUES (${companyA}::uuid, gen_random_uuid(), gen_random_uuid(), 'push', now() + interval '30 seconds')`.execute(
        db,
      );
      expect(await getMessageDeliveryWaitMs("realtime")).toBeNull();
      const push = await getMessageDeliveryWaitMs("push");
      expect(push!).toBeGreaterThan(25_000);
      await sql`INSERT INTO public.message_delivery_outbox
        (company_id, connection_id, message_id, kind)
        VALUES (${companyA}::uuid, gen_random_uuid(), gen_random_uuid(), 'realtime')`.execute(
        db,
      );
      expect(await getMessageDeliveryWaitMs("realtime")).toBeLessThanOrEqual(0);
    } finally {
      await sql`DELETE FROM public.message_delivery_outbox WHERE company_id = ${companyA}::uuid`.execute(
        db,
      );
    }
  },
);
