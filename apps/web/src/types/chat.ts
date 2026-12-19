/**
 * Chat-related type definitions for the wateaminbox application
 *
 * This file provides frontend-specific view models and re-exports shared types.
 */

import type {
  Contact as SharedContact,
  GroupInfo as SharedGroupInfo,
  GroupParticipant as SharedGroupParticipant,
  MessageType as SharedMessageType,
} from "@wateaminbox/shared";

/**
 * Message status with frontend-specific "sending" state
 */
export type MessageStatus =
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "failed";

/**
 * Re-export Contact from shared (now includes about and isGroup fields)
 */
export type Contact = SharedContact;

/**
 * Re-export GroupInfo from shared
 */
export type GroupInfo = SharedGroupInfo;

/**
 * Re-export GroupParticipant from shared
 */
export type GroupParticipant = SharedGroupParticipant;

/**
 * Message type - extends shared type with "contact"
 */
export type MessageType = SharedMessageType | "contact";

export interface Message {
  id: string;
  chatId: string;
  senderId: string;
  content: string;
  type: MessageType;
  status: MessageStatus;
  timestamp: Date;
  isFromMe: boolean;
  sentByUserId?: string;
  sentByUserName?: string;
  /** Names needed to replace serialized numeric mentions in the inbox preview. */
  mentionParticipants?: {
    displayName: string;
    mentionIds: string[];
  }[];
  replyToId?: string;
  isForwarded?: boolean;
  isDeleted?: boolean;
  mediaUrl?: string;
  mediaCaption?: string;
  mediaMimeType?: string;
}

export type ConversationLifecycleStatus = "open" | "pending" | "resolved";

export interface Chat {
  id: string;
  contact: Contact;
  lastMessage?: Message;
  unreadCount: number;
  /**
   * Threads this customer is reachable on. Only a merged customer has more
   * than one; absent when the row came from a projection that does not carry
   * it, which the chat switcher treats as "ask the server".
   */
  chatCount?: number;
  /**
   * Every account this customer's threads run on. A merged customer belongs to
   * more than one, so an account filter keeps them if any thread matches.
   */
  accountIds?: string[];
  assignedTo?: string;
  isPinned: boolean;
  isMuted: boolean;
  isArchived: boolean;
  updatedAt: Date;
  conversationStatus: ConversationLifecycleStatus;
  activeCaseId: string | null;
}

export interface ChatListProps {
  selectedChatId?: string;
  onChatSelect: (chatId: string) => void;
  /** Open a conversation at one message (a message hit in the inbox search). */
  onMessageSelect?: (chatId: string, messageId: string) => void;
  className?: string;
}

export interface ChatListItemProps {
  chat: Chat;
  isSelected: boolean;
  onClick: () => void;
  /** Optional callback to prefetch chat data on hover */
  onPrefetch?: (chatId: string) => void;
  /** Show which account received the conversation (multi-account inboxes). */
  showAccount?: boolean;
}

export interface ChatListSearchProps {
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  /** Focus entered or left the box; the list gives it the whole row meanwhile. */
  onFocusChange?: (focused: boolean) => void;
  placeholder?: string;
}
