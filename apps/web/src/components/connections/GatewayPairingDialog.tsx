import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { QRCodeDisplay } from "@/components/whatsapp/QRCodeDisplay";
import { queryKeys } from "@/hooks/query-keys";
import {
  cancelGatewayPairing,
  type GatewayPairing,
  getGatewayPairing,
  startGatewayPairing,
  submitGatewayPairingInput,
} from "@/lib/api/channel-accounts";
import { cn } from "@/lib/utils";
import type { ChannelCatalogEntry } from "./channel-catalog";

const POLL_MS = 2_000;
/** Notice codes this build has words for. Unknown codes are not shown. */
const KNOWN_NOTICES = new Set(["single_session", "recent_history_only"]);

interface GatewayPairingDialogProps {
  entry: ChannelCatalogEntry;
  /** Set to link an existing account again after its session ended. */
  accountId?: string;
  onClose: () => void;
}

function errorCode(error: unknown): string | null {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : null;
  return typeof code === "string" ? code : null;
}

function errorMessage(error: unknown): string | null {
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? String((error as { message?: unknown }).message ?? "").trim()
      : "";
  return message || null;
}

/**
 * Link an account on a channel that pairs like a phone.
 *
 * The dialog starts a pairing and polls it. There is no confirm step: the
 * server completes the link on the poll that first sees the operator finish
 * on their phone, so the dialog only has to show where things stand.
 */
