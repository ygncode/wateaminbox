/**
 * realtime cache update utilities
 *
 * Provides reusable functions for updating TanStack Query cache
 * in response to realtime events. Extracted from event-handlers.ts
 * to reduce code duplication and improve maintainability.
 */

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { Message, PaginatedMessages } from "@wateaminbox/shared";
import { customerTimelineKeys } from "../../hooks/chat/useCustomerTimeline";
import { isOptimisticTwin } from "../../hooks/messages/optimistic-message";
import { queryKeys } from "../../hooks/query-keys";
import { chatKeys } from "../../hooks/useChats";
import {
  type InboxPage,
  type InboxPageParam,
  inboxKeys,
} from "../../hooks/useInbox";
import { infiniteMessageKeys } from "../../hooks/useInfiniteMessages";
import type { Chat } from "../../types/chat";
import { scheduleInboxRefresh } from "./inbox-refresh";

/** Typed infinite query data structure */
export type InfiniteMessageData = {
  pages: PaginatedMessages[];
  pageParams: (string | undefined)[];
};

/**
 * Update a specific message in the infinite messages cache.
 * Applies the updater function to the matching message across all pages.
 *
 * @param queryClient - TanStack Query client
 * @param conversationId - The conversation containing the message
 * @param messageId - The message ID to update
 * @param updater - Function that receives the message and returns the updated message
 * @returns true if the message was found and updated, false otherwise
 */
export function updateMessageInCache(
  queryClient: QueryClient,
  conversationId: string,
  messageId: string,
  updater: (message: Message) => Message,
): boolean {
  const queryKey = infiniteMessageKeys.list(conversationId);
  let messageFound = false;

  queryClient.setQueryData(
    queryKey,
    (oldData: InfiniteMessageData | undefined) => {
      if (!oldData) return oldData;

      const newPages = oldData.pages.map((page) => ({
        ...page,
        messages: page.messages.map((msg) => {
          if (msg.id === messageId) {
            messageFound = true;
            return updater(msg);
          }
          return msg;
        }),
      }));

      return {
        ...oldData,
        pages: newPages,
      };
    },
  );

  return messageFound;
}

/**
 * Add a new message to the infinite messages cache.
 * The message is added to the first page (most recent).
 * Includes duplicate checking by default.
 *
 * @param queryClient - TanStack Query client
 * @param conversationId - The conversation to add the message to
 * @param message - The message to add
 * @param options - Additional options
 * @returns Object with { added: boolean, isDuplicate: boolean }
 */
export function addMessageToCache(
  queryClient: QueryClient,
  conversationId: string,
  message: Message,
  options: { skipDuplicateCheck?: boolean } = {},
): { added: boolean; isDuplicate: boolean } {
  const queryKey = infiniteMessageKeys.list(conversationId);
  let isDuplicate = false;
  let added = false;

  queryClient.setQueryData(
    queryKey,
    (oldData: InfiniteMessageData | undefined) => {
      if (!oldData) return oldData;

      // Check for duplicates unless explicitly skipped
      if (!options.skipDuplicateCheck) {
        const messageExists = oldData.pages.some((page) =>
          page.messages.some((msg) => msg.id === message.id),
        );
        if (messageExists) {
          isDuplicate = true;
          return oldData;
        }

        // Reconcile the optimistic placeholder in place when the realtime
        // `message:new` echo of the user's own send arrives before POST
        // `onSuccess`. The optimistic id (`optimistic-<ms>`) never equals the
        // server uuid, so the id-only dedup above would otherwise treat the
        // echo as a new message and prepend it beside the placeholder, so the
        // flat selector renders the same send as two bubbles until a refetch
        // or POST `onSuccess` closes the gap. Replacing the placeholder in
        // place collapses the two ids into one rendered row at echo time.
        for (let pi = 0; pi < oldData.pages.length; pi++) {
          const page = oldData.pages[pi];
          for (let mi = 0; mi < page.messages.length; mi++) {
            if (isOptimisticTwin(page.messages[mi], message)) {
              const newPages = [...oldData.pages];
              const newMessages = [...page.messages];
              newMessages[mi] = message;
              newPages[pi] = { ...page, messages: newMessages };
              added = true;
              return { ...oldData, pages: newPages };
            }
          }
        }
      }

      // Add the new message to the first page (most recent)
      const newPages = [...oldData.pages];
      if (newPages.length > 0) {
        newPages[0] = {
          ...newPages[0],
          messages: [message, ...newPages[0].messages],
        };
        added = true;
      }

      return {
        ...oldData,
        pages: newPages,
      };
    },
  );

  return { added, isDuplicate };
}

/**
 * Update a contact in the chat list cache.
 * Applies the updater function to the contact matching the given JID.
 *
 * @param queryClient - TanStack Query client
 * @param jid - The contact's JID to update
 * @param updater - Function that receives the contact and returns the updated contact
 */
