import { randomUUID } from "node:crypto";
import {
  LINE_PERSONAL_PROVIDER,
  type LineLoginPrompt,
  LineSession,
  type LineSessionTarget,
} from "@wateaminbox/adapter-line-personal";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import {
  createLineStoragePort,
  emitLineEvents,
  readStoredLineMedia,
  storeLineMedia,
} from "../channel-spine/providers/line-personal/ports.js";
import { env } from "../lib/env.js";
import { createLogger, formatError } from "../lib/logger.js";
import { isChannelSpineTenantReady } from "./channel-spine-readiness.service.js";
import { getTenantConnection } from "./tenant.service.js";

const logger = createLogger("LineSessions");

/**
 * How long a lease is worth without a renewal.
 *
 * Three heartbeats: one replica failing to renew for a moment must not hand
 * the account to another one, but a replica that dies must release it within
 * a minute and a half rather than never.
 */
const LEASE_TTL_MS = 90_000;
const HEARTBEAT_MS = 30_000;
/** Chats imported when an account connects. */
const BACKFILL_CHAT_LIMIT = 25;
/** Messages imported per chat: one request each, as agreed for v1. */
const BACKFILL_MESSAGES_PER_CHAT = 50;
/** How stale a sync has to be before a restart imports again. */
const BACKFILL_REFRESH_MS = 6 * 60 * 60_000;

interface LiveSession {
  target: LineSessionTarget;
  session: LineSession;
  /**
   * A QR login is in flight.
   *
   * A session that is signing in is not listening yet, and must not be
   * mistaken for one LINE has ended: reaping it would stop the attempt while
   * linejs is still waiting for the phone, and the PIN would never reach the
   * dialog.
   */
  loginPending: boolean;
}

const sessions = new Map<string, LiveSession>();
/** Accounts whose history import is running, so one attempt imports once. */
const backfillsInFlight = new Set<string>();
/** The identity this process uses to claim accounts. */
const OWNER_ID = `api:${process.pid}:${randomUUID()}`;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let heartbeatTicks = 0;
let stopping = false;

function key(target: LineSessionTarget): string {
  return `${target.companyId}:${target.channelAccountId}`;
}

export function linePersonalIsConfigured(): boolean {
  return env.LINE_PERSONAL_ENABLED === true;
}

/** The live session for an account, when this replica holds it. */
export function getLineSession(
  companyId: string,
  channelAccountId: string,
): LineSession | null {
  return sessions.get(`${companyId}:${channelAccountId}`)?.session ?? null;
}

/**
 * The accounts of a workspace this replica can make LINE requests for now.
 *
 * Work that needs a session (a deferred media download) is only worth
 * claiming for these; for any other account it would fail on arrival.
 */
export function liveLineAccountIds(companyId: string): string[] {
  const ids: string[] = [];
  for (const live of sessions.values()) {
    if (
      live.target.companyId === companyId &&
      !live.loginPending &&
      live.session.isListening
    ) {
      ids.push(live.target.channelAccountId);
    }
  }
  return ids;
}

/**
 * Take the lease for one account.
 *
 * A single statement: claim the row when it is free or its holder has let it
 * expire, and answer whether this process ended up owning it. Two replicas
 * booting at once both run this, and exactly one gets a row back - the account
 * has one live session because the database says so, not because the replicas
 * agree.
 */
