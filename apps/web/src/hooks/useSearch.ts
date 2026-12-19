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

export interface ContactSearchResult {
  id: string;
  jid: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  username?: string | null;
  customName: string | null;
  displayName: string;
  isGroup: boolean;
  profilePictureUrl: string | null;
  notesShared: string | null;
}

export interface GlobalSearchResult {
  query: string;
  messages: MessageSearchResult[];
  contacts: ContactSearchResult[];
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
  global: (query: string) =>
    [...queryKeys.search.all, "global", query] as const,
  messages: (query: string, options?: MessageSearchOptions) =>
    [...queryKeys.search.all, "messages", query, options] as const,
  contacts: (query: string, includeGroups?: boolean) =>
    [...queryKeys.search.all, "contacts", query, includeGroups] as const,
};

/**
 * Hook for global search (messages + contacts)
 */
export function useGlobalSearch(query: string, enabled: boolean = true) {
  return useQuery<GlobalSearchResult, Error>({
    queryKey: searchKeys.global(query),
    queryFn: async () => {
      const queryString = buildQueryString({ q: query });
      return api.get<GlobalSearchResult>(`/search${queryString}`);
    },
    enabled: enabled && query.trim().length >= 2,
    staleTime: 1000 * 30, // 30 seconds
    gcTime: 1000 * 60 * 5, // 5 minutes
  });
}

/**
 * Hook for message search with pagination and filters
 */
export function useMessageSearch(
  query: string,
  options: MessageSearchOptions = {},
  enabled: boolean = true,
) {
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
    queryKey: searchKeys.messages(query, options),
    queryFn: async () => {
      const params: Record<string, unknown> = {
        q: query,
      };
      if (options.limit) params.limit = options.limit;
      if (options.offset) params.offset = options.offset;
      if (options.contactId) params.contactId = options.contactId;
      if (options.startDate) params.startDate = options.startDate;
      if (options.endDate) params.endDate = options.endDate;
      if (options.messageTypes?.length) {
        params.messageTypes = options.messageTypes.join(",");
      }

      const queryString = buildQueryString(params);
      return api.get(`/search/messages${queryString}`);
    },
    enabled: enabled && query.trim().length >= 2,
    staleTime: 1000 * 30,
    gcTime: 1000 * 60 * 5,
  });
}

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

/**
 * Hook for contact search
 */
export function useContactSearch(
  query: string,
  includeGroups: boolean = true,
  enabled: boolean = true,
) {
  return useQuery<
    {
      query: string;
      data: ContactSearchResult[];
      pagination: {
        total: number;
        limit: number;
        offset: number;
        hasMore: boolean;
      };
    },
    Error
  >({
    queryKey: searchKeys.contacts(query, includeGroups),
    queryFn: async () => {
      const queryString = buildQueryString({
        q: query,
        includeGroups: String(includeGroups),
      });
      return api.get(`/search/contacts${queryString}`);
    },
    enabled: enabled && query.trim().length >= 2,
    staleTime: 1000 * 30,
    gcTime: 1000 * 60 * 5,
  });
}
