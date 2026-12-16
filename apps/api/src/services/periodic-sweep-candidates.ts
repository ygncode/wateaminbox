import { db } from "@wateaminbox/database";
import { type QueryExecutorProvider, type RawBuilder, sql } from "kysely";

/** Bound statement size and planning work even on large installations. */
const BATCH_SIZE = 64;

/**
 * Read-only hints for periodic tenant sweeps. Empty workspaces share a single
 * statement instead of each opening a claim transaction. There is no cache:
 * newly committed work is visible on the next ordinary tick on every replica.
 * The caller must still recheck eligibility under its existing claim lock.
 *
 * A partially provisioned tenant can make a whole UNION fail. Fall back to
 * the original per-tenant path for that batch so its error handling continues
 * to isolate the bad tenant without hiding work in healthy ones.
 */
export async function periodicSweepCandidates<T extends { id: string }>(
  companies: readonly T[],
  hasWork: (companyId: string) => RawBuilder<boolean>,
  database: QueryExecutorProvider = db,
): Promise<T[]> {
  const candidates: T[] = [];
  for (let offset = 0; offset < companies.length; offset += BATCH_SIZE) {
    const batch = companies.slice(offset, offset + BATCH_SIZE);
    try {
      const result = await sql<{ id: string }>`${sql.join(
        batch.map(
          ({ id }) => sql`SELECT ${id}::text AS id WHERE ${hasWork(id)}`,
        ),
        sql` UNION ALL `,
      )}`.execute(database);
      const due = new Set(result.rows.map(({ id }) => id));
      candidates.push(...batch.filter(({ id }) => due.has(id)));
    } catch {
      candidates.push(...batch);
    }
  }
  return candidates;
}
