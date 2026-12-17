/**
 * Wake latency for the command outbox: let the dispatcher back off to its idle
 * ceiling, then enqueue a command inside a transaction and measure the time
 * from COMMIT until the dispatcher claims it. Synthetic loopback fixture only.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:4547/wati_dispatch_test \
 *   bun --preload ./src/test-env.ts src/scripts/benchmark-outbox-wake.ts
 */
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import {
  enqueueCommand,
  initializeCommandOutbox,
  shutdownCommandOutbox,
} from "../services/command-outbox.service.js";
import {
  getSchemaName,
  getTenantConnection,
  shutdownTenantConnections,
} from "../services/tenant.service.js";

const url = new URL(process.env.DATABASE_URL ?? "http://invalid");
if (
  url.hostname !== "127.0.0.1" ||
  url.port !== "4547" ||
  url.pathname !== "/wati_dispatch_test"
)
  throw new Error("Benchmark requires the isolated loopback database");

const id = crypto.randomUUID();
const schema = getSchemaName(id);
const latencies: number[] = [];
try {
  await db
    .insertInto("companies")
    .values({ id, name: "Wake bench", schema_name: schema, status: "active" })
    .execute();
  await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(db);
  await sql`CREATE TABLE ${sql.table(`${schema}.nats_outbox`)} (
    id UUID PRIMARY KEY, subject TEXT, payload JSONB, status TEXT,
    attempts INT, next_attempt_at TIMESTAMPTZ, created_at TIMESTAMPTZ,
    last_error TEXT, published_at TIMESTAMPTZ
  )`.execute(db);
  // Same trigger every tenant has (dispatch-schema.ts): enqueue marks ready.
  await sql`CREATE TRIGGER outbox_dispatch_ready
    AFTER INSERT OR UPDATE OR DELETE ON ${sql.table(`${schema}.nats_outbox`)}
    FOR EACH ROW EXECUTE FUNCTION public.mark_outbox_dispatch_ready()`.execute(
    db,
  );
  const tenant = getTenantConnection(id);
  // Detects the claim itself (status leaves 'pending'); publishing needs NATS.
  initializeCommandOutbox();
  for (let round = 0; round < 5; round++) {
    // Reach the 5 s ceiling (1 + 2 + 4 + 5 s of idle sleeps).
    await new Promise((resolve) => setTimeout(resolve, 13_000));
    let committedAt = 0;
    await tenant.transaction().execute(async (trx) => {
      await enqueueCommand(trx, "TEST.wake", { type: "kill" });
      // Simulate request work after the enqueue, before COMMIT.
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    committedAt = performance.now();
    for (;;) {
      const row = await tenant
        .selectFrom("nats_outbox")
        .select(["status", "attempts"])
        .executeTakeFirst();
      // Claimed, or already claimed and failed back to pending (no stream).
      if (row && (row.status !== "pending" || Number(row.attempts) > 0)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    latencies.push(Math.round(performance.now() - committedAt));
    await tenant.deleteFrom("nats_outbox").execute();
  }
  console.log(JSON.stringify({ commitToClaimMs: latencies }));
} finally {
  await shutdownCommandOutbox();
  await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(db);
  await sql`DELETE FROM public.outbox_dispatch_ready WHERE company_id = ${id}::uuid`.execute(
    db,
  );
  await db.deleteFrom("companies").where("id", "=", id).execute();
  await shutdownTenantConnections();
  await db.destroy();
  // The publisher's NATS connection would otherwise keep the process alive.
  process.exit(0);
}
