import { createLogger, formatError } from "../lib/logger.js";
import {
  deletedWorkspacesHoldingMetaAccounts,
  releaseMetaAccountsOfCompany,
} from "./meta-account.service.js";

const logger = createLogger("DeletedWorkspaceMetaCleanup");

/** Bounds how long a deleted workspace's token can stay stored. */
const CYCLE_INTERVAL_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<void> | null = null;
let stopping = false;

/**
 * Finish the release of every deleted workspace that still holds a number or
 * a Page: free it, erase its token, stop Meta delivering for it.
 *
 * A workspace is deleted by its `companies.status`, which is not only
 * written by this API's own delete route, and that route's release can be
 * cut short. An idle cycle is one query and calls nobody. It runs with no
 * Meta app configured too: a token stored before Meta was switched off still
 * has to go. Several replicas are safe; see `releaseMetaAccountsOfCompany`.
 */
export async function runDeletedWorkspaceMetaCleanupCycle(): Promise<void> {
  for (const companyId of await deletedWorkspacesHoldingMetaAccounts()) {
    if (stopping) return;
    logger.info({ companyId }, "Releasing a deleted workspace's Meta accounts");
    await releaseMetaAccountsOfCompany(companyId);
  }
}

export function initializeDeletedWorkspaceMetaCleanup(): void {
  if (timer) return;
  stopping = false;
  const run = () => {
    if (inFlight || stopping) return;
    inFlight = runDeletedWorkspaceMetaCleanupCycle()
      .catch((error) => {
        logger.error(
          { err: formatError(error) },
          "Deleted-workspace Meta cleanup cycle failed",
        );
      })
      .finally(() => {
        inFlight = null;
      });
  };
  run();
  timer = setInterval(run, CYCLE_INTERVAL_MS);
  // Shutdown clears it explicitly; it must not keep the process alive.
  timer.unref?.();
}

export async function shutdownDeletedWorkspaceMetaCleanup(): Promise<void> {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = null;
  await inFlight;
}
