import { beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "../../hooks/query-keys";
import { chatKeys } from "../../hooks/useChats";
import { infiniteMessageKeys } from "../../hooks/useInfiniteMessages";
import { setCompanyId } from "../../lib/api/client";
import type {
  RealtimeEventData,
  RealtimeEventHandler,
} from "../../lib/realtime";

const handlers = new Map<string, RealtimeEventHandler>();
/** Which channel each event was bound to, so the split stays asserted here. */
const boundChannel = new Map<string, "company" | "user">();
const toastPayloads: unknown[] = [];

function record(channel: "company" | "user") {
  return (eventType: string, handler: RealtimeEventHandler) => {
    handlers.set(eventType, handler);
    boundChannel.set(eventType, channel);
    return () => handlers.delete(eventType);
  };
}

mock.module("../../lib/realtime", () => ({
  bindEvent: record("company"),
  bindUserEvent: record("user"),
}));

mock.module("../../lib/toast-notifications", () => ({
  showRealtimeToast: (payload: unknown) => {
    toastPayloads.push(payload);
    return true;
  },
}));

let registerRealtimeEventHandlers: typeof import("./event-handlers").registerRealtimeEventHandlers;

beforeAll(async () => {
  ({ registerRealtimeEventHandlers } = await import("./event-handlers"));
});

function register(
  queryClient: QueryClient,
  contactRefreshTiming?: { quietMs: number; maxWaitMs: number },
): () => void {
  handlers.clear();
  boundChannel.clear();
  toastPayloads.length = 0;
  const cleanups = registerRealtimeEventHandlers({
    queryClient,
    companyId: "company-a",
    setSyncingConnections: () => {},
    addTypingIndicator: () => {},
    removeTypingIndicator: () => {},
    setTypingTimeout: () => {},
    clearTypingTimeout: () => {},
    contactRefreshTiming,
  });
  return () => cleanups.forEach((cleanup) => cleanup());
}

function emit(eventType: string, payload: unknown): void {
  const handler = handlers.get(eventType);
  if (!handler)
    throw new Error(`No realtime handler registered for ${eventType}`);
  handler({
    payload,
    timestamp: new Date().toISOString(),
  } as RealtimeEventData);
}

describe("realtime event handlers", () => {
  test("auto_reopened invalidates list, analytics, and lifecycle state without a toast", () => {
    setCompanyId("company-a");
    const client = new QueryClient();
    const chatKey = chatKeys.list({});
    const groupKey = queryKeys.groups.list({});
    const analyticsKey = queryKeys.analytics.responseTimeStats("company-a");
    const lifecycleKey = queryKeys.conversations.detail("contact-1");
    client.setQueryData(chatKey, []);
    client.setQueryData(groupKey, { data: [] });
    client.setQueryData(analyticsKey, {});
    client.setQueryData(lifecycleKey, {});
    const cleanup = register(client);

    emit("conversation:updated", {
      event: "auto_reopened",
      contactId: "contact-1",
      caseId: "case-1",
    });

    expect(client.getQueryState(chatKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(groupKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(analyticsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(lifecycleKey)?.isInvalidated).toBe(true);
    expect(toastPayloads).toHaveLength(0);
    cleanup();
  });

  test("background-operation notification toasts remain enabled", () => {
    const cleanup = register(new QueryClient());

    emit("notification:toast", {
      type: "success",
      title: "Broadcast finished",
      message: '"August update" finished: 20 sent',
    });

    expect(toastPayloads).toHaveLength(1);
    expect(toastPayloads[0]).toMatchObject({
      type: "success",
      title: "Broadcast finished",
    });
    cleanup();
  });

  test("profile picture updates batch before invalidating an open contact detail", async () => {
    setCompanyId("company-a");
    const client = new QueryClient();
    const detailKey = queryKeys.contacts.detail("contact-1");
    client.setQueryData(detailKey, { profilePictureUrl: null });
    const cleanup = register(client, { quietMs: 5, maxWaitMs: 25 });

    emit("contact:profile_picture", {
      jid: "15551234567@s.whatsapp.net",
      mediaAvailable: true,
    });

    expect(client.getQueryState(detailKey)?.isInvalidated).toBe(false);
    await Bun.sleep(10);
    expect(client.getQueryState(detailKey)?.isInvalidated).toBe(true);
    cleanup();
  });

  test("a contact sync burst causes one list refresh and sync completion cancels its timer", async () => {
    setCompanyId("company-a");
    const client = new QueryClient();
    const invalidate = spyOn(client, "invalidateQueries");
    const cleanup = register(client, { quietMs: 10, maxWaitMs: 50 });
    const chatListPrefix = chatKeys.lists();
    const chatListInvalidations = () =>
      invalidate.mock.calls.filter(
        ([filters]) =>
          JSON.stringify(filters?.queryKey) === JSON.stringify(chatListPrefix),
      ).length;

    for (let index = 0; index < 500; index += 1) {
      emit("contact:updated", { jid: `${index}@s.whatsapp.net` });
      emit("contact:profile_picture", {
        jid: `${index}@s.whatsapp.net`,
        mediaAvailable: true,
      });
    }

    expect(chatListInvalidations()).toBe(0);
    await Bun.sleep(20);
    expect(chatListInvalidations()).toBe(1);

    for (let index = 0; index < 500; index += 1) {
      emit("contact:updated", { jid: `${index}@s.whatsapp.net` });
    }
    emit("sync:complete", { conversations: 500, messageCount: 0 });
    expect(chatListInvalidations()).toBe(2);
    await Bun.sleep(20);
    expect(chatListInvalidations()).toBe(2);

    cleanup();
  });

  test("message events invalidate the chat list without cancelling an in-flight refetch", () => {
    setCompanyId("company-a");
    const client = new QueryClient();
    const invalidate = spyOn(client, "invalidateQueries");
    const cleanup = register(client);
    const chatListPrefix = chatKeys.lists();

    emit("message:new", {
      conversationId: "conversation-1",
      message: {
        id: "message-1",
        conversationId: "conversation-1",
        status: "sent",
        senderType: "contact",
      },
    });

    // A burst of these aborting and restarting the /contacts request was the
    // original pile-up; cancelRefetch: false reuses the in-flight fetch. The
    // default (cancelRefetch: true) must never silently return here.
    const chatListCall = invalidate.mock.calls.find(
      ([filters]) =>
        JSON.stringify(filters?.queryKey) === JSON.stringify(chatListPrefix),
    );
    expect(chatListCall).toBeDefined();
    expect(chatListCall?.[0]?.refetchType).toBe("none");
    expect(chatListCall?.[1]?.cancelRefetch).toBe(false);
    cleanup();
  });
});

/**
 * The server only fans conversation events out to the users authorized to read
 * that conversation, and it addresses them to that user's own channel. A
 * handler bound to the shared company channel would simply never fire.
 */
describe("conversation events are bound to the user channel", () => {
  test("every conversation-scoped event listens on the user channel", () => {
    const cleanup = register(new QueryClient());
    try {
      for (const eventType of [
        "message:new",
        "channel_message:new",
        "message:status",
        "message:failed",
        "message:deleted",
        "message:reaction",
        "scheduled_message:updated",
        "typing:start",
        "typing:stop",
        "conversation:read",
        "conversation:updated",
        "contact:updated",
        "contact:profile_picture",
        "presence:online",
        "presence:offline",
        "media:downloaded",
        "media:download_failed",
      ]) {
        expect([eventType, boundChannel.get(eventType)]).toEqual([
          eventType,
          "user",
        ]);
      }
    } finally {
      cleanup();
    }
  });

  test("channel messages invalidate neutral conversation and matching message queries", () => {
    setCompanyId("company-a");
    const client = new QueryClient();
    const conversationKey = queryKeys.channelConversations.list({ limit: 50 });
    const matchingMessageKey = queryKeys.channelMessages.list({
      conversationId: "conversation-1",
      limit: 50,
    });
    const otherMessageKey = queryKeys.channelMessages.list({
      conversationId: "conversation-2",
      limit: 50,
    });
    client.setQueryData(conversationKey, []);
    client.setQueryData(matchingMessageKey, { messages: [] });
    client.setQueryData(otherMessageKey, { messages: [] });
    const cleanup = register(client);

    emit("channel_message:new", {
      message: {
        id: "message-1",
        conversationId: "conversation-1",
        channelAccountId: "account-1",
      },
      conversation: { id: "conversation-1" },
    });

    expect(client.getQueryState(conversationKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(matchingMessageKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(otherMessageKey)?.isInvalidated).toBe(false);
    cleanup();
  });

  test("a channel message refreshes the open thread and the chat list", () => {
    setCompanyId("company-a");
    const client = new QueryClient();
    // What the screen actually renders: the thread is an infinite query keyed
    // by conversation, and the sidebar is the chat list. Invalidating only the
    // channel-scoped keys left a sent or received message invisible until the
    // page was reloaded.
    const threadKey = infiniteMessageKeys.list("conversation-1");
    const chatListKey = chatKeys.lists();
    const otherThreadKey = infiniteMessageKeys.list("conversation-2");
    client.setQueryData(threadKey, { pages: [], pageParams: [] });
    client.setQueryData(chatListKey, []);
    client.setQueryData(otherThreadKey, { pages: [], pageParams: [] });
    const cleanup = register(client);

    emit("channel_message:new", {
      message: {
        id: "message-1",
        conversationId: "conversation-1",
        channelAccountId: "account-1",
        direction: "outbound",
      },
      conversation: { id: "conversation-1" },
    });

    expect(client.getQueryState(threadKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(chatListKey)?.isInvalidated).toBe(true);
    // An unrelated conversation's thread is left alone.
    expect(client.getQueryState(otherThreadKey)?.isInvalidated).toBe(false);
    cleanup();
  });

  test("a channel message refreshes a bridged thread opened from its inbox row", () => {
    setCompanyId("company-a");
    const client = new QueryClient();
    // A bridged thread is listed as its contact row, so selecting it in the
    // inbox reads and caches it under the legacy contact id. The event only
    // ever names the conversation id.
    const openedFromInboxRow = infiniteMessageKeys.list("contact-1");
    const openedByConversationId = infiniteMessageKeys.list("conversation-1");
    const detailFromInboxRow =
      queryKeys.channelConversations.detail("contact-1");
    const otherThread = infiniteMessageKeys.list("contact-2");
    for (const key of [openedFromInboxRow, openedByConversationId, otherThread])
      client.setQueryData(key, { pages: [], pageParams: [] });
    client.setQueryData(detailFromInboxRow, {});
    const cleanup = register(client);

    emit("channel_message:new", {
      message: {
        id: "message-1",
        conversationId: "conversation-1",
        channelAccountId: "account-1",
        direction: "outbound",
      },
      conversation: { id: "conversation-1", legacyContactId: "contact-1" },
    });

    expect(client.getQueryState(openedFromInboxRow)?.isInvalidated).toBe(true);
    expect(client.getQueryState(openedByConversationId)?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(detailFromInboxRow)?.isInvalidated).toBe(true);
    expect(client.getQueryState(otherThread)?.isInvalidated).toBe(false);
    cleanup();
  });

  test("workspace control events stay on the company channel", () => {
    const cleanup = register(new QueryClient());
    try {
      for (const eventType of ["notification:toast", "bulk_job:updated"]) {
        expect([eventType, boundChannel.get(eventType)]).toEqual([
          eventType,
          "company",
        ]);
      }
    } finally {
      cleanup();
    }
  });
});

test("unconfirmed status repairs a timeout without regressing a read message", () => {
  setCompanyId("company-a");
  const client = new QueryClient();
  const key = infiniteMessageKeys.list("contact-1");
  const cleanup = register(client);
  const get = () =>
    client.getQueryData<{
      pages: Array<{
        messages: Array<{ status: string; metadata?: { error?: string } }>;
      }>;
    }>(key)!.pages[0].messages[0];
  client.setQueryData(key, {
    pages: [
      {
        messages: [
          {
            id: "m",
            status: "failed",
            metadata: { error: "delivery_timeout" },
          },
        ],
      },
    ],
    pageParams: [undefined],
  });
  emit("message:status", {
    conversationId: "contact-1",
    messageId: "m",
    status: "pending",
    metadata: {
      error: "send_outcome_unknown",
      errorMessage: "Delivery unconfirmed",
    },
  });
  expect(get().status).toBe("pending");
  expect(get().metadata?.error).toBe("send_outcome_unknown");
  emit("message:status", {
    conversationId: "contact-1",
    messageId: "m",
    status: "read",
  });
  emit("message:status", {
    conversationId: "contact-1",
    messageId: "m",
    status: "pending",
    metadata: { error: "send_outcome_unknown" },
  });
  expect(get().status).toBe("read");
  cleanup();
});
