import { type Kysely, sql } from "kysely";
import { forEachTenant } from "./migration-helpers.js";

/**
 * Give a channel conversation its own picture.
 *
 * A group on a channel has a picture of its own, which is not any member's.
 * The endpoint avatars of migration 102 cover people; this is the same pair
 * of columns for the conversation, so a group stops showing a generic icon.
 *
 * `avatar_fetched_at` records the last attempt, successful or not, so the
 * refresh loop backs off for a group that simply has no picture.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await forEachTenant(db, async (schema) => {
    await sql`SET lock_timeout = '5s'`.execute(db);
    await sql`ALTER TABLE IF EXISTS ${sql.table(`${schema}.conversations`)}
      ADD COLUMN IF NOT EXISTS avatar_url TEXT,
      ADD COLUMN IF NOT EXISTS avatar_fetched_at TIMESTAMPTZ`.execute(db);
  });
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await forEachTenant(db, async (schema) => {
    await sql`ALTER TABLE IF EXISTS ${sql.table(`${schema}.conversations`)}
      DROP COLUMN IF EXISTS avatar_url,
      DROP COLUMN IF EXISTS avatar_fetched_at`.execute(db);
  });
}
