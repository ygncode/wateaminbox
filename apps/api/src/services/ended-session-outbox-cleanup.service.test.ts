import { expect, test } from "bun:test";
import {
  type CompiledQuery,
  type DatabaseConnection,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import {
  deleteEndedSessionOutboxRows,
  runEndedSessionOutboxCleanupCycle,
} from "./ended-session-outbox-cleanup.service.js";

function fixture(
  respond: (query: CompiledQuery) => {
    rows: unknown[];
    numAffectedRows?: bigint;
  },
) {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<DatabaseConnection> {
      return {
        async executeQuery<R>(query: CompiledQuery) {
          queries.push(query);
          const { rows, numAffectedRows } = respond(query);
          return { rows: rows as R[], numAffectedRows };
        },
        async *streamQuery<R>() {
          yield { rows: [] as R[] };
        },
      };
    }
  }
  const database = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new Driver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { queries, database };
}

test("an idle tick is a single read and touches no tenant", async () => {
  const { queries, database } = fixture(() => ({ rows: [] }));
  expect(await runEndedSessionOutboxCleanupCycle(database)).toBe(0);
  expect(queries).toHaveLength(1);
  expect(queries[0].sql).not.toMatch(/DELETE/i);
  expect(queries[0].sql).toContain("worker_registry");
});

test("only candidate tenants are swept, against their own schema", async () => {
  const company = "2f17ea92-0000-4000-8000-000000000001";
  const session = "8d24cb2a-3f1d-4eaf-9c1a-5ee232c733f2";
  const { queries, database } = fixture((query) =>
    /^\s*SELECT company\.id/.test(query.sql)
      ? { rows: [{ company_id: company, session_ids: [session] }] }
      : { rows: [], numAffectedRows: 1n },
  );
  expect(await runEndedSessionOutboxCleanupCycle(database)).toBe(1);
  expect(queries).toHaveLength(2);
  expect(queries[1].sql).toContain(
    '"tenant_2f17ea92_0000_4000_8000_000000000001"."whatsapp_connection_sessions"',
  );
  expect(queries[1].sql).toContain("ended_at IS NOT NULL");
  expect(queries[1].sql).toContain("session.status = 'ended'");
  expect(queries[1].parameters).toContain(company);
});

test("each batch deletes newest rows first, so markers go before their blockers", async () => {
  const company = "2f17ea92-0000-4000-8000-000000000001";
  const { queries, database } = fixture(() => ({
    rows: [],
    numAffectedRows: 0n,
  }));
  await deleteEndedSessionOutboxRows(company, ["a"], { database });
  const doomed = queries[0].sql.replace(/\s+/g, " ");
  expect(doomed).toMatch(
    /ORDER BY outbox\.event_order DESC LIMIT \$\d+ FOR UPDATE OF outbox SKIP LOCKED/,
  );
});

test("a malformed company id never names a schema", async () => {
  const { queries, database } = fixture(() => ({ rows: [] }));
  expect(
    await deleteEndedSessionOutboxRows('x"; DROP SCHEMA public; --', ["a"], {
      database,
    }),
  ).toBe(0);
  expect(queries).toHaveLength(0);
});
