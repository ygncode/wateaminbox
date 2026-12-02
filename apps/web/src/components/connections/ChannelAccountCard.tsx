import {
  Edit2,
  Loader2,
  MoreVertical,
  Power,
  PowerOff,
  QrCode,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import type { ChannelAccount } from "@/lib/api/channel-accounts";
import { cn } from "@/lib/utils";
import { catalogEntryForAccount } from "./channel-catalog";

interface ChannelAccountCardProps {
  account: ChannelAccount;
  onDisconnect: () => void;
  isDisconnecting: boolean;
  /** Erase an already-disconnected account and the history it brought in. */
  onPurge: () => void;
  isPurging: boolean;
  onRename: (displayName: string) => void;
  isRenaming: boolean;
  onPause: () => void;
  onResume: () => void;
  /** Open the pending LINE login QR for an account that is mid-connect. */
  onShowQr?: () => void;
  isPausing: boolean;
  isResuming: boolean;
}

/** Status vocabulary is the provider's; only the wording is ours. */
const STATUS_LABEL: Record<string, string> = {
  connecting: "Connecting",
  connected: "Connected",
  degraded: "Degraded",
  disconnected: "Disconnected",
  disabled: "Disabled",
  error: "Error",
  archived: "Archived",
};

/**
 * What a LINE login is waiting for, in words.
 *
 * `qr pending` is the server's own vocabulary and reads as a stuck job; the
 * account is in fact holding a code nobody has scanned yet.
 */
const LINE_LOGIN_STATUS: Record<string, string> = {
  qr_pending: "Waiting for the QR code to be scanned",
  pin_pending: "Waiting for the PIN to be entered on the phone",
  login_pending: "Starting a LINE login",
  signed_out: "Signed out - reconnect to scan again",
};

export function ChannelAccountCard({
  account,
  onDisconnect,
  isDisconnecting,
  onPurge,
  isPurging,
  onRename,
  isRenaming,
  onPause,
  onResume,
  onShowQr,
  isPausing,
  isResuming,
}: ChannelAccountCardProps) {
  const { t } = useTranslation();
  const entry = catalogEntryForAccount(account.channel, account.provider);
  const isLive = account.status === "connected";
  // Paused by an operator, as opposed to knocked offline by the provider: the
  // difference decides whether the menu offers Resume or Disconnect.
  const isPaused = account.status === "disabled";
  // Set by the server's webhook watch: Telegram is delivering this bot's
  // updates somewhere else, or nowhere. Reconnecting registers ours again,
  // and it is the same call as resuming a paused account.
  const webhookLost =
    account.status === "error" &&
    (account.providerStatus === "webhook_taken_over" ||
      account.providerStatus === "webhook_missing");
  // LINE signs a device out when the account is opened somewhere else, when
  // the session is revoked from the phone, or when LINE ends the connection.
  // The stored credential is then dead and only a scan brings the account
  // back, but the row would otherwise read as a generic error.
  const lineSignedOut =
    account.provider === "line_personal" &&
    account.status === "error" &&
    account.providerStatus === "signed_out";
  const canResume = isPaused || webhookLost || lineSignedOut;
  // A LINE login that is waiting for a scan has a live QR on the server and
  // nothing on screen: the dialog is the only place it is shown, and closing
  // it left the account stuck in "qr pending" with no way back to the code.
  const lineConnecting =
    account.provider === "line_personal" && account.status === "connecting";
  const isBusy = isPausing || isResuming;
  const name = account.displayName?.trim() || entry?.name || account.channel;
  const [showMenu, setShowMenu] = useState(false);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  // A disconnected account keeps its conversations, so it stays listed as the
  // only handle on them. Everything it can still do is different from a live
  // account: it cannot send, pause, or resume - only be erased.
  const isArchived = Boolean(account.archivedAt);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(name);

  const commitRename = () => {
    const next = editName.trim();
    // An empty name is a slip, not an instruction to clear the label; and a
    // no-op rename should not spend a request.
    if (!next || next === name) {
      setEditing(false);
      setEditName(name);
      return;
    }
    onRename(next);
    setEditing(false);
  };

  // Only Telegram reports this today, and only a connected account is worth
  // warning about: a disconnected one has a louder problem already.
  const groupMessagesRestricted =
    account.provider === "telegram_bot" &&
    account.canReadAllGroupMessages === false &&
    isLive;

  return (
    <div className="overflow-visible rounded-xl border border-line bg-subtle">
      <div className="flex items-center gap-3 overflow-visible p-3.5">
        <div className="relative shrink-0">
          <span
            className={cn(
              "grid h-11 w-11 place-items-center rounded-xl shadow-sm",
              entry?.tileClassName ?? "bg-fg-subtle text-white",
            )}
          >
            {entry ? (
              <entry.Mark className="h-6 w-6" />
            ) : (
              <span className="text-sm font-semibold uppercase">
                {account.channel.slice(0, 2)}
              </span>
            )}
          </span>
          <span
            className={cn(
              "absolute -bottom-0.5 -end-0.5 h-3 w-3 rounded-full border-2 border-surface",
              isLive ? "bg-primary" : "bg-fg-subtle",
            )}
          />
        </div>

        <div className="min-w-0 flex-1">
          {editing ? (
            <div className="flex gap-2">
              <input
                type="text"
                value={editName}
                autoFocus
                maxLength={100}
                onChange={(event) => setEditName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitRename();
                  if (event.key === "Escape") {
                    setEditing(false);
                    setEditName(name);
                  }
                }}
                aria-label={t("connections.renameAccount", "Account name")}
                className="min-w-0 flex-1 rounded-lg border border-line bg-muted px-2 py-1 text-sm text-fg transition-all placeholder-fg-subtle focus:border-primary focus:bg-surface focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <Button size="sm" onClick={commitRename} disabled={isRenaming}>
                {isRenaming ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  t("common.save", "Save")
                )}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setEditing(false);
                  setEditName(name);
                }}
              >
                {t("common.cancel", "Cancel")}
              </Button>
            </div>
          ) : (
            <p className="truncate text-sm font-semibold text-fg">{name}</p>
          )}
          <p className="truncate text-xs text-fg-muted">
            {entry?.name ?? account.channel}
            {" · "}
            {STATUS_LABEL[account.status] ?? account.status}
            {/* The handle first: an operator recognises @a_bot, not 5326706984,
                and it is what their customers see. */}
            {account.username
              ? ` · @${account.username}`
              : account.externalAccountId
                ? ` · ${account.externalAccountId}`
                : ""}
          </p>
          {/* A provider status is the only clue when a webhook half-registered. */}
          {account.providerStatus &&
            !isLive &&
            !webhookLost &&
            !lineSignedOut && (
              <p className="truncate text-xs text-warning">
                {LINE_LOGIN_STATUS[account.providerStatus] ??
                  account.providerStatus.split("_").join(" ")}
              </p>
            )}
        </div>

        {/*
          A channel account carries the same weight as a linked WhatsApp
          number, so it gets the same affordance: a More menu, not a live
          button. Unlinking revokes the bot's webhook and erases its stored
          token - a click's distance from the resting state was too short for
          something that cannot be undone without the token again.
        */}
        <div className="relative shrink-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowMenu(!showMenu)}
            disabled={isDisconnecting || isBusy}
            className="h-8 w-8 p-0"
            aria-label={t("connections.moreActionsFor", {
              defaultValue: "More actions for {{name}}",
              name,
            })}
            title={t("connections.moreActions", "More actions")}
          >
            {isDisconnecting || isBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <MoreVertical className="h-4 w-4" />
            )}
          </Button>
          {showMenu && (
            <>
              <div
                className="fixed inset-0 z-10"
                onClick={() => setShowMenu(false)}
              />
              <div className="absolute end-0 z-20 mt-2 w-48 animate-fade-in rounded-xl border border-line bg-surface py-1.5 shadow-xl">
                <button
                  type="button"
                  className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-start text-sm text-fg transition-colors hover:bg-muted"
                  onClick={() => {
                    setEditName(name);
                    setEditing(true);
                    setShowMenu(false);
                  }}
                >
                  <Edit2 className="h-4 w-4 text-fg-subtle" />
                  {t("connections.rename", "Rename")}
                </button>
                {lineConnecting && onShowQr && (
                  <button
                    type="button"
                    className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-start text-sm text-accent transition-colors hover:bg-accent-soft"
                    onClick={() => {
                      onShowQr();
                      setShowMenu(false);
                    }}
                  >
                    <QrCode className="h-4 w-4" />
                    {t("connections.viewQrCode", "View QR code")}
                  </button>
                )}
                {canResume ? (
                  <button
                    type="button"
                    disabled={isBusy}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-start text-sm text-accent transition-colors hover:bg-accent-soft disabled:opacity-50"
                    onClick={() => {
                      onResume();
                      setShowMenu(false);
                    }}
                  >
                    {isResuming ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Power className="h-4 w-4" />
                    )}
                    {webhookLost || lineSignedOut
                      ? t("connections.reconnect", "Reconnect")
                      : t("connections.resume", "Resume")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-start text-sm text-warning transition-colors hover:bg-warning-soft disabled:opacity-50"
                    onClick={() => {
                      onPause();
                      setShowMenu(false);
                    }}
                  >
                    {isPausing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <PowerOff className="h-4 w-4" />
                    )}
                    {t("connections.disconnect", "Disconnect")}
                  </button>
                )}
                <div className="my-1.5 border-t border-line" />
                <button
                  type="button"
                  className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-start text-sm text-danger transition-colors hover:bg-danger-soft"
                  onClick={() => {
                    if (isArchived) setPurgeOpen(true);
                    else setUnlinkOpen(true);
                    setShowMenu(false);
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                  {isArchived
                    ? t("connections.deletePermanently", "Delete permanently")
                    : t("connections.archiveUnlink", "Archive & unlink")}
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {webhookLost && (
        <p className="border-t border-warning/30 bg-warning-soft px-3.5 py-2.5 text-xs leading-5 text-warning">
          {account.providerStatus === "webhook_taken_over"
            ? t("connections.telegram.webhookTakenOver")
            : t("connections.telegram.webhookMissing")}
        </p>
      )}

      {lineSignedOut && (
        <p className="border-t border-warning/30 bg-warning-soft px-3.5 py-2.5 text-xs leading-5 text-warning">
          {t("connections.line.signedOut")}
        </p>
      )}

      {groupMessagesRestricted && (
        <p className="border-t border-warning/30 bg-warning-soft px-3.5 py-2.5 text-xs leading-5 text-warning">
          <Trans
            i18nKey="connections.telegram.groupRestricted"
            components={{ code: <code className="font-mono" /> }}
          />
        </p>
      )}

      <ConfirmationDialog
        open={purgeOpen}
        onOpenChange={setPurgeOpen}
        title={t("connections.deletePermanentlyConfirm", {
          defaultValue: "Permanently delete {{name}}?",
          name,
        })}
        description={t("connections.channelPurgeDescription", {
          defaultValue:
            "This erases the conversations, messages, and customers this account brought in. Disconnecting kept them; this does not. It cannot be undone.",
        })}
        confirmText={t("connections.deletePermanentlyAction", "Delete data")}
        onConfirm={() => {
          onPurge();
          setPurgeOpen(false);
        }}
        isLoading={isPurging}
        isDestructive
      />

      <ConfirmationDialog
        open={unlinkOpen}
        onOpenChange={setUnlinkOpen}
        title={t("connections.archiveUnlinkConfirm", {
          defaultValue: "Archive and unlink {{name}}?",
          name,
        })}
        description={t("connections.channelArchiveUnlinkDescription", {
          defaultValue:
            "This removes the webhook from {{channel}} and erases the stored credential, so reconnecting needs the bot token again. Conversations, assignments, and notes are retained.",
          channel: entry?.name ?? account.channel,
        })}
        confirmText={t("connections.archiveUnlink", "Archive & unlink")}
        onConfirm={() => {
          onDisconnect();
          setUnlinkOpen(false);
        }}
        isDestructive
      />
    </div>
  );
}
