/**
 * Logic of `mark-history-media-unavailable.ts`, kept apart from the CLI so the
 * integration test can drive it against a local database.
 *
 * WhatsApp history media arrives as a deferred reference. Its channel-neutral
 * attachment row used to be written as `pending`, but nothing processes such a
 * row: the attachment fetcher claims only rows with a provider attachment id,
 * and WhatsApp media is downloaded on demand through the legacy route. The
 * code now records these rows as `failed` + `history_media_not_fetched`; this
 * marks the rows written before that change the same way.
 *
 * Only counts and schema names are printed. Message content, file names and
 * media references are never read.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { type Kysely, sql } from "kysely";

export const HISTORY_MEDIA_NOT_FETCHED = "history_media_not_fetched";
const ID_FILE_VERSION = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The one tenant-schema allowlist, shared by discovery and the id file. */
const TENANT_SCHEMA = /^tenant_[a-z0-9_]+$/;

export function isTenantSchemaName(name: string): boolean {
  return TENANT_SCHEMA.test(name);
}

export type MarkingMode = "dry-run" | "apply" | "revert";

export interface MarkingOptions {
  mode: MarkingMode;
  idsFile?: string;
  /** Restrict to these tenant schemas; every tenant schema when empty. */
  schemas?: string[];
  batchSize?: number;
  log?: (line: string) => void;
}

export interface IdsFile {
  version: number;
  errorCode: string;
  startedAt: string;
  updatedAt: string;
  /** Attachment ids per tenant schema, recorded before each batch update. */
  schemas: Record<string, string[]>;
}

export interface MarkingResult {
  /** Rows matching (dry-run), marked (apply) or reverted (revert), per schema. */
  perSchema: Record<string, number>;
  total: number;
  /** Revert only: listed ids that were not in the marked state any more. */
  skipped: number;
  /**
   * Apply only: candidates left per schema because a concurrent transaction
   * held their row lock (SKIP LOCKED). A follow-up `--dry-run` shows whether
   * they still need a second `--apply` with a new id file.
   */
  remaining: Record<string, number>;
}

