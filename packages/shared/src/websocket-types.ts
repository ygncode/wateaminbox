/**
 * Shared WebSocket types for real-time communication
 *
 * This module provides type definitions shared between the backend (Hono API)
 * and frontend (React client) for WebSocket communication.
 */

import type { BulkJobStatus } from "./types/bulk-job";
import type {
  Message,
  MessageStatus,
  RemoteHistoryStatus,
  ScheduledMessageStatus,
} from "./types/message";

// ============================================================================
// Server-to-Client Event Types
// ============================================================================

/**
 * All possible WebSocket event types sent from server to client
 */
export type ServerToClientEventType =
  // Authentication events
  | "auth_success"
  | "auth_error"
  // WhatsApp connection events
  | "qr"
  | "connected"
  | "disconnected"
  | "connection:status"
  // Message events
  | "message"
  | "message:new"
  | "channel_message:new"
  | "message:status"
  | "message:deleted"
  | "message:reaction"
  | "message:failed"
  | "scheduled_message:updated"
  | "bulk_job:updated"
  // Conversation events
  | "conversation:updated"
  | "conversation:read"
  // Contact events
  | "contact"
  | "contact:updated"
  | "contact:profile_picture"
  | "labels:updated"
  | "catalogs:updated"
  | "command:failed"
  // Presence events
  | "presence:online"
  | "presence:offline"
  // Typing events
  | "typing:start"
  | "typing:stop"
  // Media events
  | "media:downloaded"
  | "media:download_failed"
  // Sync events
  | "sync:start"
  | "sync:progress"
  | "sync:complete"
  | "sync:interrupted"
  | "history:loaded"
  // Notification events
  | "notification:new"
  | "notification:toast"
  // System events
  | "error"
  | "pong"
  | "send_ack"
  | "receipt"
  | "status"
  | "assignment";

/**
 * Alias for frontend compatibility
 */
export type WebSocketEventType = ServerToClientEventType;

// ============================================================================
// Client-to-Server Message Types
// ============================================================================

/**
 * All possible message types sent from client to server
 */
export type ClientToServerMessageType =
  | "auth"
  | "ping"
  | "send_message"
  | "typing:start"
  | "typing:stop";

/**
 * Client message structure
 */
export interface ClientMessage {
  type: ClientToServerMessageType;
  payload?: unknown;
}

/**
 * Authentication payload sent by client
 */
export interface AuthPayload {
  token: string;
  companyId: string;
}

/**
 * Send message payload sent by client
 */
export interface SendMessagePayload {
  jid: string;
  content: string;
  messageType: "text" | "image" | "video" | "audio" | "document" | "sticker";
  mediaUrl?: string;
}

// ============================================================================
// Server Message Structure
// ============================================================================

/**
 * Generic server message structure
 */
export interface ServerMessage<T = unknown> {
  type: ServerToClientEventType;
  payload?: T;
  timestamp: string;
  connectionId?: string;
}

/**
 * Frontend-compatible WebSocket message (uses number timestamp)
 */
export interface WebSocketMessage<T = unknown> {
  type: WebSocketEventType;
  payload: T;
  timestamp: number;
  connectionId?: string;
}

// ============================================================================
// Event Payload Interfaces
// ============================================================================

// --- Authentication Payloads ---

export interface AuthSuccessPayload {
  userId: string;
  companyId: string;
  message: string;
}

export interface AuthErrorPayload {
  message: string;
}

// --- WhatsApp Connection Payloads ---

export interface QRCodePayload {
  qrCode: string;
  expiresAt: string;
  connectionId?: string;
}

export interface WhatsAppConnectedPayload {
  phoneNumber: string;
  jid: string;
  connectionId?: string;
}

export interface WhatsAppDisconnectedPayload {
  reason?: string;
  code?: string;
  connectionId?: string;
}

export interface WorkerConnectionStatusPayload {
  status: "error" | "failed" | "connecting" | "connected";
  reason: string;
  connectionId?: string;
}

// --- Message Payloads ---

export interface NewMessagePayload {
  message: Message;
  conversationId: string;
  /**
   * WhatsApp JID of the chat itself (the group, or the direct counterpart).
   * Mutes are stored against it, so clients need it to silence a muted group.
   */
  contactJid?: string | null;
}

/**
 * `channel_message:new` - a message on a channel-spine conversation (Telegram
 * today). Delivered on each authorized viewer's user channel. Carries only a
 * preview: clients refetch the thread for the full message.
 */
export interface ChannelMessageNewPayload {
  message: {
    id: string;
    conversationId: string;
    channelAccountId: string;
    externalMessageId?: string | null;
    direction: "inbound" | "outbound" | "system";
    messageType?: string | null;
    textContent?: string | null;
    status?: string | null;
    senderName?: string | null;
    createdAt?: string;
    /**
     * Imported history: the message predates the account being connected.
     * Clients show it but must not alert for it.
     */
    historySync?: boolean;
  };
  conversation: {
    id: string;
    legacyContactId?: string | null;
    subject?: string | null;
    channel?: string;
    provider?: string;
    accountName?: string | null;
  };
}

export interface MessageStatusPayload {
  metadata?: { error?: string; errorMessage?: string };
  messageId: string;
  conversationId: string;
  status: MessageStatus;
}

export interface MessageDeletedPayload {
  messageId: string;
  conversationId: string;
}

export interface MessageReactionPayload {
  messageId: string;
  contactId: string;
  from: string;
  emoji: string;
  reactorPhoneNumber?: string | null;
  reactorName?: string | null;
  reactorAvatarUrl?: string | null;
  isOwn?: boolean;
  timestamp: string;
}

