/**
 * Message hooks - re-exported from messages/ directory for backwards compatibility
 *
 * @module useMessages
 */

// Re-export all hooks from the new location
export {
  // Mutation hooks
  useSendMessage,
  useDeleteMessage,
  useStarMessage,
  useRetryMessage,
  useReactMessage,
  useRequestMediaDownload,
  useForwardMessage,
} from "./messages";