export function parseMarkingArgs(argv: string[]): MarkingOptions {
  const options: MarkingOptions = { mode: "dry-run", schemas: [] };
  let modes = 0;
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    switch (flag) {
      case "--dry-run":
        options.mode = "dry-run";
        modes++;
        break;
      case "--apply":
        options.mode = "apply";
        modes++;
        break;
      case "--revert":
        options.mode = "revert";
        modes++;
        break;
      case "--ids-file":
        options.idsFile = requireValue(flag, argv[++index]);
        break;
      case "--schema":
        options.schemas!.push(requireValue(flag, argv[++index]));
        break;
      case "--batch-size": {
        const size = Number(requireValue(flag, argv[++index]));
        if (!Number.isInteger(size) || size < 1 || size > 10_000) {
          throw new Error("--batch-size must be an integer from 1 to 10000");
        }
        options.batchSize = size;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (modes > 1) {
    throw new Error("Choose one of --dry-run, --apply or --revert");
  }
  if (options.mode !== "dry-run" && !options.idsFile) {
    throw new Error(`--${options.mode} requires --ids-file <path>`);
  }
  return options;
}

function requireValue(flag: string, value: string | undefined): string {
  if (!value || value.startsWith("--"))
    throw new Error(`${flag} needs a value`);
  return value;
}

/**
 * Schemas that may hold the channel-neutral attachment table. In a template
 * literal `\\_` cooks to `\_`, so `_` is matched literally (a bare `\_`
 * would cook to `_`, a single-character wildcard). The JS filter below is the
 * authority either way.
 */
export const tenantSchemasQuery = sql<{ schema_name: string }>`
  SELECT table_schema AS schema_name
  FROM information_schema.tables
  WHERE table_schema LIKE 'tenant\\_%' ESCAPE '\\'
    AND table_name = 'message_attachments'
  ORDER BY table_schema
`;

/** Tenant schemas that have the channel-neutral attachment table. */
async function tenantSchemas<DB>(
  db: Kysely<DB>,
  only: string[],
): Promise<string[]> {
  const rows = await tenantSchemasQuery.execute(db);
  // Same allowlist as `readIdsFile`, so every schema `--apply` can mark is one
  // `--revert` accepts.
  const all = rows.rows
    .map((row) => row.schema_name)
    .filter((schema) => isTenantSchemaName(schema));
  if (only.length === 0) return all;
  const missing = only.filter((schema) => !all.includes(schema));
  if (missing.length > 0) {
    throw new Error(`Unknown tenant schema(s): ${missing.join(", ")}`);
  }
  return all.filter((schema) => only.includes(schema));
}

/**
 * The A2 predicate: never-fetched deferred WhatsApp linked-device media. Only
 * messages of a WhatsApp connection, with no provider id (no fetch queue owns
 * the row) and no stored object on either side.
 */
export function candidates(schema: string) {
  const attachments = sql.table(`${schema}.message_attachments`);
  const messages = sql.table(`${schema}.messages`);
  return sql`
    FROM ${attachments} AS a
    JOIN ${messages} AS m ON m.id = a.message_id
    WHERE a.status = 'pending'
      AND a.provider_attachment_id IS NULL
      AND a.storage_uri IS NULL
      AND m.whatsapp_connection_id IS NOT NULL
      AND m.media_url IS NULL
  `;
}

/**
 * Atomic, owner-only, durable write: a crash never leaves a truncated id list,
 * and the list is on disk before the batch it names is updated.
 *
 * The temporary file is created exclusively (`wx`), so a pre-existing file or
 * symlink at that path is refused rather than followed or reused with its old
 * mode. Compact JSON keeps the rewrite small: 62k ids are ~2.4 MB and rewrite
 * in a few milliseconds plus the fsync, which is what bounds how long a batch
 * holds its row locks.
 */
export function writeIdsFile(path: string, content: IdsFile): void {
  const temporary = `${path}.tmp-${process.pid}`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(content)}\n`);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temporary);
    throw error;
  }
  closeSync(fd);
  renameSync(temporary, path);
  // Make the rename itself durable. Not every platform can fsync a directory.
  try {
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    // Best effort; the file contents are already synced.
  }
}

export function readIdsFile(path: string): IdsFile {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as IdsFile;
  if (
    parsed?.version !== ID_FILE_VERSION ||
    parsed.errorCode !== HISTORY_MEDIA_NOT_FETCHED ||
    typeof parsed.schemas !== "object" ||
    parsed.schemas === null
  ) {
    throw new Error(`${path} is not a history-media marking id file`);
  }
  for (const [schema, ids] of Object.entries(parsed.schemas)) {
    if (!isTenantSchemaName(schema)) {
      throw new Error(`Invalid schema name in id file: ${schema}`);
    }
    if (!Array.isArray(ids) || !ids.every((id) => UUID.test(id))) {
      throw new Error(`Invalid attachment ids for ${schema} in id file`);
    }
  }
  return parsed;
}

export async function runHistoryMediaMarking<DB>(
  db: Kysely<DB>,
  options: MarkingOptions,
): Promise<MarkingResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const batchSize = options.batchSize ?? 1000;
  const result: MarkingResult = {
    perSchema: {},
    total: 0,
    skipped: 0,
    remaining: {},
  };

  if (options.mode === "revert") {
    const file = readIdsFile(options.idsFile!);
    const only = options.schemas ?? [];
    // A mistyped --schema must not "succeed" by reverting nothing.
    const missing = only.filter(
      (schema) => !Object.hasOwn(file.schemas, schema),
    );
    if (missing.length > 0) {
      throw new Error(
        `Schema(s) not in ${options.idsFile}: ${missing.join(", ")}`,
      );
    }
    for (const [schema, ids] of Object.entries(file.schemas)) {
      if (only.length > 0 && !only.includes(schema)) continue;
      let reverted = 0;
      for (let start = 0; start < ids.length; start += batchSize) {
        const batch = ids.slice(start, start + batchSize);
        // Only rows still in the marked state: a row a download has since
        // made `available` keeps its media.
        const updated = await sql<{ id: string }>`
          UPDATE ${sql.table(`${schema}.message_attachments`)}
          SET status = 'pending', error_code = NULL, updated_at = now()
          WHERE id = ANY(${batch}::uuid[])
            AND status = 'failed'
            AND error_code = ${HISTORY_MEDIA_NOT_FETCHED}
          RETURNING id
        `.execute(db);
        reverted += updated.rows.length;
        result.skipped += batch.length - updated.rows.length;
      }
      result.perSchema[schema] = reverted;
      result.total += reverted;
      log(`${schema}: reverted ${reverted} of ${ids.length}`);
    }
    log(`Total reverted: ${result.total} (skipped ${result.skipped})`);
    return result;
  }

  const schemas = await tenantSchemas(db, options.schemas ?? []);

  if (options.mode === "dry-run") {
    for (const schema of schemas) {
      const row = await sql<{ count: string }>`
        SELECT count(*)::text AS count ${candidates(schema)}
      `.execute(db);
      const count = Number(row.rows[0]?.count ?? 0);
      if (count === 0) continue;
      result.perSchema[schema] = count;
      result.total += count;
      log(`${schema}: ${count}`);
    }
    log(
      `Dry run: ${result.total} attachment row(s) in ${Object.keys(result.perSchema).length} schema(s) would be marked. Re-run with --apply --ids-file <path>.`,
    );
    return result;
  }

  // --apply
  const idsFile = options.idsFile!;
  if (existsSync(idsFile)) {
    throw new Error(
      `${idsFile} already exists; refusing to overwrite a previous id list`,
    );
  }
  const record: IdsFile = {
    version: ID_FILE_VERSION,
    errorCode: HISTORY_MEDIA_NOT_FETCHED,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    schemas: {},
  };
  writeIdsFile(idsFile, record);

  for (const schema of schemas) {
    let marked = 0;
    for (;;) {
      const batchCount = await db.transaction().execute(async (trx) => {
        // Lock the batch so the ids written below are exactly the rows the
        // update then changes; SKIP LOCKED leaves a row a concurrent download
        // is settling for the next batch.
        const picked = await sql<{ id: string }>`
          SELECT a.id ${candidates(schema)}
          ORDER BY a.id
          LIMIT ${batchSize}
          FOR UPDATE OF a SKIP LOCKED
        `.execute(trx);
        const ids = picked.rows.map((row) => row.id);
        if (ids.length === 0) return 0;
        // Ids reach the disk before the rows change, so a revert can always
        // undo everything this run touched.
        record.schemas[schema] = [...(record.schemas[schema] ?? []), ...ids];
        record.updatedAt = new Date().toISOString();
        writeIdsFile(idsFile, record);
        const updated = await sql<{ id: string }>`
          UPDATE ${sql.table(`${schema}.message_attachments`)}
          SET status = 'failed',
              error_code = ${HISTORY_MEDIA_NOT_FETCHED},
              updated_at = now()
          WHERE id = ANY(${ids}::uuid[])
          RETURNING id
        `.execute(trx);
        return updated.rows.length;
      });
      if (batchCount === 0) break;
      marked += batchCount;
    }
    if (marked > 0) {
      result.perSchema[schema] = marked;
      result.total += marked;
      log(`${schema}: marked ${marked}`);
    }
    // An empty batch means nothing *unlocked* was left. Rows a concurrent
    // transaction held are reported instead of silently left behind.
    const left = await sql<{ count: string }>`
      SELECT count(*)::text AS count ${candidates(schema)}
    `.execute(db);
    const remaining = Number(left.rows[0]?.count ?? 0);
    if (remaining > 0) {
      result.remaining[schema] = remaining;
      log(`${schema}: ${remaining} candidate(s) were locked and left unmarked`);
    }
  }
  log(`Total marked: ${result.total}. Ids saved to ${idsFile}`);
  const remainingTotal = Object.values(result.remaining).reduce(
    (sum, count) => sum + count,
    0,
  );
  if (remainingTotal > 0) {
    log(
      `${remainingTotal} candidate row(s) were locked by concurrent transactions and left unmarked. Re-run --dry-run, then --apply with a new --ids-file if they remain.`,
    );
  }
  return result;
}
