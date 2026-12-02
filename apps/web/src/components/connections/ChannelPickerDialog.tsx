import { Search } from "lucide-react";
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

        <div className="p-5 sm:p-6">
          {entries.length === 0 ? (
            <p className="py-8 text-center text-sm text-fg-muted">
              {t("connections.picker.noMatch", { query: query.trim() })}
            </p>
          ) : (
            <ul className="grid grid-cols-3 gap-x-2 gap-y-5 sm:grid-cols-4">
              {entries.map((entry) => {
                const reason = reasonFor(entry);
                const connected = connectedCounts[entry.key] ?? 0;
                return (
                  <li key={entry.key}>
                    <button
                      type="button"
                      disabled={Boolean(reason)}
                      onClick={() => onSelect(entry)}
                      title={
                        reason ??
                        t("connections.picker.connect", { name: entry.name })
                      }
                      className={cn(
                        "group flex w-full flex-col items-center gap-2 rounded-xl px-1 py-2 text-center transition-colors",
                        reason
                          ? "cursor-not-allowed opacity-40"
                          : "hover:bg-fg/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      )}
                    >
                      <span
                        className={cn(
                          "grid h-14 w-14 place-items-center rounded-2xl shadow-sm",
                          entry.tileClassName,
                        )}
                      >
                        <entry.Mark className="h-8 w-8" />
                      </span>
                      <span className="text-xs font-medium leading-tight text-fg">
                        {entry.name}
                      </span>
                      {connected > 0 && (
                        <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent">
                          {t("connections.picker.connectedCount", {
                            count: connected,
                          })}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {/* Why a provider is greyed out matters more than that it is. */}
          {entries.some((entry) => entry.implemented && reasonFor(entry)) && (
            <ul className="mt-5 space-y-1 border-t border-line pt-4 text-xs text-fg-muted">
              {entries
                .filter((entry) => entry.implemented && reasonFor(entry))
                .map((entry) => (
                  <li key={entry.key}>
                    <span className="font-medium">{entry.name}:</span>{" "}
                    {reasonFor(entry)}
                  </li>
                ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