export function updateContactInChatList(
  queryClient: QueryClient,
  jid: string,
  updater: (contact: Record<string, unknown>) => Record<string, unknown>,
): void {
  queryClient.setQueriesData(
    { queryKey: chatKeys.lists() },
    (oldData: unknown) => {
      if (!oldData || !Array.isArray(oldData)) return oldData;
      return oldData.map((chat: Record<string, unknown>) => {
        const contact = chat.contact as Record<string, unknown> | undefined;
        if (contact?.jid === jid) {
          return {
            ...chat,
            contact: updater(contact),
          };
        }
        return chat;
      });
    },
  );
  const patchChats = <T extends { chats: Chat[] }>(page: T): T => ({
    ...page,
    chats: page.chats.map((chat) =>
      chat.contact.jid === jid
        ? {
            ...chat,
            contact: { ...chat.contact, ...updater({ ...chat.contact }) },
          }
        : chat,
    ),
  });
  // The unified inbox (every channel, cursor-paged).
  queryClient.setQueriesData<InfiniteData<InboxPage, InboxPageParam>>(
    { queryKey: inboxKeys.all() },
    (oldData) =>
      oldData ? { ...oldData, pages: oldData.pages.map(patchChats) } : oldData,
  );
}

/**
 * Update contact detail caches matching a JID. The conversation header reads
 * from this cache rather than the chat-list cache.
 */
export function updateContactDetailsByJid(
  queryClient: QueryClient,
  jid: string,
  updater: (contact: Record<string, unknown>) => Record<string, unknown>,
): void {
  queryClient.setQueriesData(
    { queryKey: queryKeys.contacts.details() },
    (oldData: unknown) => {
      if (!oldData || typeof oldData !== "object") return oldData;
      const contact = oldData as Record<string, unknown>;
      return contact.jid === jid ? updater(contact) : oldData;
    },
  );
}

/**
 * Invalidate chat list queries to trigger a refetch.
 * Use this after operations that change unread counts or message previews.
 *
 * @param queryClient - TanStack Query client
 */
/**
 * Refresh any open merged-customer history.
 *
 * A merged customer's view is keyed by the chat the reader opened, not by the
 * conversation a message arrived on, so the per-conversation cache write that
 * serves an ordinary thread silently no-ops against it. Invalidating is enough
 * and is deliberately not a cache insert: placing a row into an interleaved
 * history by hand risks putting it in the wrong place, which is
 * indistinguishable from a pagination bug.
 */
export function invalidateCustomerTimelines(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: customerTimelineKeys.all });
}

/** The ids a channel-spine thread can be addressed by. */
export interface ChannelThreadRef {
  conversationId: string;
  /** Present when the thread is bridged to a contact row in the inbox. */
  legacyContactId?: string | null;
}

/**
 * Every id the screen may have opened a channel thread under.
 *
 * A bridged thread has two names. The inbox lists it as its contact row, so
 * selecting it there opens - and caches - the thread under the legacy contact
 * id, while a deep link or the `?thread=` parameter opens the same thread
 * under its conversation id. The server accepts either and always reports the
 * conversation id, so a refresh addressed to one name alone can miss the
 * thread that is actually on screen.
 */
function channelThreadIds(thread: ChannelThreadRef): string[] {
  const { conversationId, legacyContactId } = thread;
  return legacyContactId && legacyContactId !== conversationId
    ? [conversationId, legacyContactId]
    : [conversationId];
}

/**
 * Mark a channel thread stale under every key it can be read by.
 *
 * Invalidating only the conversation id leaves a thread opened from its inbox
 * row untouched: the message is stored, the event arrives, and the open
 * thread still shows pre-message data until a reload. See `channelThreadIds`.
 */
export function invalidateChannelThread(
  queryClient: QueryClient,
  thread: ChannelThreadRef,
): void {
  for (const id of channelThreadIds(thread)) {
    queryClient.invalidateQueries({ queryKey: infiniteMessageKeys.list(id) });
    queryClient.invalidateQueries({
      queryKey: queryKeys.channelConversations.detail(id),
    });
  }
  invalidateCustomerTimelines(queryClient);
}

export function invalidateChatList(queryClient: QueryClient): void {
  // Every inbox projection becomes stale immediately; only active queries fetch.
  // Infinite lists retain a bounded window, and bursts share one refresh.
  scheduleInboxRefresh(queryClient, [
    chatKeys.lists(),
    queryKeys.channelConversations.lists(),
    queryKeys.groups.lists(),
  ]);
}

/**
 * Force refetch active message queries for a conversation.
 * Use this to ensure UI updates immediately after cache mutations.
 *
 * @param queryClient - TanStack Query client
 * @param conversationId - The conversation to refetch
 */
export function refetchConversationMessages(
  queryClient: QueryClient,
  conversationId: string,
): void {
  queryClient.refetchQueries({
    queryKey: infiniteMessageKeys.list(conversationId),
    type: "active",
  });
}
