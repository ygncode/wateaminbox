import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
  sql,
} from "kysely";
import {
  candidates,
  HISTORY_MEDIA_NOT_FETCHED,
  isTenantSchemaName,
  parseMarkingArgs,
  readIdsFile,
  runHistoryMediaMarking,
  tenantSchemasQuery,
  writeIdsFile,
} from "./history-media-marking.js";

/** A Kysely whose driver answers each statement from `respond`. */
function fakeDb(
  respond: (query: CompiledQuery) => Record<string, unknown>[] = () => [],
) {
  const executed: CompiledQuery[] = [];
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      executed.push(query);
      return { rows: respond(query) as R[] };
    },
    async *streamQuery() {
      throw new Error("not supported");
    },
  };
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection;
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  };
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, executed };
}

describe("mark-history-media-unavailable arguments", () => {
  test("defaults to a dry run", () => {
    expect(parseMarkingArgs([]).mode).toBe("dry-run");
  });

  test("apply and revert require an id file", () => {
    expect(() => parseMarkingArgs(["--apply"])).toThrow("--ids-file");
    expect(() => parseMarkingArgs(["--revert"])).toThrow("--ids-file");
    expect(
      parseMarkingArgs(["--apply", "--ids-file", "/tmp/ids.json"]),
    ).toMatchObject({
      mode: "apply",
      idsFile: "/tmp/ids.json",
    });
  });

  test("rejects conflicting modes and unknown flags", () => {
    expect(() =>
      parseMarkingArgs(["--apply", "--revert", "--ids-file", "x"]),
    ).toThrow("Choose one");
    expect(() => parseMarkingArgs(["--force"])).toThrow("Unknown argument");
    expect(() => parseMarkingArgs(["--batch-size", "0"])).toThrow();
  });
});

describe("tenant schema selection", () => {
  test("the LIKE pattern reaches PostgreSQL with its escape intact", () => {
    const { db } = fakeDb();
    const compiled = tenantSchemasQuery.compile(db);
    expect(compiled.sql).toContain(String.raw`LIKE 'tenant\_%' ESCAPE '\'`);
  });

  test("schema names follow the id-file allowlist", () => {
    expect(isTenantSchemaName("tenant_0a1b2c")).toBe(true);
    expect(isTenantSchemaName("tenantXfoo")).toBe(false);
    expect(isTenantSchemaName("tenant_ABC")).toBe(false);
    expect(isTenantSchemaName('tenant_x"; drop')).toBe(false);
  });

  test("a schema outside the allowlist is never counted or marked", async () => {
    const { db, executed } = fakeDb((query) =>
      query.sql.includes("information_schema.tables")
        ? [
            { schema_name: "tenant_aaa" },
            { schema_name: "tenantXfoo" },
            { schema_name: "tenant_Upper" },
          ]
        : [{ count: "3" }],
    );
    const result = await runHistoryMediaMarking(db, {
      mode: "dry-run",
      log: () => {},
    });
    expect(result.perSchema).toEqual({ tenant_aaa: 3 });
    const counted = executed.filter((query) => query.sql.includes("count("));
    expect(counted).toHaveLength(1);
    expect(counted[0]!.sql).toContain('"tenant_aaa"."message_attachments"');
    // An explicit --schema outside the allowlist is unknown.
    await expect(
      runHistoryMediaMarking(db, {
        mode: "dry-run",
        schemas: ["tenantXfoo"],
        log: () => {},
      }),
    ).rejects.toThrow("Unknown tenant schema");
  });
});

describe("candidate predicate", () => {
  test("is scoped to never-fetched WhatsApp linked-device media", () => {
    const { db } = fakeDb();
    const compiled = sql`SELECT a.id ${candidates("tenant_aaa")}`.compile(db);
    const text = compiled.sql.replace(/\s+/g, " ");
    for (const clause of [
      "a.status = 'pending'",
      "a.provider_attachment_id IS NULL",
      "a.storage_uri IS NULL",
      "m.whatsapp_connection_id IS NOT NULL",
      "m.media_url IS NULL",
    ]) {
      expect(text).toContain(clause);
    }
  });
});

describe("id file", () => {
  async function withDir(run: (dir: string) => void | Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), "history-media-ids-"));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const record = (schemas: Record<string, string[]>) => ({
    version: 1,
    errorCode: HISTORY_MEDIA_NOT_FETCHED,
    startedAt: "2026-12-17T00:00:00Z",
    updatedAt: "2026-12-17T00:00:00Z",
    schemas,
  });

  test("writes owner-only and round-trips", () =>
    withDir((dir) => {
      const path = join(dir, "ids.json");
      const ids = { tenant_aaa: [crypto.randomUUID()] };
      writeIdsFile(path, record(ids));
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readIdsFile(path).schemas).toEqual(ids);
      // Rewrites replace the file atomically.
      writeIdsFile(path, record({}));
      expect(readIdsFile(path).schemas).toEqual({});
    }));

  test("refuses a pre-existing temporary file or symlink", () =>
    withDir((dir) => {
      const path = join(dir, "ids.json");
      const target = join(dir, "elsewhere");
      writeFileSync(target, "keep");
      symlinkSync(target, `${path}.tmp-${process.pid}`);
      expect(() => writeIdsFile(path, record({}))).toThrow();
      expect(readFileSync(target, "utf8")).toBe("keep");
    }));

  test("rejects malformed files and unsafe schema names", () =>
    withDir((dir) => {
      const path = join(dir, "ids.json");
      writeFileSync(path, "{");
      expect(() => readIdsFile(path)).toThrow();
      writeFileSync(path, JSON.stringify({ ...record({}), version: 2 }));
      expect(() => readIdsFile(path)).toThrow("not a history-media");
      writeFileSync(path, JSON.stringify(record({ 'tenant_a"; x': [] })));
      expect(() => readIdsFile(path)).toThrow("Invalid schema name");
      writeFileSync(path, JSON.stringify(record({ tenant_a: ["nope"] })));
      expect(() => readIdsFile(path)).toThrow("Invalid attachment ids");
    }));

  test("revert --schema fails on a schema the id file does not list", () =>
    withDir(async (dir) => {
      const path = join(dir, "ids.json");
      writeFileSync(
        path,
        JSON.stringify(record({ tenant_aaa: [crypto.randomUUID()] })),
      );
      const { db, executed } = fakeDb();
      await expect(
        runHistoryMediaMarking(db, {
          mode: "revert",
          idsFile: path,
          schemas: ["tenant_aab"],
          log: () => {},
        }),
      ).rejects.toThrow("tenant_aab");
      expect(executed).toHaveLength(0);
    }));
});

describe("apply", () => {
  test("reports candidates left behind by SKIP LOCKED instead of stopping silently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "history-media-apply-"));
    try {
      const { db } = fakeDb((query) => {
        if (query.sql.includes("information_schema.tables")) {
          return [{ schema_name: "tenant_aaa" }];
        }
        // Every candidate is locked by someone else: the batch picks nothing.
        if (query.sql.includes("SKIP LOCKED")) return [];
        if (query.sql.includes("count(")) return [{ count: "2" }];
        return [];
      });
      const lines: string[] = [];
      const result = await runHistoryMediaMarking(db, {
        mode: "apply",
        idsFile: join(dir, "ids.json"),
        log: (line) => lines.push(line),
      });
      expect(result.total).toBe(0);
      expect(result.remaining).toEqual({ tenant_aaa: 2 });
      expect(lines.join("\n")).toContain("left unmarked");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
