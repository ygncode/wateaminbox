import { queryKeys } from "./query-keys";

/**
 * Assignment filter type
 */
export type AssignmentFilter = "all" | "assignedToMe" | "unassigned" | "unread";

/**
 * Conversation lifecycle filter. Defaults to "open" - the common inbox
 * default, with Pending/Resolved/All one tap away (see ChatSidebar).
 */
export type ConversationStatusFilter = "open" | "pending" | "resolved" | "all";

/**
 * Chat list filters for query keys
 */
interface ChatListFilters {
  search?: string;
  includeGroups?: boolean;
  assignmentFilter?: AssignmentFilter;
  connectionId?: string;
  channelAccountId?: string;
  conversationStatus?: ConversationStatusFilter;
  tagIds?: readonly string[];
  headOnly?: boolean;
}

/**
 * Extended query keys for chats with custom patterns
 * Uses the base queryKeys.chats and extends with chat-specific keys
 */
export const chatKeys = {
  get all() {
    return queryKeys.chats.all;
  },
  lists: queryKeys.chats.lists,
  details: queryKeys.chats.details,
  detail: queryKeys.chats.detail,
  list: (filters: ChatListFilters) =>
    [...queryKeys.chats.lists(), filters] as const,
  infiniteList: (filters: ChatListFilters) =>
    [...queryKeys.chats.lists(), "infinite", filters] as const,
};
