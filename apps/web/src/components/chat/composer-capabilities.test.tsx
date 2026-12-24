import { describe, expect, test } from "bun:test";
import type { ResolvedCapabilities } from "@wateaminbox/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelComposerGate } from "./ChannelComposerGate";
import {
  LEGACY_COMPOSER_FEATURES,
  resolveComposerFeatures,
  useComposerFeatures,
} from "./composer-capabilities";

const CAPABILITIES: ResolvedCapabilities = {
  typing: true,
  readReceipts: false,
  reactions: true,
  messageEditing: false,
  messageDeletion: true,
  templates: false,
  groups: true,
  multipleRecipients: false,
  outboundInitiation: false,
  scheduledMessages: false,
  messageTypes: [
    { type: "text", enabled: true, maxTextLength: 4096 },
    {
      type: "image",
      enabled: true,
      attachment: { maxCount: 1 },
    },
    {
      type: "document",
      enabled: false,
      attachment: { maxCount: 1 },
    },
  ],
  actions: {
    reply: true,
    quote: true,
    forward: true,
    retry: true,
    starLocally: true,
    deleteLocally: true,
    deleteForEveryone: false,
    groupMentions: false,
    remoteHistory: false,
  },
  attachment: {
    enabled: true,
    acceptedContentTypes: ["image/jpeg", "image/png"],
  },
  blocking: {
    provider: false,
    providerStopsInbound: false,
    reportsRemoteBlock: false,
  },
  inboundVolumeClass: "chat",
  constraints: {},
  unavailableReasons: {},
  version: "test:v1",
};

describe("resolveComposerFeatures", () => {
  test("derives controls from enabled descriptors rather than the channel name", () => {
    expect(resolveComposerFeatures(CAPABILITIES)).toEqual({
      canComposeText: true,
      canAttach: true,
      canSchedule: false,
      canSendTyping: true,
      canMentionGroups: false,
      maxTextLength: 4096,
      attachmentTypes: ["image"],
      acceptedContentTypes: ["image/jpeg", "image/png"],
    });
  });

  test("fails attachment support closed when the account-level switch is off", () => {
    expect(
      resolveComposerFeatures({
        ...CAPABILITIES,
        attachment: { enabled: false },
      }).canAttach,
    ).toBe(false);
  });

  test("does not treat template-required text as free-form text", () => {
    expect(
      resolveComposerFeatures({
        ...CAPABILITIES,
        messageTypes: [{ type: "text", enabled: true, templateRequired: true }],
      }).canComposeText,
    ).toBe(false);
  });
});

describe("ChannelComposerGate", () => {
  test("renders children only when text composition is supported", () => {
    const html = renderToStaticMarkup(
      <ChannelComposerGate capabilities={CAPABILITIES}>
        <textarea aria-label="Composer" />
      </ChannelComposerGate>,
    );
    expect(html).toContain("Composer");
    expect(html).not.toContain("Messaging is not available");
  });

  test("fails closed while capabilities are absent", () => {
    const html = renderToStaticMarkup(
      <ChannelComposerGate capabilities={null}>
        <textarea aria-label="Composer" />
      </ChannelComposerGate>,
    );
    // Another suite may mock react-i18next to return keys, so accept either.
    expect(html).toMatch(
      /Messaging is not available|chat\.channelMessagingUnavailable/,
    );
    expect(html).not.toContain("textarea");
  });

  test("explains a closed reply window and offers the way out, never the composer", () => {
    const closed: ResolvedCapabilities = {
      ...CAPABILITIES,
      templates: true,
      messageTypes: [
        { type: "text", enabled: true, templateRequired: true },
        { type: "template", enabled: true },
      ],
      constraints: { messagingWindowOpen: false },
    };
    const withAction = renderToStaticMarkup(
      <ChannelComposerGate
        capabilities={closed}
        channelName="WhatsApp"
        closedWindowAction={<button type="button">Template action</button>}
      >
        <textarea aria-label="Composer" />
      </ChannelComposerGate>,
    );
    expect(withAction).not.toContain("textarea");
    expect(withAction).toContain("Template action");
    expect(withAction).toMatch(
      /only accepts an approved template|chat\.messagingWindowClosedTemplate/,
    );
    expect(withAction).not.toMatch(
      /Messaging is not available|chat\.channelMessagingUnavailable/,
    );
    // A channel with a window but no templates gets the plain explanation.
    const withoutAction = renderToStaticMarkup(
      <ChannelComposerGate capabilities={closed} channelName="Messenger">
        <textarea aria-label="Composer" />
      </ChannelComposerGate>,
    );
    expect(withoutAction).not.toContain("textarea");
    expect(withoutAction).toMatch(
      /reply window for this conversation has closed|chat\.messagingWindowClosed/,
    );
  });

  test("an open reply window is an ordinary composer", () => {
    const html = renderToStaticMarkup(
      <ChannelComposerGate
        capabilities={{
          ...CAPABILITIES,
          constraints: { messagingWindowOpen: true },
        }}
        closedWindowAction={<button type="button">Template action</button>}
      >
        <textarea aria-label="Composer" />
      </ChannelComposerGate>,
    );
    expect(html).toContain("textarea");
    expect(html).not.toContain("Template action");
  });
});

function FeatureProbe() {
  const features = useComposerFeatures();
  return <pre>{JSON.stringify(features)}</pre>;
}

/** `renderToStaticMarkup` escapes the JSON quotes; undo that before parsing. */
function readProbe(html: string): unknown {
  return JSON.parse(html.replace(/<\/?pre>/g, "").replace(/&quot;/g, '"'));
}

describe("ComposerFeaturesContext", () => {
  test("hands the resolved descriptor to every control inside the gate", () => {
    const html = renderToStaticMarkup(
      <ChannelComposerGate capabilities={CAPABILITIES}>
        <FeatureProbe />
      </ChannelComposerGate>,
    );
    expect(readProbe(html)).toEqual(resolveComposerFeatures(CAPABILITIES));
  });

  test("leaves the legacy linked-device composer unrestricted outside the gate", () => {
    const html = renderToStaticMarkup(<FeatureProbe />);
    expect(readProbe(html)).toEqual(LEGACY_COMPOSER_FEATURES);
  });
});