export function GatewayPairingDialog({
  entry,
  accountId,
  onClose,
}: GatewayPairingDialogProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [pairingId, setPairingId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  // The pairing to release if the dialog closes before it completes.
  const openPairing = useRef<string | null>(null);

  const start = useCallback(async () => {
    setIsStarting(true);
    setStartError(null);
    setPairingId(null);
    try {
      const created = await startGatewayPairing(entry.channel, accountId);
      openPairing.current = created.pairingId;
      setPairingId(created.pairingId);
    } catch (error) {
      setStartError(
        errorMessage(error) ?? t("connections.gateway.startFailed"),
      );
    } finally {
      setIsStarting(false);
    }
  }, [accountId, entry.channel, t]);

  // One pairing per open dialog. The ref guards against the effect running
  // twice in development, which would otherwise issue two codes.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void start();
  }, [start]);

  const { data: pairing, error: pollError } = useQuery({
    queryKey: [
      ...queryKeys.channelAccounts.all,
      "gateway-pairing",
      entry.channel,
      pairingId,
    ],
    queryFn: () => getGatewayPairing(entry.channel, pairingId!),
    enabled: Boolean(pairingId),
    // Never cached: a pairing code is a login secret, and a stale one would
    // be shown for a moment when the dialog reopens.
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: (query) => {
      const state = (query.state.data as GatewayPairing | undefined)?.state;
      if (query.state.error) return false;
      return state === "connected" || state === "failed" || state === "expired"
        ? false
        : POLL_MS;
    },
  });

  const state = pairing?.state;
  const isConnected = state === "connected";

  // The two-step verification password, when the network asks for one. Held
  // only while the field is on screen and cleared the moment it is sent.
  const [password, setPassword] = useState("");
  const [isSubmittingPassword, setIsSubmittingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const awaitingPassword = state === "password";
  useEffect(() => {
    if (!awaitingPassword) {
      setPassword("");
      setPasswordError(null);
    }
  }, [awaitingPassword]);

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (!pairingId || !password || isSubmittingPassword) return;
    const value = password;
    setPassword("");
    setPasswordError(null);
    setIsSubmittingPassword(true);
    try {
      await submitGatewayPairingInput(entry.channel, pairingId, value);
      // The next poll shows the account connected.
      await queryClient.invalidateQueries({
        queryKey: [
          ...queryKeys.channelAccounts.all,
          "gateway-pairing",
          entry.channel,
          pairingId,
        ],
      });
    } catch (error) {
      const code = errorCode(error);
      setPasswordError(
        code === "PAIRING_INPUT_REJECTED"
          ? t("connections.gateway.passwordInvalid")
          : code === "PAIRING_INPUT_LIMITED"
            ? t("connections.gateway.passwordLimited")
            : (errorMessage(error) ?? t("connections.gateway.failed")),
      );
    } finally {
      setIsSubmittingPassword(false);
    }
  };

  useEffect(() => {
    if (!isConnected) return;
    // Nothing left to release, and the account list now has a new entry.
    openPairing.current = null;
    const refresh = () =>
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
    refresh();
    // A channel starts importing history a moment after it links. Looking
    // again shortly catches that, so the screens can say an import is on.
    const timers = [2_000, 6_000].map((delay) => setTimeout(refresh, delay));
    return () => timers.forEach(clearTimeout);
  }, [isConnected, queryClient]);

  // Releasing an abandoned pairing frees the session the gateway is holding
  // for it. Best effort: it expires on its own if this request is lost.
  useEffect(
    () => () => {
      const abandoned = openPairing.current;
      if (abandoned) {
        void cancelGatewayPairing(entry.channel, abandoned).catch(
          () => undefined,
        );
      }
    },
    [entry.channel],
  );

  const failure =
    startError ??
    (pollError
      ? (errorMessage(pollError) ?? t("connections.gateway.failed"))
      : state === "expired"
        ? t("connections.gateway.expired")
        : state === "failed"
          ? pairing?.errorCode === "rejected"
            ? t("connections.gateway.rejected")
            : t("connections.gateway.failed")
          : null);
  const notices = (pairing?.notices ?? []).filter((code) =>
    KNOWN_NOTICES.has(code),
  );
  const connectedName = pairing?.account?.displayName?.trim() || entry.name;
  const restart = () => {
    // A failed pairing still counts against the gateway's limit until it
    // expires, so it is released before a new one is asked for.
    const previous = openPairing.current;
    openPairing.current = null;
    if (previous) {
      void cancelGatewayPairing(entry.channel, previous).catch(() => undefined);
    }
    void start();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="mx-4 w-[calc(100vw-2rem)] max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl p-0 sm:w-full">
        <div className="border-b border-line bg-subtle p-5 sm:p-6">
          <DialogHeader className="text-start">
            <div
              className={cn(
                "mb-2 grid h-11 w-11 place-items-center rounded-xl",
                entry.tileClassName,
              )}
            >
              {isConnected ? (
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
              ) : (
                <entry.Mark className="h-6 w-6" />
              )}
            </div>
            <DialogTitle className="text-xl">
              {isConnected
                ? t("connections.gateway.connectedTitle", { name: entry.name })
                : t("connections.gateway.linkTitle", { name: entry.name })}
            </DialogTitle>
            <DialogDescription className="leading-6">
              {isConnected
                ? t("connections.gateway.connectedBody", {
                    account: connectedName,
                  })
                : t("connections.gateway.linkHint", { name: entry.name })}
            </DialogDescription>
          </DialogHeader>
        </div>

        {!isConnected && (
          <div className="space-y-5 p-5 sm:p-6">
            {failure ? (
              <p
                role="alert"
                className="rounded-xl border border-danger/30 bg-danger-soft p-4 text-sm text-danger"
              >
                {failure}
                {pairing?.errorCode &&
                  pairing.errorCode !== "rejected" &&
                  pairing.errorCode !== "expired" && (
                    <span className="mt-1 block font-mono text-xs opacity-80">
                      {pairing.errorCode}
                    </span>
                  )}
              </p>
            ) : state === "qr" && pairing?.qr ? (
              <div className="flex flex-col items-center gap-3 text-center">
                <QRCodeDisplay
                  qrCode={pairing.qr}
                  expiresAt={
                    pairing.expiresAt ? new Date(pairing.expiresAt) : null
                  }
                  onRefresh={restart}
                  isRefreshing={isStarting}
                />
                <p className="text-sm font-medium text-fg">
                  {t("connections.gateway.scanTitle", { name: entry.name })}
                </p>
                {entry.scanHintKey && (
                  <p className="text-sm leading-6 text-fg-muted">
                    {t(entry.scanHintKey)}
                  </p>
                )}
              </div>
            ) : awaitingPassword ? (
              <form onSubmit={submitPassword} className="space-y-3">
                <div className="space-y-1">
                  <p className="text-sm font-medium text-fg">
                    {t("connections.gateway.passwordTitle")}
                  </p>
                  <p className="text-sm leading-6 text-fg-muted">
                    {t("connections.gateway.passwordBody", {
                      name: entry.name,
                    })}
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="gateway-pairing-password">
                    {t("connections.gateway.passwordLabel")}
                  </Label>
                  <Input
                    id="gateway-pairing-password"
                    type="password"
                    // Not this site's password: a manager must neither offer
                    // to fill it nor to save it.
                    autoComplete="off"
                    data-1p-ignore
                    data-lpignore="true"
                    autoFocus
                    maxLength={1024}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    disabled={isSubmittingPassword}
                    aria-invalid={Boolean(passwordError)}
                    aria-describedby="gateway-pairing-password-help"
                  />
                  <div
                    id="gateway-pairing-password-help"
                    className="space-y-1 text-xs"
                  >
                    {pairing?.hint && (
                      <p className="text-fg-subtle">
                        {t("connections.gateway.passwordHint", {
                          hint: pairing.hint,
                        })}
                      </p>
                    )}
                    {(passwordError ||
                      (pairing?.errorCode === "password_invalid" &&
                        !isSubmittingPassword &&
                        !password)) && (
                      <p role="alert" className="text-danger">
                        {passwordError ??
                          t("connections.gateway.passwordInvalid")}
                      </p>
                    )}
                  </div>
                </div>
                <Button
                  type="submit"
                  disabled={!password || isSubmittingPassword}
                  className="w-full bg-primary hover:bg-primary-hover"
                >
                  {isSubmittingPassword && (
                    <Loader2 className="me-2 h-4 w-4 animate-spin" />
                  )}
                  {t("connections.gateway.passwordSubmit")}
                </Button>
              </form>
            ) : state === "code" && pairing?.code ? (
              <div className="flex flex-col items-center gap-3 text-center">
                <p className="text-sm font-medium text-fg">
                  {t("connections.gateway.codeTitle")}
                </p>
                <p
                  aria-live="polite"
                  className="rounded-xl border border-line bg-surface px-6 py-4 font-mono text-3xl font-semibold tracking-[0.3em] text-fg"
                >
                  {pairing.code}
                </p>
                <p className="text-sm leading-6 text-fg-muted">
                  {t("connections.gateway.codeHint", { name: entry.name })}
                </p>
              </div>
            ) : (
              <div
                role="status"
                className="flex flex-col items-center gap-3 py-8 text-center"
              >
                <Loader2
                  className="h-7 w-7 animate-spin text-fg-subtle"
                  aria-hidden="true"
                />
                <p className="text-sm text-fg-muted">
                  {pairing
                    ? t("connections.gateway.finishing")
                    : t("connections.gateway.preparing")}
                </p>
              </div>
            )}

            {/* Said before the scan, not after: the consequence lands on a
                device the operator is not looking at. */}
            {!failure && notices.includes("single_session") && (
              <div className="flex gap-3 rounded-xl border border-warning/30 bg-warning-soft p-4 text-sm leading-6 text-warning">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <p>{t("connections.gateway.noticeSingleSession")}</p>
              </div>
            )}

            {/* A limit, not a risk, so it is stated plainly rather than as a
                warning: what will and will not be in the inbox afterwards. */}
            {!failure && notices.includes("recent_history_only") && (
              <p className="rounded-xl border border-line bg-subtle p-4 text-sm leading-6 text-fg-muted">
                {t("connections.gateway.noticeRecentHistory")}
              </p>
            )}
          </div>
        )}

        <DialogFooter
          className={cn(
            "gap-2 p-5 sm:p-6",
            // The header already draws the line when nothing sits between.
            !isConnected && "border-t border-line",
          )}
        >
          {isConnected ? (
            <Button
              onClick={onClose}
              className="bg-primary hover:bg-primary-hover"
            >
              {t("connections.telegram.done")}
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={onClose}>
                {t("common.cancel")}
              </Button>
              {failure && (
                <Button
                  type="button"
                  onClick={restart}
                  disabled={isStarting}
                  className="bg-primary hover:bg-primary-hover"
                >
                  {isStarting && (
                    <Loader2 className="me-2 h-4 w-4 animate-spin" />
                  )}
                  {t("connections.gateway.tryAgain")}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
