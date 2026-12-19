import { formatChatListTime } from "@wateaminbox/shared";
import { CornerUpRight } from "lucide-react";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { IdentityAvatarFallback } from "@/components/ui/identity-avatar-fallback";
import { formatPhoneLikeText } from "@/lib/utils";
import type { MessageSearchResult } from "../../hooks/useSearch";
import { Skeleton } from "../ui/skeleton";
import { buildSearchSnippet } from "./chat-search-snippet";

/** Heading above a group of search results; stays in view while its rows scroll. */
export function ChatSearchSectionHeader({
  label,
  count,
}: {
  label: string;
  count?: number;
}) {
  return (
    <div
      role="presentation"
      className="sticky top-0 z-10 flex items-center gap-2 border-b border-row-line bg-panel px-[calc(var(--row-inset)+0.75rem)] pt-3 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-subtle"
    >
      <span>{label}</span>
      {count !== undefined && count > 0 && (
        <span className="font-medium tabular-nums tracking-normal">
          {count}
        </span>
      )}
    </div>
  );
}

/** Placeholder with the same box as a message result row. */
export function ChatSearchMessageRowSkeleton({
  index = 0,
}: {
  index?: number;
}) {
  return (
    <div
      aria-hidden="true"
      className="list-row flex min-h-[68px] w-full items-center gap-3 border-b border-row-line px-3 py-2.5"
    >
      <Skeleton className="size-11 shrink-0 rounded-full" />
      <div className="min-w-0 flex-1">
        <div className="flex h-5 items-center justify-between gap-2">
          <Skeleton className={index % 2 ? "h-3.5 w-28" : "h-3.5 w-36"} />
          <Skeleton className="h-2.5 w-9 shrink-0" />
        </div>
        <div className="mt-0.5 flex h-5 items-center">
          <Skeleton className={index % 2 ? "h-3 w-52" : "h-3 w-40"} />
        </div>
      </div>
    </div>
  );
}

interface ChatSearchMessageRowProps {
  result: MessageSearchResult;
  query: string;
  isSelected: boolean;
  onSelect: (result: MessageSearchResult) => void;
}

/**
 * One message hit in the inbox search: whose conversation it is in, when it
 * was sent, and the line that matched with the hit marked. Selecting it opens
 * the conversation at that message.
 */
export const ChatSearchMessageRow = memo(function ChatSearchMessageRow({
  result,
  query,
  isSelected,
  onSelect,
}: ChatSearchMessageRowProps) {
  const { t } = useTranslation();

  const name = result.contactName
    ? formatPhoneLikeText(result.contactName)
    : t("chat.unknownContact", "Unknown contact");
  const time = formatChatListTime(result.timestamp, t);
  const segments = useMemo(
    () => buildSearchSnippet(result.content, query, result.highlights),
    [result.content, result.highlights, query],
  );
  // In a group the author is not the conversation, so name them.
  const author =
    !result.fromMe && result.isGroup && result.senderName
      ? formatPhoneLikeText(result.senderName)
      : null;
  const plainSnippet = segments.map((segment) => segment.text).join("");

  return (
    <button
      type="button"
      role="option"
      aria-selected={isSelected}
      aria-label={[name, author, plainSnippet, time].filter(Boolean).join(", ")}
      onClick={() => onSelect(result)}
      className={`list-row flex min-h-[68px] w-full items-center gap-3 border-b border-row-line px-3 py-2.5 text-start transition-colors duration-150 touch-manipulation active:bg-muted-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 ${
        isSelected ? "bg-selected list-row-selected" : "hover:bg-row-hover"
      }`}
    >
      <div className="size-11 shrink-0 overflow-hidden rounded-full bg-muted">
        <IdentityAvatarFallback
          displayName={name}
          identity={
            result.contactJid || result.conversationId || result.contactId
          }
          kind={result.isGroup ? "group" : "user"}
          className="text-[15px]"
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[14.5px] font-medium leading-5 tracking-[-0.005em] text-fg">
            {name}
          </span>
          <span className="shrink-0 text-[11.5px] tabular-nums text-fg-subtle">
            {time}
          </span>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[13px] leading-5 text-fg-muted">
          {result.fromMe && (
            <CornerUpRight
              className="size-3.5 shrink-0 text-fg-subtle rtl:-scale-x-100"
              aria-label={t("search.sentMessage", "Sent")}
            />
          )}
          <span className="truncate">
            {author && <span className="text-fg-subtle">{author}: </span>}
            {segments.map((segment, index) =>
              segment.match ? (
                <mark
                  key={index}
                  className="rounded-[3px] bg-highlight px-0.5 font-medium text-fg"
                >
                  {segment.text}
                </mark>
              ) : (
                <span key={index}>{segment.text}</span>
              ),
            )}
          </span>
        </div>
      </div>
    </button>
  );
});