async function acquireLease(target: LineSessionTarget): Promise<boolean> {
  const tenantDb = getTenantConnection(target.companyId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + LEASE_TTL_MS);
  // One transaction so the check and the write cannot interleave: two
  // replicas booting together both run this, and the row lock is what decides
  // between them. Written through the query builder rather than raw SQL so the
  // schema-qualified table name is never assembled by hand - the first attempt
  // did that, double-quoted the schema, and PostgreSQL read the result as a
  // relation called ""tenant_x".line_session_leases".
  return tenantDb.transaction().execute(async (trx) => {
    const existing = await trx
      .selectFrom("line_session_leases")
      .select(["owner_id", "expires_at"])
      .where("channel_account_id", "=", target.channelAccountId)
      .forUpdate()
      .executeTakeFirst();
    if (
      existing &&
      existing.owner_id !== OWNER_ID &&
      existing.expires_at.getTime() > now.getTime()
    ) {
      return false;
    }
    await trx
      .insertInto("line_session_leases")
      .values({
        channel_account_id: target.channelAccountId,
        owner_id: OWNER_ID,
        acquired_at: now,
        expires_at: expiresAt,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column("channel_account_id").doUpdateSet({
          owner_id: OWNER_ID,
          expires_at: expiresAt,
          updated_at: now,
        }),
      )
      .execute();
    return true;
  });
}

async function releaseLease(target: LineSessionTarget): Promise<void> {
  const tenantDb = getTenantConnection(target.companyId);
  await tenantDb
    .deleteFrom("line_session_leases")
    .where("channel_account_id", "=", target.channelAccountId)
    .where("owner_id", "=", OWNER_ID)
    .execute();
}

async function renewLease(target: LineSessionTarget): Promise<boolean> {
  const tenantDb = getTenantConnection(target.companyId);
  const now = new Date();
  const row = await tenantDb
    .updateTable("line_session_leases")
    .set({
      expires_at: new Date(now.getTime() + LEASE_TTL_MS),
      updated_at: now,
    })
    .where("channel_account_id", "=", target.channelAccountId)
    .where("owner_id", "=", OWNER_ID)
    .returning("channel_account_id")
    .executeTakeFirst();
  return Boolean(row);
}

/**
 * The login prompt, written where any replica can answer for it.
 *
 * A QR is issued to the process holding the connection, and the browser may
 * ask a different replica for it. `provider_metadata` is the account row every
 * replica already reads, so the prompt lives there rather than in the process
 * that made it.
 */
async function persistLoginPrompt(
  target: LineSessionTarget,
  prompt: LineLoginPrompt,
): Promise<void> {
  const tenantDb = getTenantConnection(target.companyId);
  await tenantDb
    .updateTable("channel_accounts")
    .set({
      provider_status: prompt.kind === "qr" ? "qr_pending" : "pin_pending",
      provider_metadata: sql`provider_metadata || ${JSON.stringify({
        lineLogin: {
          kind: prompt.kind,
          qrUrl: prompt.kind === "qr" ? prompt.value : null,
          pincode: prompt.kind === "pin" ? prompt.value : null,
          issuedAt: new Date().toISOString(),
          error: null,
        },
      })}::jsonb`,
      updated_at: new Date(),
    })
    .where("id", "=", target.channelAccountId)
    .execute();
}

async function markLoginSettled(
  target: LineSessionTarget,
  outcome:
    | { ok: true; mid: string; displayName?: string }
    | { ok: false; code: string; message: string },
): Promise<void> {
  const tenantDb = getTenantConnection(target.companyId);
  if (outcome.ok) {
    await tenantDb
      .updateTable("channel_accounts")
      .set({
        status: "connected",
        provider_status: null,
        external_account_id: outcome.mid,
        display_name: sql`COALESCE(display_name, ${outcome.displayName ?? null})`,
        connected_at: new Date(),
        provider_metadata: sql`provider_metadata || ${JSON.stringify({
          lineLogin: {
            kind: "done",
            qrUrl: null,
            pincode: null,
            issuedAt: new Date().toISOString(),
            error: null,
          },
        })}::jsonb`,
        updated_at: new Date(),
      })
      .where("id", "=", target.channelAccountId)
      .execute();
    return;
  }
  await tenantDb
    .updateTable("channel_accounts")
    .set({
      status: "error",
      provider_status: "login_failed",
      provider_metadata: sql`provider_metadata || ${JSON.stringify({
        lineLogin: {
          kind: "error",
          qrUrl: null,
          pincode: null,
          issuedAt: new Date().toISOString(),
          // LINE answers in its own words, in Japanese, inside a thrift error
          // blob. That belongs in this server's log - which already has it -
          // not in a dialog an operator reads.
          error: describeLineLoginFailure(outcome.code, outcome.message),
          code: outcome.code,
        },
      })}::jsonb`,
      updated_at: new Date(),
    })
    .where("id", "=", target.channelAccountId)
    .execute();
}

/**
 * A LINE login failure, in words an operator can act on.
 *
 * The provider reports trouble as a thrift error whose `reason` is a Japanese
 * sentence, frequently under a code that means something else entirely - a
 * block on new device verifications arrives as `E2EE_GROUP_TOO_MANY_MEMBERS`.
 * Showing that verbatim is how a dialog ends up full of mojibake-looking text
 * that says nothing about what to do next.
 */
export function describeLineLoginFailure(
  code: string,
  message: string,
): string {
  const text = `${code} ${message}`;
  if (/NOT_AUTHORIZED_DEVICE|LOGGED_OUT/i.test(text)) {
    return "LINE ended this session. Choose Reconnect and scan again.";
  }
  if (/本人確認|identity verification|temporarily/i.test(text)) {
    return "LINE is temporarily refusing to verify a new device. Wait a few minutes, then choose New code.";
  }
  if (/E2EE_GROUP_TOO_MANY_MEMBERS/i.test(text)) {
    // LINE reuses this code for several refusals; the reason alongside it is
    // the only signal, and an expired code is by far the most common.
    return "LINE did not accept this attempt. Issue a new code and scan it while it is fresh.";
  }
  if (/有効期限|expired/i.test(text)) {
    return "The QR code expired before the phone confirmed it. Choose New code and scan again.";
  }
  return "LINE could not complete the login. Try again in a moment.";
}

/** Called when LINE ends the session: the stored token is no longer usable. */
async function markSignedOut(target: LineSessionTarget): Promise<void> {
  const tenantDb = getTenantConnection(target.companyId);
  await tenantDb
    .updateTable("channel_accounts")
    .set({
      status: "error",
      provider_status: "signed_out",
      updated_at: new Date(),
    })
    .where("id", "=", target.channelAccountId)
    .where("status", "!=", "disabled")
    .execute();
}

function portsFor(target: LineSessionTarget) {
  return {
    storage: () => createLineStoragePort(target),
    emitEvents: emitLineEvents,
    storeMedia: storeLineMedia,
    storedMedia: readStoredLineMedia,
    onLoginPrompt: (
      promptTarget: LineSessionTarget,
      prompt: LineLoginPrompt,
    ) => {
      void persistLoginPrompt(promptTarget, prompt).catch((error: unknown) => {
        logger.warn(
          {
            err: formatError(error),
            channelAccountId: target.channelAccountId,
          },
          "Could not persist a LINE login prompt",
        );
      });
    },
    onLoginResult: (
      resultTarget: LineSessionTarget,
      result:
        | { ok: true; mid: string; displayName?: string }
        | { ok: false; code: string; message: string },
    ) => {
      const live = sessions.get(key(resultTarget));
      if (live) live.loginPending = false;
      void markLoginSettled(resultTarget, result)
        .then(() => {
          if (result.ok) void backfill(target);
        })
        .catch((error: unknown) => {
          logger.warn(
            {
              err: formatError(error),
              channelAccountId: target.channelAccountId,
            },
            "Could not record the LINE login result",
          );
        });
    },
    log: (
      level: "debug" | "info" | "warn" | "error",
      message: string,
      details?: Record<string, unknown>,
    ) => {
      logger[level](
        { ...details, channelAccountId: target.channelAccountId },
        message,
      );
    },
  };
}

/**
 * Import the last messages of every chat the account already had.
 *
 * The session does the paging - one listing, then one page per chat, spaced
 * out - because that work belongs with the protocol. This only decides how
 * much to ask for and records when the account was last synced.
 */
async function backfill(target: LineSessionTarget): Promise<void> {
  const live = sessions.get(key(target));
  if (!live) return;
  // A resume and the login result can both ask for the import within the same
  // second; running it twice spent one request per chat twice over.
  if (backfillsInFlight.has(key(target))) return;
  backfillsInFlight.add(key(target));
  try {
    await runBackfill(target, live);
  } finally {
    backfillsInFlight.delete(key(target));
  }
}

async function runBackfill(
  target: LineSessionTarget,
  live: LiveSession,
): Promise<void> {
  const tenantDb = getTenantConnection(target.companyId);
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select("last_sync_at")
    .where("id", "=", target.channelAccountId)
    .executeTakeFirst();
  // A replica restart is not a reason to re-page 25 chats: the import is
  // idempotent, but it is also 25 requests LINE did not ask for. Anything
  // that arrived while nothing was listening is delivered by LINE's own
  // stream on reconnect.
  if (
    account?.last_sync_at &&
    Date.now() - account.last_sync_at.getTime() < BACKFILL_REFRESH_MS
  ) {
    return;
  }
  try {
    const result = await live.session.backfill({
      chatLimit: BACKFILL_CHAT_LIMIT,
      count: BACKFILL_MESSAGES_PER_CHAT,
      // Spaced out so a fresh connect stays unremarkable to LINE.
      pauseMs: 250,
    });
    logger.info(
      {
        channelAccountId: target.channelAccountId,
        chats: result.chats,
        messages: result.messages,
        failedChats: result.failedChats,
      },
      "LINE history imported",
    );
  } catch (error) {
    logger.warn(
      { err: formatError(error), channelAccountId: target.channelAccountId },
      "LINE history import failed",
    );
  }
  await tenantDb
    .updateTable("channel_accounts")
    .set({ last_sync_at: new Date(), updated_at: new Date() })
    .where("id", "=", target.channelAccountId)
    .execute();
}

/**
 * Bring one account live on this replica, if the lease allows it.
 *
 * `login: "resume"` uses the stored token, which is the restart path;
 * `login: "qr"` starts a fresh scan, which is the connect path.
 */
export async function startLineSession(
  target: LineSessionTarget,
  options: { login: "resume" | "qr" } = { login: "resume" },
): Promise<{ started: boolean; reason?: string }> {
  if (!linePersonalIsConfigured()) {
    return { started: false, reason: "line_personal_disabled" };
  }
  const existing = sessions.get(key(target));
  if (existing?.session.isListening) {
    return { started: true };
  }
  if (!(await acquireLease(target))) {
    return { started: false, reason: "lease_held_elsewhere" };
  }
  const session = new LineSession(target, portsFor(target));
  sessions.set(key(target), {
    target,
    session,
    loginPending: options.login === "qr",
  });
  try {
    if (options.login === "qr") {
      // Not awaited: the QR arrives through the prompt port, and the route
      // answers as soon as the account row exists.
      void session.startQrLogin().catch(async (error: unknown) => {
        logger.warn(
          {
            err: formatError(error),
            channelAccountId: target.channelAccountId,
          },
          "LINE QR login failed",
        );
        sessions.delete(key(target));
        await releaseLease(target);
      });
      return { started: true };
    }
    await session.resume();
    await backfill(target);
    return { started: true };
  } catch (error) {
    logger.warn(
      { err: formatError(error), channelAccountId: target.channelAccountId },
      "LINE session could not resume",
    );
    sessions.delete(key(target));
    await releaseLease(target);
    await markSignedOut(target).catch(() => undefined);
    return { started: false, reason: "resume_failed" };
  }
}

export async function stopLineSession(
  companyId: string,
  channelAccountId: string,
  options: { logout?: boolean } = {},
): Promise<void> {
  const target = { companyId, channelAccountId };
  const live = sessions.get(key(target));
  sessions.delete(key(target));
  // `logout` is for the workspace's own decisions - unlink, pause, a fresh
  // scan - where this device should stop existing on LINE. A shutdown or a
  // lost lease keeps the registration, because the same account is expected
  // to resume on another replica.
  if (options.logout) await live?.session.logout();
  else await live?.session.stop();
  await releaseLease(target);
}

/**
 * Boot-time start: every connected account this deployment can carry.
 *
 * Only accounts the lease grants are listened to, so a two-replica deployment
 * ends up with one session per account, and a replica that restarts reclaims
 * the accounts the dead one let expire.
 */
export async function initializeLineSessions(): Promise<void> {
  stopping = false;
  if (!linePersonalIsConfigured()) return;
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    void renewAll();
    // A replica that restarted while a dead one still held a lease could not
    // claim its accounts, and would otherwise sit idle until the next restart:
    // leases expire, so the scan has to be repeated rather than done once at
    // boot. Every fourth beat (two minutes) is enough, and cheap.
    heartbeatTicks += 1;
    if (heartbeatTicks % 4 === 0) void startConnectedAccounts();
  }, HEARTBEAT_MS);
  try {
    await startConnectedAccounts();
  } catch (error) {
    logger.error({ err: formatError(error) }, "LINE session startup failed");
  }
}

