/**
 * Conversations API
 * Conversation related API functions
 */

import { fetchWithAuth } from "./client.js";

export async function markConversationAsRead(
  conversationId: string,
): Promise<void> {
  await fetchWithAuth(`/conversations/${conversationId}/read`, {
    method: "POST",
  });
}
