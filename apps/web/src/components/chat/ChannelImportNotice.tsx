import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { channelDisplayName } from "@/components/connections/channel-catalog";
import {
  isImportingHistory,
  useChannelAccounts,
} from "@/hooks/useChannelAccounts";

/**
 * Says that a channel account is still bringing in its earlier messages.
 *
 * A newly linked account fills the inbox over a minute or two. Without this
 * the list simply grows on its own, which reads as either finished too early
 * or broken. It is a notice, not progress: a channel says an import is
 * running, not how far along it is.
 */
export function ChannelImportNotice() {
  const { t } = useTranslation();
  const { data: accounts = [] } = useChannelAccounts();
  const importing = accounts.filter(isImportingHistory);
  if (importing.length === 0) return null;
  const names = [
    ...new Set(importing.map((account) => channelDisplayName(account.channel))),
  ].join(", ");
  return (
    <aside
      role="status"
      aria-live="polite"
      className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] start-3 end-3 z-40 sm:start-auto sm:end-5 sm:w-[390px] lg:bottom-5"
    >
      <div className="flex items-start gap-3 rounded-2xl border border-line bg-overlay/95 p-4 shadow-lg backdrop-blur-xl">
        <Loader2
          className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-signal"
          aria-hidden="true"
        />
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium text-fg">
            {t("connections.gateway.importing", { name: names })}
          </p>
          <p className="text-xs leading-5 text-fg-muted">
            {t("connections.gateway.importingBody")}
          </p>
        </div>
      </div>
    </aside>
  );
}
