import { type Kysely, sql } from "kysely";
import { forEachTenant } from "./migration-helpers.js";

/**
 * Which API replica holds a personal LINE account's live session.
 *
 * The API runs more than one replica, and a LINE account can only have one
 * live session: two processes listening on the same account fight over the
 * device registration, and both would refresh the same tokens. The lease is
 * the arbiter - a replica listens only while it holds the row, and renews it
 * on a timer so a replica that dies stops counting after one expiry.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await forEachTenant(db, async (schema) => {
    const table = sql.table(`${schema}.line_session_leases`);
    await sql`CREATE TABLE IF NOT EXISTS ${table} (
      channel_account_id UUID PRIMARY KEY
        REFERENCES ${sql.table(`${schema}.channel_accounts`)}(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (length(trim(owner_id)) > 0)
    )`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS ${sql.ref(`${schema}_lsl_expiry_idx`)}
      ON ${table} (expires_at)`.execute(db);
  });
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await forEachTenant(db, async (schema) => {
    await sql`DROP TABLE IF EXISTS ${sql.table(`${schema}.line_session_leases`)}`.execute(
      db,
    );
  });
}
