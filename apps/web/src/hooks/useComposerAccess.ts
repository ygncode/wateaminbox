import { useRef } from "react";
import { useAuth } from "@/contexts/auth-context";
import { useWorkspace } from "@/contexts/workspace-context";
import { useContact } from "@/hooks/contact";
import { useConversationState } from "@/hooks/useConversationLifecycle";
import {
  type ComposerAccessState,
  resolveComposerAccess,
} from "@/components/chat/composer-access";

/**
 * Combines conversation lifecycle status, contact assignment, and
 * can_send_messages/can_assign_contacts into one composer-gating decision
 * (see resolveComposerAccess for the priority rules, including why the
 * "loading" state must never be skipped). Server is authoritative on every
 * invariant here - this only decides what the composer LOOKS like; every
 * interactive send route independently re-enforces all of them (see
 * requireSendAccess on the API side).
 */
export function useComposerAccess(
  contactId: string | null,
  /**
   * The thread on screen. `contactId` can change under it (the thread's
   * customer resolves after the thread does, and again when its row is
   * refreshed), and each change starts the lookups over.
   */
  threadKey: string | null = contactId,
): {
  access: ComposerAccessState;
} {
  const { can } = useWorkspace();
  const { user } = useAuth();
  const { data: lifecycleState, isLoading: lifecycleLoading } =
    useConversationState(contactId);
  const { data: contact, isLoading: contactLoading } = useContact(contactId);

  const isLoading =
    !contactId || !user?.id || lifecycleLoading || contactLoading;

  const access = resolveComposerAccess({
    isLoading,
    lifecycleStatus: lifecycleState?.status ?? null,
    isBlocked: contact?.isBlocked ?? false,
    assignedTo: contact?.assignment?.assignedTo ?? null,
    assignedToName: contact?.assignment?.assignedToName ?? null,
    currentUserId: user?.id ?? "",
    canSendMessages: can("can_send_messages"),
    canAssignContacts: can("can_assign_contacts"),
  });

  // A decision already made for this thread stands while it is looked up
  // again. Falling back to "loading" there took the composer off the screen
  // for a moment, mid-sentence. The first decision for a thread still waits
  // for real data, and the server enforces every rule regardless.
  const settled = useRef<{
    threadKey: string | null;
    access: ComposerAccessState;
  } | null>(null);
  if (access.kind !== "loading") {
    settled.current = { threadKey, access };
  } else if (settled.current && settled.current.threadKey === threadKey) {
    return { access: settled.current.access };
  }

  return { access };
}
