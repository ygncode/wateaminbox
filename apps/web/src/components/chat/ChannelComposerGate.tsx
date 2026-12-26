import type { ResolvedCapabilities } from "@wateaminbox/shared";
import { Clock, Lock } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ComposerFeaturesContext,
  resolveComposerFeatures,
} from "./composer-capabilities";

interface ChannelComposerGateProps {
  capabilities: ResolvedCapabilities | null | undefined;
  isLoading?: boolean;
  /** The channel's name, for the notice shown when its reply window closed. */
  channelName?: string;
  /**
   * What the operator can still do while the reply window is closed, when
   * the channel offers anything (WhatsApp Business: send a template).
   */
  closedWindowAction?: ReactNode;
  children: ReactNode;
}

/**
 * Fail-closed boundary for a channel-neutral composer. Existing WhatsApp UI is
 * intentionally untouched until it is supplied an authoritative account
 * capability response.
 */
export function ChannelComposerGate({
  capabilities,
  isLoading = false,
  channelName,
  closedWindowAction,
  children,
}: ChannelComposerGateProps) {
  const { t } = useTranslation();
  if (isLoading) {
    return (
      <div
        className="h-12 animate-pulse border-t border-line bg-muted"
        role="status"
        aria-label={t("chat.channelCapabilitiesLoading")}
      />
    );
  }

  const features = capabilities ? resolveComposerFeatures(capabilities) : null;
  // A channel with a reply window (the Meta channels) reports it here. A
  // closed window is not "messaging unavailable": it is a rule with a way
  // out, so it gets its own explanation instead of a bare lock.
  if (
    !features?.canComposeText &&
    capabilities?.constraints?.messagingWindowOpen === false
  ) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line bg-subtle px-4 py-3 text-sm text-fg-muted">
        <Clock className="size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 leading-5">
          {t(
            closedWindowAction
              ? "chat.messagingWindowClosedTemplate"
              : "chat.messagingWindowClosed",
            { channel: channelName ?? t("chat.messagingWindowChannel") },
          )}
        </span>
        {closedWindowAction}
      </div>
    );
  }
  if (!features?.canComposeText) {
    return (
      <div className="flex items-center gap-2 border-t border-line bg-subtle px-4 py-3 text-sm text-fg-muted">
        <Lock className="size-4 shrink-0" aria-hidden="true" />
        <span>{t("chat.channelMessagingUnavailable")}</span>
      </div>
    );
  }

  // Every control inside the composer reads the same resolved descriptor, so a
  // capability the adapter does not report can never be offered.
  return (
    <ComposerFeaturesContext.Provider value={features}>
      {children}
    </ComposerFeaturesContext.Provider>
  );
}