export interface MessageFailedPayload {
  messageId: string;
  conversationId: string;
  reason: string;
  connectionId?: string;
}

export interface ScheduledMessageUpdatedPayload {
  scheduledMessageId: string;
  conversationId: string;
  status: ScheduledMessageStatus;
}

export interface BulkJobUpdatedPayload {
  bulkJobId: string;
  status: BulkJobStatus;
}

// --- Conversation Payloads ---

export interface ConversationUpdatedPayload {
  conversationId: string;
  lastMessage?: Message;
  unreadCount?: number;
}

export interface ConversationReadPayload {
  contactId: string;
  unreadCount: number;
  readBy: string;
}

// --- Contact Payloads ---

export interface ProfilePicturePayload {
  jid: string;
  mediaAvailable: boolean;
}

// --- Presence Payloads ---

export interface PresencePayload {
  jid: string;
  isOnline: boolean;
  lastSeen?: string;
}

// --- Typing Payloads ---

export interface TypingPayload {
  conversationId: string;
  userId: string;
  userName: string;
}

// --- Media Payloads ---

export interface MediaDownloadedPayload {
  messageId: string;
  conversationId: string;
  mediaAvailable: true;
  mediaSize?: number;
}

export interface MediaDownloadFailedPayload {
  messageId: string;
  conversationId: string;
  error?: string;
}

// --- Sync Payloads ---

export interface SyncStatusPayload {
  messageCount: number;
  conversations: number;
  connectionId?: string;
}

export interface HistoryLoadedPayload {
  conversationId: string;
  messageCount: number;
  status: RemoteHistoryStatus;
  error?: string;
  connectionId?: string;
}

// --- Notification Payloads ---

export interface NotificationPayload {
  notificationId: string;
  userId: string;
  type: "message" | "mention" | "assignment" | "team" | "system";
}

export interface ToastNotificationPayload {
  /** App-relative destination for a user-initiated action. */
  actionUrl?: string;
  actionLabel?: string;
  type: "success" | "error" | "warning" | "info";
  title: string;
  message: string;
  connectionId?: string;
}

// --- Error Payloads ---

export interface ErrorPayload {
  code?: string;
  message: string;
}

// --- Send Acknowledgment Payload ---

export interface SendAckPayload {
  jid: string;
  connectionId: string;
  status: "queued" | "sent" | "failed";
}

// ============================================================================
// Connection Types
// ============================================================================

/**
 * WebSocket connection status
 */
export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

/**
 * Event handler type
 */
export type EventHandler<T = unknown> = (payload: T) => void;

// ============================================================================
// Client Configuration Types
// ============================================================================

/**
 * WebSocket client configuration options
 */
export interface WebSocketClientConfig {
  url: string;
  token?: string;
  reconnectAttempts?: number;
  reconnectBaseDelay?: number;
  reconnectMaxDelay?: number;
  heartbeatInterval?: number;
  pongTimeout?: number;
  connectionTimeout?: number;
  onStatusChange?: (status: ConnectionStatus) => void;
  onError?: (error: Error) => void;
}

// ============================================================================
// Type Guards
// ============================================================================

/**
 * Check if a value is a valid server-to-client event type
 */
export function isServerToClientEventType(
  type: string,
): type is ServerToClientEventType {
  const validTypes: ServerToClientEventType[] = [
    "auth_success",
    "auth_error",
    "qr",
    "connected",
    "disconnected",
    "connection:status",
    "message",
    "message:new",
    "channel_message:new",
    "message:status",
    "message:deleted",
    "message:reaction",
    "message:failed",
    "scheduled_message:updated",
    "bulk_job:updated",
    "conversation:updated",
    "conversation:read",
    "contact",
    "contact:updated",
    "contact:profile_picture",
    "labels:updated",
    "catalogs:updated",
    "command:failed",
    "presence:online",
    "presence:offline",
    "typing:start",
    "typing:stop",
    "media:downloaded",
    "media:download_failed",
    "sync:start",
    "sync:progress",
    "sync:complete",
    "sync:interrupted",
    "notification:new",
    "notification:toast",
    "error",
    "pong",
    "send_ack",
    "receipt",
    "status",
    "assignment",
  ];
  return validTypes.includes(type as ServerToClientEventType);
}

/**
 * Check if a value is a valid client-to-server message type
 */
export function isClientToServerMessageType(
  type: string,
): type is ClientToServerMessageType {
  return (
    type === "auth" ||
    type === "ping" ||
    type === "send_message" ||
    type === "typing:start" ||
    type === "typing:stop"
  );
}

/**
 * Type guard for NewMessagePayload
 */
export function isNewMessagePayload(
  payload: unknown,
): payload is NewMessagePayload {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "message" in payload &&
    "conversationId" in payload
  );
}

/**
 * Type guard for MessageStatusPayload
 */
export function isMessageStatusPayload(
  payload: unknown,
): payload is MessageStatusPayload {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "messageId" in payload &&
    "conversationId" in payload &&
    "status" in payload
  );
}

/**
 * Type guard for AuthPayload
 */
export function isAuthPayload(payload: unknown): payload is AuthPayload {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "token" in payload &&
    "companyId" in payload
  );
}

/**
 * Type guard for SendMessagePayload
 */
export function isSendMessagePayload(
  payload: unknown,
): payload is SendMessagePayload {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "jid" in payload &&
    "content" in payload
  );
}
