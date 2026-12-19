import { Search, X } from "lucide-react";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ChatListSearchProps } from "../../types/chat";
import { Input } from "../ui/input";

/**
 * The inbox search box: finds conversations by who they are with and messages
 * by what they say. It uses the shared field style, so focus is the same quiet
 * ring every other input has.
 */
export function ChatListSearch({
  value,
  onChange,
  onClear,
  onFocusChange,
  placeholder,
}: ChatListSearchProps) {
  const { t } = useTranslation();

  const inputRef = useRef<HTMLInputElement>(null);

  const handleClear = useCallback(() => {
    onClear();
    inputRef.current?.focus();
  }, [onClear]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== "Escape") return;
      // First Escape empties the box, the second one leaves it.
      if (value) handleClear();
      else inputRef.current?.blur();
    },
    [handleClear, value],
  );

  return (
    <div className="relative flex w-full items-center">
      <Search
        className="pointer-events-none absolute start-3 size-4 text-fg-subtle"
        aria-hidden="true"
      />
      <Input
        ref={inputRef}
        type="text"
        enterKeyHint="search"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onFocus={() => onFocusChange?.(true)}
        onBlur={() => onFocusChange?.(false)}
        placeholder={placeholder ?? t("search.inboxPlaceholder", "Search")}
        className="h-[38px] ps-9 pe-9"
        aria-label={t("search.inboxAria", "Search chats and messages")}
        data-testid="chat-list-search"
      />
      {value && (
        <button
          type="button"
          onClick={handleClear}
          className="absolute end-1.5 grid size-7 place-items-center rounded-md text-fg-subtle transition-colors hover:bg-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          aria-label={t("common.clearSearch", "Clear search")}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
