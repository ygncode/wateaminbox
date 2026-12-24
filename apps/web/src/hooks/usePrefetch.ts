import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { queryKeys } from "./query-keys";

/**
 * Returns a stable prefetch function for contact data
 * The prefetch is debounced to prevent excessive requests during fast scrolling
 *
 * @example
 * const prefetchContact = usePrefetchContact()
 * <div onMouseEnter={() => prefetchContact(contactId)}>...</div>
 */
export function usePrefetchContact() {
  const queryClient = useQueryClient();
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefetchedIdsRef = useRef<Set<string>>(new Set());

  return useCallback(
    (contactId: string) => {
      // Skip if already prefetched in this session
      if (prefetchedIdsRef.current.has(contactId)) {
        return;
      }

      // Clear any pending debounce timer
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }

      // Debounce the prefetch to avoid excessive requests during scroll
      debounceTimerRef.current = setTimeout(() => {
        // Mark as prefetched
        prefetchedIdsRef.current.add(contactId);

        // Prefetch contact details
        queryClient.prefetchQuery({
          queryKey: queryKeys.contacts.detail(contactId),
          staleTime: 30 * 1000, // Consider data fresh for 30 seconds
        });

        // Optionally prefetch messages for this contact
        queryClient.prefetchQuery({
          queryKey: queryKeys.conversations.detail(contactId),
          staleTime: 10 * 1000, // Messages are more volatile
        });
      }, 100); // 100ms debounce
    },
    [queryClient],
  );
}
