/**
 * One-off: mark never-fetched WhatsApp history media as terminal in the
 * channel-neutral attachment table.
 *
 * Per tenant schema, in batches, sets `status='failed'`,
 * `error_code='history_media_not_fetched'` on `message_attachments` rows that
 * are `pending`, have no `provider_attachment_id` (so no fetch queue owns
 * them) and whose legacy message has no stored media (`media_url IS NULL`).
 * The legacy `messages` rows are not touched, so nothing changes for users.
 *
 * Usage (production, through the api image's secret entrypoint):
 *   dc exec -T api /usr/local/bin/secret-entrypoint \
 *     bun run apps/api/dist/scripts/mark-history-media-unavailable.js [flags]
 *
 *   --dry-run                     counts per schema (default; writes nothing)
 *   --apply --ids-file <path>     mark; ids are written to <path> (0600)
 *                                 before each batch update. Refuses to
 *                                 overwrite an existing file.
 *   --revert --ids-file <path>    flip exactly those ids back to
 *                                 pending / error_code NULL (only rows still
 *                                 in the marked state)
 *   --schema <tenant_…>           limit to one schema (repeatable)
 *   --batch-size <n>              rows per batch (default 1000)
 *
 * The api container's root filesystem is read-only; `/tmp` is a tmpfs, so
 * copy the id file off the container (`dc cp`) before it is recreated.
 * Only counts and schema names are printed, never message content.
 */
import { db } from "@wateaminbox/database";
import {
  parseMarkingArgs,
  runHistoryMediaMarking,
} from "./history-media-marking.js";

try {
  await runHistoryMediaMarking(db, parseMarkingArgs(process.argv.slice(2)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await db.destroy();
}