async function startConnectedAccounts(): Promise<void> {
  const companies = await db
    .selectFrom("companies")
    .select("id")
    .where("status", "=", "active")
    .orderBy("id")
    .execute();
  for (const company of companies) {
    const tenantDb = getTenantConnection(company.id);
    if (!(await isChannelSpineTenantReady(tenantDb, company.id))) continue;
    const accounts = await tenantDb
      .selectFrom("channel_accounts")
      .select(["id"])
      .where("provider", "=", LINE_PERSONAL_PROVIDER)
      .where("status", "=", "connected")
      .where("archived_at", "is", null)
      .execute();
    for (const account of accounts) {
      const result = await startLineSession({
        companyId: company.id,
        channelAccountId: account.id,
      });
      if (result.started) {
        logger.info(
          { companyId: company.id, channelAccountId: account.id },
          "LINE session resumed",
        );
      }
    }
  }
}

async function renewAll(): Promise<void> {
  for (const [sessionKey, live] of sessions) {
    if (stopping) return;
    try {
      if (!live.session.isListening && !live.loginPending) {
        // LINE ended the session (signed out elsewhere, or the token was
        // rejected). Keeping the lease would make every other replica skip an
        // account nobody is listening to.
        sessions.delete(sessionKey);
        await live.session.stop();
        await releaseLease(live.target);
        continue;
      }
      const renewed = await renewLease(live.target);
      if (renewed) continue;
      // Someone else holds the account now: stop before two sessions fight
      // over one LINE registration.
      logger.warn(
        { channelAccountId: live.target.channelAccountId },
        "LINE session lease was lost; stopping this replica's session",
      );
      sessions.delete(sessionKey);
      await live.session.stop();
    } catch (error) {
      logger.warn(
        {
          err: formatError(error),
          channelAccountId: live.target.channelAccountId,
        },
        "LINE session lease renewal failed",
      );
    }
  }
}

export async function shutdownLineSessions(): Promise<void> {
  stopping = true;
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  for (const [sessionKey, live] of sessions) {
    sessions.delete(sessionKey);
    try {
      await live.session.stop();
      await releaseLease(live.target);
    } catch (error) {
      logger.warn({ err: formatError(error) }, "LINE session shutdown failed");
    }
  }
}

/**
 * The next page of a chat's older messages, fetched on demand.
 *
 * Returns how many messages were stored, so the route can tell the browser
 * whether anything came back. The caller has already checked that this
 * replica holds the session; a request that lands on the other replica is
 * answered with "not available here" instead of silently doing nothing.
 */
export async function importLineHistoryPage(
  target: LineSessionTarget,
  chatMid: string,
  options: { before: string; count?: number; requestGeneration?: number },
): Promise<{ imported: number; exhausted: boolean }> {
  const session = getLineSession(target.companyId, target.channelAccountId);
  if (!session) throw new Error("line_session_not_ready");
  const page = await session.loadOlderHistory(chatMid, {
    before: options.before,
    count: options.count ?? BACKFILL_MESSAGES_PER_CHAT,
    requestGeneration: options.requestGeneration,
  });
  return { imported: page.messageCount, exhausted: page.exhausted };
}
