/**
 * Idle query-count benchmark for the command outbox and message delivery
 * dispatchers. Synthetic fixture only; never accepts a production database.
 *
 * Runs the real background loops against N idle workspaces (empty outboxes,
 * a ready-list row per workspace as production keeps after settlement) and
 * counts every PostgreSQL round trip, BEGIN/COMMIT included.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:4547/wati_dispatch_test \
 *   bun --preload ./src/test-env.ts src/scripts/benchmark-outbox-idle.ts
 *
 * Env: IDLE_BENCH_SECONDS (default 60), IDLE_BENCH_WORKSPACES (default 53).
 */
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import pg from "pg";
import {
  initializeCommandOutbox,
  shutdownCommandOutbox,
} from "../services/command-outbox.service.js";
import {
  initializeMessageDelivery,
  shutdownMessageDelivery,
} from "../services/message-delivery-outbox.service.js";
import {
  getSchemaName,
  shutdownTenantConnections,
} from "../services/tenant.service.js";

const url = new URL(process.env.DATABASE_URL ?? "http://invalid");
if (
  url.hostname !== "127.0.0.1" ||
  url.port !== "4547" ||
  url.pathname !== "/wati_dispatch_test"
)
  throw new Error(
    "Benchmark requires the isolated loopback dispatch database on port 4547",
  );
const seconds = Number(process.env.IDLE_BENCH_SECONDS ?? 60);
const workspaces = Number(process.env.IDLE_BENCH_WORKSPACES ?? 53);
const existing = await db
  .selectFrom("companies")
  .select("id")
  .where("status", "=", "active")
  .execute();
if (existing.length)
  throw new Error("Run only when no other integration fixtures are active");

const counts = new Map<string, number>();
let counting = false;
function classify(text: string): string {
  const q = text.replace(/\s+/g, " ").trim();
  if (/^(begin|commit|rollback)/i.test(q))
    return q.split(" ")[0]!.toUpperCase();
  for (const table of [
    "outbox_dispatch_recovery",
    "outbox_dispatch_ready",
    "message_delivery_outbox",
    "nats_outbox",
  ])
    if (q.includes(table)) return `${table}: ${q.slice(0, 48)}`;
  return q.slice(0, 64);
}
const original = pg.Client.prototype.query;
// biome-ignore lint/suspicious/noExplicitAny: instrumentation shim
(pg.Client.prototype as any).query = function (this: unknown, ...args: any[]) {
  if (counting) {
    const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
    if (typeof text === "string") {
      const key = classify(text);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  // biome-ignore lint/suspicious/noExplicitAny: instrumentation shim
  return (original as any).apply(this, args);
};

const ids = Array.from({ length: workspaces }, () => crypto.randomUUID());
try {
  await db.transaction().execute(async (trx) => {
    for (const id of ids) {
      const schema = getSchemaName(id);
      await trx
        .insertInto("companies")
        .values({
          id,
          name: "Idle benchmark",
          schema_name: schema,
          status: "active",
        })
        .execute();
      await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(trx);
      await sql`CREATE TABLE ${sql.table(`${schema}.nats_outbox`)} (
        id UUID PRIMARY KEY, subject TEXT, payload JSONB, status TEXT,
        attempts INT, next_attempt_at TIMESTAMPTZ, created_at TIMESTAMPTZ
      )`.execute(trx);
      // Settled marker: production keeps one per workspace that ever queued.
      await sql`INSERT INTO public.outbox_dispatch_ready (company_id, due_at)
        VALUES (${id}::uuid, NULL)`.execute(trx);
    }
    await sql`UPDATE public.outbox_dispatch_recovery SET next_run_at = now(), cursor = NULL WHERE id = 1`.execute(
      trx,
    );
  });

  counting = true;
  const cpuBefore = process.cpuUsage();
  const started = performance.now();
  initializeCommandOutbox();
  initializeMessageDelivery();
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  await Promise.all([shutdownCommandOutbox(), shutdownMessageDelivery()]);
  const elapsed = performance.now() - started;
  const cpu = process.cpuUsage(cpuBefore);
  counting = false;

  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const perMinute = (n: number) => Math.round((n * 60_000 * 10) / elapsed) / 10;
  console.log(
    JSON.stringify(
      {
        workspaces,
        seconds: Math.round(elapsed / 100) / 10,
        totalQueries: total,
        queriesPerMinute: perMinute(total),
        processCpuPercentOfCore:
          Math.round(((cpu.user + cpu.system) / (elapsed * 10)) * 100) / 100,
        byQuery: Object.fromEntries(
          [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => [k, v]),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  await db.transaction().execute(async (trx) => {
    for (const id of ids) {
      await sql`DROP SCHEMA IF EXISTS ${sql.id(getSchemaName(id))} CASCADE`.execute(
        trx,
      );
      await sql`DELETE FROM public.outbox_dispatch_ready WHERE company_id = ${id}::uuid`.execute(
        trx,
      );
      await trx.deleteFrom("companies").where("id", "=", id).execute();
    }
    await sql`UPDATE public.outbox_dispatch_recovery SET next_run_at = now(), cursor = NULL WHERE id = 1`.execute(
      trx,
    );
  });
  await shutdownTenantConnections();
  await db.destroy();
}
