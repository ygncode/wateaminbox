import { ChevronRight, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ChannelProviderAvailability } from "@/lib/api/channel-accounts";
import { cn } from "@/lib/utils";
import {
  type ChannelCatalogEntry,
  channelUnavailableReason,
  resolveChannelCatalog,
} from "./channel-catalog";

interface ChannelPickerDialogProps {
  availability: ChannelProviderAvailability[] | undefined;
  isLoadingAvailability: boolean;
  /** Count of connected accounts per catalog key, shown on the tile. */
  connectedCounts: Record<string, number>;
  onSelect: (entry: ChannelCatalogEntry) => void;
  onCancel: () => void;
}

/**
 * The provider grid.
 *
 * Selection is the only thing this dialog does: each provider owns a
 * different connect flow (QR pairing, a bot token, an OAuth redirect), so the
 * picker hands the choice back rather than trying to host all of them.
 */
export function ChannelPickerDialog({
  availability,
  isLoadingAvailability,
  connectedCounts,
  onSelect,
  onCancel,
}: ChannelPickerDialogProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");

  const entries = useMemo(() => {
    const catalog = resolveChannelCatalog(availability);
    const needle = query.trim().toLowerCase();
    if (!needle) return catalog;
    return catalog.filter((entry) => entry.name.toLowerCase().includes(needle));
  }, [availability, query]);

  const reasonFor = (entry: ChannelCatalogEntry): string | null =>
    channelUnavailableReason(entry, availability, isLoadingAvailability);

  // What can be connected now comes first and is explained; what is only on
  // the roadmap is listed once, small, underneath. Mixing the two in one grid
  // made the picker read as half broken.
  const available = entries.filter((entry) => entry.implemented);
  const upcoming = entries.filter((entry) => !entry.implemented);

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="mx-4 w-[calc(100vw-2rem)] max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl p-0 sm:w-full">
        <div className="border-b border-line bg-subtle p-5 sm:p-6">
          <DialogHeader className="text-start">
            <DialogTitle className="text-xl">
              {t("connections.picker.title")}
            </DialogTitle>
            <DialogDescription className="leading-6">
              {t("connections.picker.description")}
            </DialogDescription>
          </DialogHeader>
          <div className="relative mt-4">
            <Search
              className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-muted"
              aria-hidden="true"
            />
            <Input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("connections.picker.search")}
              aria-label={t("connections.picker.searchAria")}
              className="ps-9"
            />
          </div>
        </div>

        <div className="space-y-6 p-5 sm:p-6">
          {entries.length === 0 && (
            <p className="py-8 text-center text-sm text-fg-muted">
              {t("connections.picker.noMatch", { query: query.trim() })}
            </p>
          )}

          {available.length > 0 && (
            <ul className="space-y-1.5">
              {available.map((entry) => {
                const reason = reasonFor(entry);
                const connected = connectedCounts[entry.key] ?? 0;
                return (
                  <li key={entry.key}>
                    <button
                      type="button"
                      disabled={Boolean(reason)}
                      onClick={() => onSelect(entry)}
                      aria-label={t("connections.picker.connect", {
                        name: entry.name,
                      })}
                      className={cn(
                        "group flex w-full items-center gap-3.5 rounded-xl border border-transparent px-3 py-2.5 text-start transition-colors",
                        reason
                          ? "cursor-not-allowed opacity-60"
                          : "hover:border-line hover:bg-fg/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      )}
                    >
                      <span
                        className={cn(
                          "grid h-11 w-11 shrink-0 place-items-center rounded-xl shadow-sm",
                          entry.tileClassName,
                        )}
                      >
                        <entry.Mark className="h-6 w-6" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold text-fg">
                            {entry.name}
                          </span>
                          {connected > 0 && (
                            <span className="shrink-0 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent">
                              {t("connections.picker.connectedCount", {
                                count: connected,
                              })}
                            </span>
                          )}
                        </span>
                        {/* Why a channel cannot be picked matters more than
                            what it is, so the reason takes the line. */}
                        <span
                          className={cn(
                            "mt-0.5 block text-xs leading-5",
                            reason ? "text-warning" : "text-fg-muted",
                          )}
                        >
                          {reason ??
                            t(`connections.picker.about.${entry.key}`, {
                              defaultValue: "",
                            })}
                        </span>
                      </span>
                      {!reason && (
                        <ChevronRight
                          className="h-4 w-4 shrink-0 text-fg-subtle transition-transform group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {upcoming.length > 0 && (
            <div className="border-t border-line pt-4">
              <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-fg-subtle">
                {t("connections.picker.comingSoon")}
              </p>
              <ul className="mt-3 flex flex-wrap gap-2">
                {upcoming.map((entry) => (
                  <li
                    key={entry.key}
                    className="flex items-center gap-2 rounded-full border border-line py-1 pe-3 ps-1 text-xs text-fg-muted"
                  >
                    <span
                      className={cn(
                        "grid h-6 w-6 place-items-center rounded-full opacity-70",
                        entry.tileClassName,
                      )}
                    >
                      <entry.Mark className="h-3.5 w-3.5" />
                    </span>
                    {entry.name}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
