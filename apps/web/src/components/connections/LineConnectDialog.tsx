import { CheckCircle2, KeyRound, Loader2, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { QRCodeDisplay } from "@/components/whatsapp/QRCodeDisplay";
import type { LineLoginStatus } from "@/lib/api/channel-accounts";
import { LineMark } from "./channel-icons";

/**
 * How long the dialog treats a QR as fresh, in seconds.
 *
 * This is a nudge, not a promise: LINE does not publish a lifetime for the URL
 * it hands back, and the attempt itself dies when the client's long-poll budget
 * runs out. The countdown exists so an operator who scanned a code that LINE
 * has since forgotten has an obvious next step - ask for a new one.
 */
const QR_LIFETIME_SECONDS = 300;

interface LineConnectDialogProps {
  /** The attempt's current step, once the account exists. */
  status: LineLoginStatus | undefined;
  isStarting: boolean;
  isRestarting: boolean;
  /** Failure of the connect or restart call itself. */
  error: string | null;
  /** Set once LINE reports the account signed in. */
  connectedName: string | null;
  /**
   * Whether an account row already exists for this attempt.
   *
   * Starting over means a *new code on that account*, never a new account: a
   * second row for the same phone is a second device registration, and it
   * splits the imported history across two accounts.
   */
  hasAccount: boolean;
  onStart: () => void;
  onRestart: () => void;
  onCancel: () => void;
}

export function LineConnectDialog({
  status,
  isStarting,
  isRestarting,
  error,
  connectedName,
  hasAccount,
  onStart,
  onRestart,
  onCancel,
}: LineConnectDialogProps) {
  const { t } = useTranslation();
  const step = connectedName ? "connected" : (status?.status ?? "intro");
  const expiresAt = status?.qrIssuedAt
    ? new Date(
        new Date(status.qrIssuedAt).getTime() + QR_LIFETIME_SECONDS * 1_000,
      )
    : null;

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="mx-4 w-[calc(100vw-2rem)] max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl p-0 sm:w-full">
        <div className="border-b border-line bg-subtle p-5 sm:p-6">
          <DialogHeader className="text-start">
            <div className="mb-2 grid h-11 w-11 place-items-center rounded-xl bg-brand-line text-white">
              {step === "connected" ? (
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
              ) : (
                <LineMark className="h-6 w-6" />
              )}
            </div>
            <DialogTitle className="text-xl">
              {step === "connected"
                ? t("connections.line.connected")
                : t("connections.line.connectTitle")}
            </DialogTitle>
            <DialogDescription className="leading-6">
              {step === "connected"
                ? t("connections.line.connectedBody", {
                    name: connectedName,
                  })
                : t("connections.line.connectHint")}
            </DialogDescription>
          </DialogHeader>
        </div>

        <div className="space-y-5 p-5 sm:p-6">
          {error && (
            <p
              role="alert"
              className="rounded-xl border border-danger/30 bg-danger-soft p-4 text-sm text-danger"
            >
              {error}
            </p>
          )}
          {status?.error && step !== "connected" && (
            <p
              role="alert"
              className="rounded-xl border border-danger/30 bg-danger-soft p-4 text-sm text-danger"
            >
              {status.error}
            </p>
          )}

          {step === "qr" && status?.qrUrl && (
            <div className="space-y-4 text-center">
              <div>
                <p className="text-sm font-semibold">
                  {t("connections.line.scanTitle")}
                </p>
                <p className="mt-1 text-xs leading-5 text-fg-muted">
                  {t("connections.line.scanHint")}
                </p>
              </div>
              <div className="grid place-items-center">
                <QRCodeDisplay
                  qrCode={status.qrUrl}
                  expiresAt={expiresAt}
                  onRefresh={onRestart}
                  isRefreshing={isRestarting}
                  small
                />
              </div>
            </div>
          )}

          {step === "pin" && status?.pincode && (
            <div className="space-y-3 text-center">
              <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-accent-soft text-accent">
                <KeyRound className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <p className="text-sm font-semibold">
                  {t("connections.line.pinTitle")}
                </p>
                <p className="mt-1 text-xs leading-5 text-fg-muted">
                  {t("connections.line.pinHint")}
                </p>
              </div>
              <p
                className="font-mono text-3xl tracking-[0.3em] text-fg"
                // The PIN is a one-time value the phone prompts for; reading
                // it aloud is the point, so it is not hidden.
                aria-label={t("connections.line.pinTitle")}
              >
                {status.pincode}
              </p>
            </div>
          )}

          {(step === "intro" || step === "pending") && (
            <div className="grid place-items-center gap-3 py-4">
              {step === "pending" || isStarting ? (
                <>
                  <Loader2 className="h-6 w-6 animate-spin text-fg-muted" />
                  <p className="text-xs text-fg-muted">
                    {t("connections.line.preparing")}
                  </p>
                </>
              ) : (
                <LineMark className="h-10 w-10 text-brand-line" />
              )}
            </div>
          )}

          {/* Stated before connecting, not after: this is a personal account
              on LINE's client protocol, not the official Messaging API, and
              nobody should discover that from a support reply. */}
          <div className="rounded-xl border border-note-line bg-note p-4 text-sm leading-6 text-note-fg">
            <p className="font-semibold">
              {t("connections.line.personalTitle")}
            </p>
            <p className="mt-1 text-note-fg/80">
              {t("connections.line.personalBody")}
            </p>
          </div>
        </div>

        <DialogFooter className="gap-2 border-t border-line p-5 sm:p-6">
          {step === "connected" ? (
            <Button onClick={onCancel} className="bg-primary">
              {t("connections.line.done")}
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={onCancel}>
                {t("common.cancel")}
              </Button>
              {hasAccount ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={onRestart}
                  disabled={isRestarting}
                >
                  {isRestarting ? (
                    <>
                      <Loader2 className="me-2 h-4 w-4 animate-spin" />
                      {t("connections.line.preparing")}
                    </>
                  ) : (
                    <>
                      <RefreshCw className="me-2 h-4 w-4" />
                      {t("connections.line.restart")}
                    </>
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  onClick={onStart}
                  disabled={isStarting}
                  className="bg-primary hover:bg-primary-hover"
                >
                  {isStarting ? (
                    <>
                      <Loader2 className="me-2 h-4 w-4 animate-spin" />
                      {t("connections.line.connecting")}
                    </>
                  ) : (
                    t("connections.line.connect")
                  )}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
