import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { api, buildQueryString } from "@/lib/api/client";
import { queryKeys } from "./query-keys";

export interface MessageSearchResult {
  id: string;
  /** Empty for a channel thread that has no customer row yet. */
  contactId: string;
  conversationId?: string | null;
  contactName: string | null;
  contactJid: string | null;
  isGroup: boolean;
  messageId: string | null;
  content: string | null;
  messageType: string | null;
  fromMe?: boolean;
  senderName?: string | null;
  timestamp: string;
  highlights: string | null;
  rank: number;
}

export interface MessageSearchOptions {
  limit?: number;
  offset?: number;
  contactId?: string;
  conversationId?: string;
  startDate?: string;
  endDate?: string;
  messageTypes?: string[];
}

/**
 * Extended query keys for search with custom patterns
 * Uses the base queryKeys.search and extends with search-specific keys
 */
export const searchKeys = {
  get all() {
    return queryKeys.search.all;
  },
  lists: queryKeys.search.lists,
  list: queryKeys.search.list,
  details: queryKeys.search.details,
  detail: queryKeys.search.detail,
  messages: (query: string, options?: MessageSearchOptions) =>
    [...queryKeys.search.all, "messages", query, options] as const,
};

export const INBOX_MESSAGE_SEARCH_PAGE_SIZE = 20;

interface MessageSearchPage {
  query: string;
  data: MessageSearchResult[];
  pagination: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
}

/**
 * Message hits for the inbox search box, across every conversation the reader
 * can see (optionally one account), paged by offset as the user asks for more.
 */
export function useInboxMessageSearch(
  query: string,
  options: { accountId?: string; enabled?: boolean } = {},
) {
  const trimmed = query.trim();
  const { accountId, enabled = true } = options;
  return useInfiniteQuery({
    queryKey: [
      ...queryKeys.search.all,
      "inbox-messages",
      trimmed,
      accountId ?? null,
    ] as const,
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.get<MessageSearchPage>(
        `/search/messages${buildQueryString({
          q: trimmed,
          limit: INBOX_MESSAGE_SEARCH_PAGE_SIZE,
          offset: pageParam,
          ...(accountId ? { accountId } : {}),
        })}`,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.pagination.hasMore
        ? lastPage.pagination.offset + lastPage.data.length
        : undefined,
    enabled: enabled && trimmed.length >= 2,
    // Search is rate limited per user; a retry only spends the budget faster.
    retry: false,
    // Keep the last results on screen while the next query is in flight, so
    // the list does not collapse to placeholders on every pause in typing.
    placeholderData: keepPreviousData,
    staleTime: 1000 * 30,
    gcTime: 1000 * 60 * 5,
  });
}

/**
 * Hook for searching messages within a specific conversation
 */
export function useConversationSearch(
  query: string,
  scope: { contactId?: string; conversationId?: string } | string | undefined,
  enabled: boolean = true,
) {
  const contactId = typeof scope === "string" ? scope : scope?.contactId;
  const conversationId =
    typeof scope === "string" ? undefined : scope?.conversationId;
  return useQuery<
    {
      query: string;
      data: MessageSearchResult[];
      pagination: {
        total: number;
        limit: number;
        offset: number;
        hasMore: boolean;
      };
    },
    Error
  >({
    queryKey: searchKeys.messages(query, { contactId, conversationId }),
    queryFn: async () => {
      const params: Record<string, unknown> = {
        q: query,
        limit: 50,
      };
      if (conversationId) params.conversationId = conversationId;
      else if (contactId) params.contactId = contactId;

      const queryString = buildQueryString(params);
      return api.get(`/search/messages${queryString}`);
    },
    enabled:
      enabled &&
      query.trim().length >= 2 &&
      Boolean(contactId || conversationId),
    staleTime: 1000 * 30,
    gcTime: 1000 * 60 * 5,
  });
}
