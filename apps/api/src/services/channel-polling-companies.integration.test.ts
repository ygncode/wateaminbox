import { expect, test } from "bun:test";
import { db, getTenantSchemaName } from "@wateaminbox/database";
import { listChannelPollingCompanies } from "./channel-polling-companies.js";

const integrationTest =
  process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

integrationTest(
  "channel polling skips legacy/inactive workspaces and observes authority changes on the next scan",
  async () => {
    const userId = crypto.randomUUID();
    const ids: string[] = Array.from({ length: 5 }, () => crypto.randomUUID());
    const [absent, legacy, neutral, suspended, secondNeutral] = ids;
    const candidates = async () =>
      (await listChannelPollingCompanies())
        .map(({ id }) => id)
        .filter((id) => ids.includes(id));
    try {
      await db
        .insertInto("users")
        .values({
          id: userId,
          email: `polling-${userId}@example.com`,
          password_hash: "test-only",
        })
        .execute();
      // No tenant schemas are needed to discover eligible workspaces.
      await db
        .insertInto("companies")
        .values(
          ids.map((id) => ({
            id,
            name: "Idle polling fixture",
            schema_name: getTenantSchemaName(id),
            status:
              id === suspended ? ("suspended" as const) : ("active" as const),
          })),
        )
        .execute();
      await db
        .insertInto("channel_spine_workspace_flags")
        .values(
          ids
            .filter((id) => id !== absent)
            .map((id) => ({
              company_id: id,
              write_authority:
                id === legacy ? ("legacy" as const) : ("neutral" as const),
              write_authority_revision: "test-only",
              revision: "1",
              created_by: userId,
              updated_by: userId,
            })),
        )
        .execute();
      expect(await candidates()).toEqual([neutral, secondNeutral].sort());

      await db
        .updateTable("channel_spine_workspace_flags")
        .set({ write_authority: "neutral", revision: "2" })
        .where("company_id", "=", legacy)
        .execute();
      await db
        .updateTable("channel_spine_workspace_flags")
        .set({ write_authority: "legacy", revision: "2" })
        .where("company_id", "=", neutral)
        .execute();
      expect(await candidates()).toEqual([legacy, secondNeutral].sort());

      await db
        .updateTable("companies")
        .set({ status: "active" })
        .where("id", "=", suspended)
        .execute();
      await db
        .deleteFrom("channel_spine_workspace_flags")
        .where("company_id", "=", secondNeutral)
        .execute();
      expect(await candidates()).toEqual([legacy, suspended].sort());
    } finally {
      await db.deleteFrom("companies").where("id", "in", ids).execute();
      await db.deleteFrom("users").where("id", "=", userId).execute();
    }
  },
);
