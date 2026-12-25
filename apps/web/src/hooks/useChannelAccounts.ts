import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  connectMetaAccount,
  connectTelegramBot,
  disconnectChannelAccount,
  purgeChannelAccount,
  getChannelAccountCapabilities,
  getChannelAccounts,
  getChannelAccountTemplates,
  getChannelProviderAvailability,
  getMetaChannelSetup,
  pauseChannelAccount,
  renameChannelAccount,
  resumeChannelAccount,
} from "@/lib/api/channel-accounts";
import { queryKeys } from "./query-keys";

/** The provider status an account carries while its history is imported. */
const IMPORTING_HISTORY = "history_sync";

/** True while a connected account is still bringing in earlier messages. */
export function isImportingHistory(account: {
  status: string;
  providerStatus: string | null;
  archivedAt?: string | null;
}): boolean {
  return (
    account.status === "connected" &&
    !account.archivedAt &&
    account.providerStatus === IMPORTING_HISTORY
  );
}

export function useChannelAccounts() {
  return useQuery({
    queryKey: queryKeys.channelAccounts.lists(),
    queryFn: async () => {
      try {
        return await getChannelAccounts();
      } catch (error) {
        // The route 404s for a workspace that has not enabled neutral reads.
        // That is "no channel accounts yet", not a page-level failure: the
        // Connections page must still render its WhatsApp connections.
        if (isNotFound(error)) return [];
        throw error;
      }
    },
    staleTime: 30_000,
    // An import ends on the channel's side, with no event that reaches this
    // screen, so an importing account is checked again until it is done.
    refetchInterval: (query) =>
      (query.state.data ?? []).some(isImportingHistory) ? 3_000 : false,
  });
}

/**
 * Which providers this workspace may connect. Failing closed on an error
 * keeps the picker from offering a provider whose connect call would be
 * rejected anyway.
 */
export function useChannelProviderAvailability() {
  return useQuery({
    queryKey: queryKeys.channelAccounts.list({ view: "providers" }),
    queryFn: getChannelProviderAvailability,
    staleTime: 30_000,
  });
}

export function useConnectTelegramBot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: connectTelegramBot,
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
    },
  });
}

export function useConnectMetaAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: connectMetaAccount,
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
    },
  });
}

/** The server's side of the Meta setup: callback URL and app ID. */
export function useMetaChannelSetup(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.channelAccounts.list({ view: "meta-setup" }),
    queryFn: getMetaChannelSetup,
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export function useRenameChannelAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      channelAccountId,
      displayName,
    }: {
      channelAccountId: string;
      displayName: string;
    }) => renameChannelAccount(channelAccountId, displayName),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
    },
    onError: (error: unknown) => {
      toast.error(mutationErrorMessage(error, "Could not rename this account"));
    },
  });
}

export function usePauseChannelAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: pauseChannelAccount,
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
    },
    onError: (error: unknown) => {
      toast.error(
        mutationErrorMessage(error, "Could not disconnect this account"),
      );
    },
  });
}

export function useResumeChannelAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resumeChannelAccount,
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
    },
    onError: (error: unknown) => {
      toast.error(mutationErrorMessage(error, "Could not resume this account"));
    },
  });
}

export function useDisconnectChannelAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: disconnectChannelAccount,
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
    },
    /**
     * Unlinking fails for reasons only the server can see - a webhook the
     * provider refused to drop, a credential this process cannot decrypt -
     * and every one of them used to land as silence: the row stayed put and
     * the click looked ignored. Say what happened instead, and keep the
     * server's own wording when it sent one.
     */
    onError: (error: unknown) => {
      toast.error(mutationErrorMessage(error, "Could not unlink this account"));
    },
  });
}

/**
 * Erase a disconnected account and the history it brought in.
 *
 * Separate from disconnecting: that stops the account and keeps its threads,
 * which is why a disconnected Telegram bot leaves conversations in the inbox.
 * This is the only way to clear them, and the customers it created go too.
 */
export function usePurgeChannelAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: purgeChannelAccount,
    onSuccess: (result) => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelAccounts.all,
      });
      // The threads and customers it owned are gone, so every list that drew
      // them is stale.
      void queryClient.invalidateQueries({ queryKey: queryKeys.contacts.all });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channelConversations.lists(),
      });
      toast.success(
        result.contactIds.length > 0
          ? `Deleted the account and ${result.contactIds.length} customer(s) it created`
          : "Deleted the account",
      );
    },
    onError: (error: unknown) => {
      toast.error(mutationErrorMessage(error, "Could not delete this account"));
    },
  });
}

/**
 * Keep the server's own wording when it sent one.
 *
 * These mutations fail for reasons only the server can see - a webhook the
 * provider refused to drop, a credential this process cannot decrypt - and
 * every one of them used to land as silence: the row stayed put and the click
 * looked ignored.
 */
function mutationErrorMessage(error: unknown, fallback: string): string {
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : "";
  return message.trim()
    ? `${fallback}: ${message}`
    : `${fallback}. Please try again.`;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: number }).status === 404
  );
}

export function useChannelAccountCapabilities(
  channelAccountId: string | null | undefined,
  /**
   * Set to ask what can be sent in one conversation right now, for channels
   * whose answer depends on when the customer last wrote.
   */
  conversationId?: string | null,
) {
  return useQuery({
    queryKey: conversationId
      ? queryKeys.channelAccountCapabilities.detail(
          `${channelAccountId ?? ""}:${conversationId}`,
        )
      : queryKeys.channelAccountCapabilities.detail(channelAccountId ?? ""),
    queryFn: () =>
      getChannelAccountCapabilities(
        channelAccountId!,
        conversationId ?? undefined,
      ),
    enabled: Boolean(channelAccountId),
    staleTime: 30_000,
    // A reply window closes with the clock, not with an event, so an answer
    // about one conversation is checked again while its thread stays open.
    refetchInterval: conversationId ? 60_000 : false,
  });
}

/** The approved message templates of an account, fetched when asked for. */
export function useChannelAccountTemplates(
  channelAccountId: string | null | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.channelAccounts.list({
      view: "templates",
      channelAccountId: channelAccountId ?? "",
    }),
    queryFn: () => getChannelAccountTemplates(channelAccountId!),
    enabled: enabled && Boolean(channelAccountId),
    staleTime: 60_000,
    retry: false,
  });
}
