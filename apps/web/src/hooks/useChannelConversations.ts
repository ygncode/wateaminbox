import { useQuery } from "@tanstack/react-query";
import {
  getChannelConversation,
  getChannelMessages,
} from "@/lib/api/channel-conversations";
import { ApiRequestError } from "@/lib/api/client";
import { queryKeys } from "./query-keys";

export function useChannelConversation(
  conversationId: string | null | undefined,
) {
  return useQuery({
    queryKey: queryKeys.channelConversations.detail(conversationId ?? ""),
    queryFn: async () => {
      try {
        return await getChannelConversation(conversationId!);
      } catch (error) {
        if (error instanceof ApiRequestError && error.statusCode === 404) {
          return null;
        }
        throw error;
      }
    },
    enabled: Boolean(conversationId),
    staleTime: 30_000,
    // Acceptance happens on the other person's phone, with no event that
    // reaches this screen, so a waiting conversation is checked again
    // periodically until it opens up.
    refetchInterval: (query) =>
      query.state.data?.awaitingAcceptance ? 15_000 : false,
  });
}

export function useChannelMessages(
  conversationId: string | null | undefined,
  options: { limit?: number; cursor?: string } = {},
) {
  const { limit = 50, cursor } = options;
  return useQuery({
    queryKey: queryKeys.channelMessages.list({
      conversationId: conversationId ?? "",
      limit,
      cursor,
    }),
    queryFn: () => getChannelMessages(conversationId!, { limit, cursor }),
    enabled: Boolean(conversationId),
    staleTime: 30_000,
  });
}
