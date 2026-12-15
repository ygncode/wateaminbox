import { db } from "@wateaminbox/database";

/**
 * Only neutral workspaces can have work dispatched by the channel pollers.
 * Filter once in SQL instead of reading flags for every active workspace on
 * every idle tick. Callers still read and validate current authority before
 * dispatch: this candidate list is neither cached nor an authorization gate.
 */
export function listChannelPollingCompanies() {
  return db
    .selectFrom("companies as company")
    .innerJoin(
      "channel_spine_workspace_flags as flags",
      "flags.company_id",
      "company.id",
    )
    .select("company.id")
    .where("company.status", "=", "active")
    .where("flags.write_authority", "=", "neutral")
    .orderBy("company.id")
    .execute();
}
