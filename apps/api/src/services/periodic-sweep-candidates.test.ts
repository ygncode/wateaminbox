import { expect, test } from "bun:test";
import {
  type CompiledQuery,
  type DatabaseConnection,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from "kysely";
import { periodicSweepCandidates } from "./periodic-sweep-candidates.js";

function fixture(respond: (query: CompiledQuery) => { id: string }[]) {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<DatabaseConnection> {
      return {
        async executeQuery<R>(query: CompiledQuery) {
          queries.push(query);
          return { rows: respond(query) as R[] };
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

test("empty company list makes no database call", async () => {
  const { database, queries } = fixture(() => []);
  expect(await periodicSweepCandidates([], () => sql`true`, database)).toEqual(
    [],
  );
  expect(queries).toHaveLength(0);
  await database.destroy();
});

test("bounds batches, preserves tenant order, and binds company identifiers", async () => {
  const companies = Array.from({ length: 130 }, (_, i) => ({
    id: `tenant-${i}`,
  }));
  companies[0].id = "untrusted' UNION SELECT 'id";
  const { database, queries } = fixture((query) =>
    [...query.parameters].reverse().map((id) => ({ id: String(id) })),
  );
  expect(
    await periodicSweepCandidates(companies, () => sql`true`, database),
  ).toEqual(companies);
  expect(queries.map((query) => query.parameters.length)).toEqual([64, 64, 2]);
  expect(queries[0].sql).not.toContain(companies[0].id);
  await database.destroy();
});

test("failed batch falls back to its original tenant paths without hiding later work", async () => {
  const companies = Array.from({ length: 65 }, (_, i) => ({ id: String(i) }));
  const { database, queries } = fixture((query) => {
    if (query.parameters.includes("0")) throw new Error("missing tenant table");
    return [{ id: "64" }];
  });
  expect(
    await periodicSweepCandidates(companies, () => sql`true`, database),
  ).toEqual(companies);
  expect(queries).toHaveLength(2);
  await database.destroy();
});

test("an idle result is never cached across ticks", async () => {
  let due = false;
  const { database, queries } = fixture(() =>
    due ? [{ id: "workspace" }] : [],
  );
  const companies = [{ id: "workspace" }];
  expect(
    await periodicSweepCandidates(companies, () => sql`true`, database),
  ).toEqual([]);
  due = true;
  expect(
    await periodicSweepCandidates(companies, () => sql`true`, database),
  ).toEqual(companies);
  expect(queries).toHaveLength(2);
  await database.destroy();
});
