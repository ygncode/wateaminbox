import { describe, expect, test } from "bun:test";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
import type { LineRawMessage } from "./normalize";
import {
  errorMessage,
  LINE_MEDIA_EXPIRED,
  type LineClientLike,
  type LineLoginPrompt,
  type LineLoginResult,
  type LineMediaInput,
  type LineMessageBoxCursor,
  type LineRuntime,
  LineSession,
  type LineSessionPorts,
  type LineSessionTarget,
  type LineStoragePort,
  type LineStoredMedia,
} from "./session";

// Nothing in this file reaches LINE. The session is driven through a fake
// runtime, which is the reason `LineClientLike` exists.

const SELF = `u${"a".repeat(32)}`;
const PEER = `u${"b".repeat(32)}`;
const OTHER = `u${"f".repeat(32)}`;
const GROUP = `c${"c".repeat(32)}`;
const ROOM = `r${"d".repeat(32)}`;
const SQUARE = `m${"e".repeat(32)}`;
const TARGET: LineSessionTarget = {
  companyId: "company-1",
  channelAccountId: "account-1",
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let the session's fire-and-forget handlers run to completion. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

type SendOptions = Parameters<LineClientLike["talk"]["sendMessage"]>[0];
type PageRequest = Parameters<
  LineClientLike["talk"]["getPreviousMessagesV2WithRequest"]
>[0]["request"];

class FakeClient implements LineClientLike {
  authToken?: string;
  profile?: { mid?: string; displayName?: string } | null;
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  readonly logins: Array<{ authToken: string } | { qr: true }> = [];
  readonly sent: SendOptions[] = [];
  readonly pageRequests: PageRequest[] = [];
  readonly chatLookups: string[][] = [];
  readonly contactLookups: string[][] = [];
  readonly uploads: Array<Record<string, unknown>> = [];
  closed = 0;
  nextMessageId = 500;

  /** What `login` does; replaced per test. */
  loginBehaviour: (
    options: { authToken: string } | { qr: true },
  ) => Promise<void> = async (options) => {
    this.signIn("authToken" in options ? options.authToken : "token-from-qr");
  };
  sendBehaviour: (options: SendOptions) => Promise<{ id: unknown }> =
    async () => ({ id: this.nextMessageId++ });
  boxes: Array<{
    id: string;
    lastDeliveredMessageId?: LineMessageBoxCursor | null;
  }> = [];
  pages = new Map<string, LineRawMessage[] | Error>();
  chatNames = new Map<string, string>();
  contactNames = new Map<string, string>();
  decrypt: (message: LineRawMessage) => Promise<unknown> = async (message) =>
    message;
  download: LineClientLike["obs"]["downloadMediaByE2EE"] = async () => null;
  /** The download of an image that is not sealed, by message id alone. */
  plainDownload: LineClientLike["obs"]["downloadMessageData"] = async () => {
    throw new Error("no plain download was expected");
  };
  readonly plainDownloads: string[] = [];

  on(event: string, listener: (...args: never[]) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener as (...args: unknown[]) => void);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  signIn(token: string): void {
    this.profile = { mid: SELF, displayName: "Shop account" };
    this.emit("update:authtoken", token);
  }

  loginProcess = {
    login: async (options: { authToken: string } | { qr: true }) => {
      this.logins.push(options);
      await this.loginBehaviour(options);
    },
  };

  talk: LineClientLike["talk"] = {
    sendMessage: async (options) => {
      this.sent.push(options);
      return this.sendBehaviour(options);
    },
    getMessageBoxes: async () => ({ messageBoxes: this.boxes }),
    getPreviousMessagesV2WithRequest: async ({ request }) => {
      this.pageRequests.push(request);
      const page = this.pages.get(request.messageBoxId) ?? [];
      if (page instanceof Error) throw page;
      // A fresh copy each time, as a decoded response would be.
      return page.map((message) => ({ ...message }));
    },
    getChats: async ({ chatMids }) => {
      this.chatLookups.push(chatMids);
      return {
        chats: chatMids.map((chatMid) => ({
          chatMid,
          chatName: this.chatNames.get(chatMid),
        })),
      };
    },
    getContactsV2: async ({ mids }) => {
      this.contactLookups.push(mids);
      return {
        contacts: Object.fromEntries(
          mids.map((mid) => [
            mid,
            { contact: { mid, displayName: this.contactNames.get(mid) } },
          ]),
        ),
      };
    },
  };

  e2ee: LineClientLike["e2ee"] = {
    decryptE2EEMessage: (message) => this.decrypt(message),
  };

  obs: LineClientLike["obs"] = {
    uploadMediaByE2EE: async (options) => {
      this.uploads.push({ via: "e2ee", ...options });
      return { id: this.nextMessageId++ };
    },
    uploadObjTalk: async (to, type, data, oid, filename) => {
      this.uploads.push({ via: "obs", to, type, data, oid, filename });
      return { objId: "object-1" };
    },
    downloadMediaByE2EE: (message) => this.download(message),
    downloadMessageData: (options) => {
      this.plainDownloads.push(options.messageId);
      return this.plainDownload(options);
    },
  };

  push = {
    closeAll: () => {
      this.closed += 1;
    },
  };
}

function harness(options: { storedToken?: string } = {}) {
  const store = new Map<string, unknown>();
  if (options.storedToken) store.set("authToken", options.storedToken);
  const storage: LineStoragePort = {
    get: async (key) => store.get(key),
    set: async (key, value) => {
      store.set(key, value);
    },
    delete: async (key) => {
      store.delete(key);
    },
    clear: async () => store.clear(),
  };

  const client = new FakeClient();
  const listens: Array<{
    signal: AbortSignal;
    onMessage(message: LineRawMessage): void;
  }> = [];
  const runtimes: LineRuntime[] = [];
  const emitted: NormalizedChannelEvent[][] = [];
  const stored: LineMediaInput[] = [];
  /** Media a previous import already stored, by message id. */
  const held = new Map<string, LineStoredMedia>();
  const prompts: LineLoginPrompt[] = [];
  const results: LineLoginResult[] = [];
  const logs: Array<{ level: string; message: string; details?: unknown }> = [];
  const sleeps: number[] = [];

  const ports: LineSessionPorts = {
    storage: () => storage,
    emitEvents: async (_target, events) => {
      emitted.push([...events]);
    },
    storeMedia: async (_target, media) => {
      stored.push(media);
      return { storageUri: `s3://media/${stored.length}` };
    },
    storedMedia: async (_target, messageIds) =>
      new Map(
        messageIds.flatMap((id) => {
          const media = held.get(id);
          return media ? [[id, media] as const] : [];
        }),
      ),
    onLoginPrompt: (_target, prompt) => {
      prompts.push(prompt);
    },
    onLoginResult: (_target, result) => {
      results.push(result);
    },
    log: (level, message, details) => {
      logs.push({ level, message, details });
    },
  };

  const session = new LineSession(TARGET, ports, {
    runtime: () => {
      const runtime: LineRuntime = {
        client,
        listen: (listen) => {
          listens.push(listen);
        },
      };
      runtimes.push(runtime);
      return runtime;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  return {
    session,
    client,
    store,
    ports,
    listens,
    runtimes,
    emitted,
    stored,
    held,
    prompts,
    results,
    logs,
    sleeps,
    /** Deliver one message on the live stream. */
    deliver(message: LineRawMessage) {
      const listen = listens.at(-1);
      if (!listen) throw new Error("the session is not listening");
      listen.onMessage(message);
    },
    events() {
      return emitted.flat();
    },
    messages() {
      return emitted.flat().filter(isMessage);
    },
  };
}

async function connected() {
  const h = harness({ storedToken: "stored-token" });
  await h.session.resume();
  return h;
}

type MessageEvent = Extract<NormalizedChannelEvent, { kind: "message.upsert" }>;
type CheckpointEvent = Extract<
  NormalizedChannelEvent,
  { kind: "sync.checkpoint" }
>;

function isMessage(event: NormalizedChannelEvent): event is MessageEvent {
  return event.kind === "message.upsert";
}

function isCheckpoint(event: NormalizedChannelEvent): event is CheckpointEvent {
  return event.kind === "sync.checkpoint";
}

const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2);

function jpegFile(name = "photo.jpg") {
  return {
    type: "",
    name,
    arrayBuffer: async () => JPEG.buffer.slice(0) as ArrayBuffer,
  };
}

/** `count` images of one 1:1 chat, oldest first. */
function images(count: number, firstId = 100): LineRawMessage[] {
  return Array.from({ length: count }, (_unused, index) =>
    raw({
      id: String(firstId + index),
      contentType: 1,
      text: null,
      createdTime: 1_700_000_000_000 + index,
      deliveredTime: 1_700_000_000_000 + index,
    }),
  );
}

function attachmentOf(event: MessageEvent | undefined) {
  return event?.payload.attachments?.[0];
}

function raw(overrides: Partial<LineRawMessage> = {}): LineRawMessage {
  return {
    id: "1000",
    from: PEER,
    to: SELF,
    createdTime: 1_700_000_000_000,
    deliveredTime: 1_700_000_000_000,
    text: "hello",
    contentType: 0,
    ...overrides,
  };
}

/** `count` consecutive messages of one chat, oldest first. */
function page(chatMid: string, count: number, firstId = 100): LineRawMessage[] {
  const group = !chatMid.startsWith("u");
  return Array.from({ length: count }, (_unused, index) =>
    raw({
      id: String(firstId + index),
      from: PEER,
      to: group ? chatMid : SELF,
      createdTime: 1_700_000_000_000 + index,
      deliveredTime: 1_700_000_000_000 + index,
      text: `message ${firstId + index}`,
    }),
  );
}

describe("LINE session sign-in", () => {
  test("resuming without a stored session fails before any LINE call", async () => {
    const h = harness();
    expect(await h.session.hasStoredSession()).toBe(false);
    await expect(h.session.resume()).rejects.toThrow("line_session_missing");
    expect(h.runtimes).toHaveLength(0);
    expect(h.results).toEqual([]);
    expect(h.session.isListening).toBe(false);
  });

  test("a restart resumes with the stored token and does not ask for a scan", async () => {
    const h = harness({ storedToken: "stored-token" });
    expect(await h.session.hasStoredSession()).toBe(true);
    await h.session.resume();
    expect(h.client.logins).toEqual([{ authToken: "stored-token" }]);
    expect(h.prompts).toEqual([]);
    expect(h.results).toEqual([
      { ok: true, mid: SELF, displayName: "Shop account" },
    ]);
    expect(h.session.mid).toBe(SELF);
    expect(h.session.isListening).toBe(true);
    expect(h.listens).toHaveLength(1);
  });

  test("a QR login forwards the code and the PIN, then stores the token", async () => {
    const h = harness();
    h.client.loginBehaviour = async () => {
      h.client.emit("qrcall", "https://line.me/R/au/q/secret-code");
      h.client.emit("pincall", "123456");
      h.client.signIn("token-from-qr");
    };
    await h.session.startQrLogin();
    await settle();
    expect(h.client.logins).toEqual([{ qr: true }]);
    expect(h.prompts).toEqual([
      { kind: "qr", value: "https://line.me/R/au/q/secret-code" },
      { kind: "pin", value: "123456" },
    ]);
    expect(h.store.get("authToken")).toBe("token-from-qr");
    expect(h.client.authToken).toBe("token-from-qr");
    expect(h.results).toEqual([
      { ok: true, mid: SELF, displayName: "Shop account" },
    ]);
    expect(h.session.isListening).toBe(true);
  });

  test("a refreshed token replaces the stored one", async () => {
    const h = await connected();
    h.client.emit("update:authtoken", "rotated-token");
    await settle();
    expect(h.store.get("authToken")).toBe("rotated-token");
  });

  test("a second login while one is running joins it", async () => {
    const h = harness();
    const gate = deferred<void>();
    h.client.loginBehaviour = async () => {
      await gate.promise;
      h.client.signIn("token-from-qr");
    };
    const first = h.session.startQrLogin();
    const second = h.session.startQrLogin();
    gate.resolve();
    await Promise.all([first, second]);
    expect(h.client.logins).toHaveLength(1);
    expect(h.runtimes).toHaveLength(1);
    expect(h.listens).toHaveLength(1);
  });

  test("a failed login is reported with a code and leaves nothing listening", async () => {
    const h = harness();
    h.client.loginBehaviour = async () => {
      throw Object.assign(new Error("checkQrCodeVerified timed out"), {
        type: "TimeoutError",
      });
    };
    await expect(h.session.startQrLogin()).rejects.toThrow("timed out");
    expect(h.results).toEqual([
      {
        ok: false,
        code: "line_TimeoutError",
        message: "checkQrCodeVerified timed out",
      },
    ]);
    expect(h.session.isListening).toBe(false);
    expect(h.session.mid).toBeNull();
    expect(h.store.has("authToken")).toBe(false);
    await expect(h.session.sendText(PEER, "hi")).rejects.toThrow(
      "line_session_not_ready",
    );
  });

  test("an error without a type still gets a stable code", async () => {
    const h = harness();
    h.client.loginBehaviour = async () => {
      throw new Error("socket hang up");
    };
    await expect(h.session.startQrLogin()).rejects.toThrow("socket hang up");
    expect(h.results).toEqual([
      { ok: false, code: "line_login_failed", message: "socket hang up" },
    ]);
  });

  test("a login without a profile is a failure, not a half-open session", async () => {
    const h = harness({ storedToken: "stored-token" });
    h.client.loginBehaviour = async () => {
      h.client.emit("update:authtoken", "stored-token");
    };
    await expect(h.session.resume()).rejects.toThrow(
      "line_profile_unavailable",
    );
    expect(h.results).toEqual([
      {
        ok: false,
        code: "line_profile_unavailable",
        message: "LINE did not return a profile for this account",
      },
    ]);
    expect(h.session.isListening).toBe(false);
  });

  test("a login that finishes after stop is discarded", async () => {
    // The host gave up on this attempt (a restart, a disconnect). A scan that
    // completes afterwards must not store a token or report a connection for
    // an account nobody is waiting on.
    const h = harness();
    const gate = deferred<void>();
    h.client.loginBehaviour = async () => {
      h.client.emit("qrcall", "https://line.me/R/au/q/first");
      await gate.promise;
      h.client.emit("pincall", "123456");
      h.client.signIn("late-token");
    };
    const login = h.session.startQrLogin();
    await settle();
    await h.session.stop();
    gate.resolve();
    await expect(login).rejects.toThrow("line_login_cancelled");
    await settle();
    expect(h.prompts).toEqual([
      { kind: "qr", value: "https://line.me/R/au/q/first" },
    ]);
    expect(h.results).toEqual([]);
    expect(h.store.has("authToken")).toBe(false);
    expect(h.session.isListening).toBe(false);
    expect(h.listens).toHaveLength(0);
    expect(h.client.closed).toBeGreaterThan(0);
  });

  test("stop ends listening and closes the push connection", async () => {
    const h = await connected();
    const signal = h.listens[0]!.signal;
    expect(signal.aborted).toBe(false);
    await h.session.stop();
    expect(signal.aborted).toBe(true);
    expect(h.client.closed).toBe(1);
    expect(h.session.isListening).toBe(false);
    expect(h.session.mid).toBeNull();
    await expect(h.session.sendText(PEER, "hi")).rejects.toThrow(
      "line_session_not_ready",
    );
  });

  test("LINE ending the session is recorded as signed out", async () => {
    const h = await connected();
    h.client.emit("end", { mid: SELF });
    await settle();
    expect(h.session.isListening).toBe(false);
    const status = h.events().find((event) => event.kind === "account.status");
    expect(status?.payload).toEqual({
      status: "disconnected",
      providerStatus: "signed_out",
    });
  });
});

describe("LINE live messages", () => {
  test("an inbound 1:1 text becomes a participant and a message", async () => {
    const h = await connected();
    h.client.contactNames.set(PEER, "Aye Aye");
    h.deliver(raw());
    await settle();
    expect(h.emitted).toHaveLength(1);
    const [participant, message] = h.emitted[0]!;
    expect(participant?.kind).toBe("participant.upsert");
    expect(participant?.payload).toMatchObject({
      conversation: { externalThreadId: PEER, kind: "direct" },
      endpoint: { externalId: PEER, displayName: "Aye Aye" },
    });
    expect(message).toMatchObject({
      eventId: "line:message:1000",
      companyId: "company-1",
      channelAccountId: "account-1",
      kind: "message.upsert",
      payload: {
        direction: "inbound",
        textContent: "hello",
        sender: { externalId: PEER, displayName: "Aye Aye" },
      },
    });
    expect(h.messages()[0]?.payload.historySync).toBeUndefined();
  });

  test("a group message is named after the group and has no 1:1 participant", async () => {
    const h = await connected();
    h.client.chatNames.set(GROUP, "Support team");
    h.client.contactNames.set(PEER, "Aye Aye");
    h.deliver(raw({ to: GROUP }));
    await settle();
    expect(h.events().map((event) => event.kind)).toEqual(["message.upsert"]);
    expect(h.messages()[0]?.payload).toMatchObject({
      conversation: {
        externalThreadId: GROUP,
        kind: "group",
        subject: "Support team",
      },
      sender: { externalId: PEER, displayName: "Aye Aye" },
    });
  });

  test("names are looked up once and then remembered", async () => {
    const h = await connected();
    h.client.contactNames.set(PEER, "Aye Aye");
    h.deliver(raw({ id: "1" }));
    await settle();
    h.deliver(raw({ id: "2" }));
    await settle();
    expect(h.client.contactLookups).toEqual([[PEER]]);
    expect(h.messages()).toHaveLength(2);
  });

  test("a failed name lookup costs the name, not the message", async () => {
    const h = await connected();
    h.client.talk.getContactsV2 = async () => {
      throw new Error("contacts unavailable");
    };
    h.deliver(raw());
    await settle();
    expect(h.messages()).toHaveLength(1);
    expect(h.messages()[0]?.payload.sender).toEqual({
      externalId: PEER,
      identityScope: "line-user",
      endpointKind: "person",
    });
  });

  test("a message from a chat type that is not carried is ignored", async () => {
    const h = await connected();
    h.deliver(raw({ to: SQUARE }));
    h.deliver({ id: "", from: PEER, to: SELF, createdTime: 1 });
    await settle();
    expect(h.emitted).toEqual([]);
  });

  test("the echo of a send made here is not applied as a new message", async () => {
    // The host records its own sends. LINE reports every sent message back
    // on the stream, so an echo applied again would show each reply twice.
    const h = await connected();
    const sent = await h.session.sendText(PEER, "on our way");
    expect(sent).toEqual({ messageId: "500" });
    expect(h.client.sent).toEqual([{ to: PEER, text: "on our way" }]);
    h.deliver(raw({ id: "500", from: SELF, to: PEER, text: "on our way" }));
    await settle();
    expect(h.emitted).toEqual([]);
  });

  test("an echo that arrives before the send returns is still recognised", async () => {
    const h = await connected();
    const gate = deferred<{ id: unknown }>();
    h.client.sendBehaviour = () => gate.promise;
    const sending = h.session.sendText(PEER, "on our way");
    await settle();
    h.deliver(raw({ id: "777", from: SELF, to: PEER, text: "on our way" }));
    await settle();
    expect(h.emitted).toEqual([]);
    gate.resolve({ id: 777n });
    expect(await sending).toEqual({ messageId: "777" });
    await settle();
    expect(h.emitted).toEqual([]);
  });

  test("a message sent from the phone is kept as outbound", async () => {
    const h = await connected();
    await h.session.sendText(PEER, "from the inbox");
    h.deliver(raw({ id: "901", from: SELF, to: PEER, text: "from the phone" }));
    await settle();
    expect(h.messages()).toHaveLength(1);
    expect(h.messages()[0]?.payload).toMatchObject({
      direction: "outbound",
      externalMessageId: "901",
      textContent: "from the phone",
      conversation: { externalThreadId: PEER },
    });
  });

  test("a failed send does not hide a later message from the phone", async () => {
    const h = await connected();
    h.client.sendBehaviour = async () => {
      throw new Error("request failed");
    };
    await expect(h.session.sendText(PEER, "lost")).rejects.toThrow(
      "request failed",
    );
    h.deliver(raw({ id: "902", from: SELF, to: PEER }));
    await settle();
    expect(h.messages()).toHaveLength(1);
  });

  test("a live image is stored before its message is emitted", async () => {
    const h = await connected();
    const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2);
    h.client.download = async () => ({
      // Sealed media arrives without a MIME type.
      type: "",
      name: "photo.jpg",
      arrayBuffer: async () => bytes.buffer as ArrayBuffer,
    });
    h.deliver(raw({ contentType: 1, text: null, chunks: ["k"] }));
    await settle();
    expect(h.stored).toHaveLength(1);
    expect(h.stored[0]).toMatchObject({
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
    });
    expect([...h.stored[0]!.data]).toEqual([...bytes]);
    expect(h.messages()[0]?.payload).toMatchObject({
      normalizedType: "image",
      attachments: [
        {
          ordinal: 0,
          kind: "image",
          providerAttachmentId: "1000",
          status: "available",
          storageUri: "s3://media/1",
          contentType: "image/jpeg",
          byteSize: 6,
          fileName: "photo.jpg",
        },
      ],
    });
  });

  test("an image that cannot be fetched still arrives, marked failed", async () => {
    const h = await connected();
    h.client.download = async () => {
      throw new Error(`ObsError for ${PEER}`);
    };
    h.deliver(raw({ contentType: "IMAGE", text: null, chunks: ["k"] }));
    await settle();
    expect(h.stored).toEqual([]);
    expect(h.messages()[0]?.payload.attachments).toEqual([
      {
        ordinal: 0,
        kind: "image",
        providerAttachmentId: "1000",
        status: "failed",
        errorCode: "line_media_download_failed",
      },
    ]);
    // The provider's error named a person; the log line must not.
    const logged = JSON.stringify(h.logs);
    expect(logged).not.toContain(PEER);
    expect(logged).toContain(`${PEER.slice(0, 6)}…`);
  });

  test("one message that cannot be handled does not stop the next", async () => {
    const h = await connected();
    let calls = 0;
    h.ports.emitEvents = async (_target, events) => {
      calls += 1;
      if (calls === 1) throw new Error("database unavailable");
      h.emitted.push([...events]);
    };
    h.deliver(raw({ id: "1" }));
    await settle();
    h.deliver(raw({ id: "2" }));
    await settle();
    expect(
      h.messages().map((event) => event.payload.externalMessageId),
    ).toEqual(["2"]);
    expect(h.logs.some((entry) => entry.level === "warn")).toBe(true);
  });
});

describe("LINE sending", () => {
  test("sending needs a signed-in session", async () => {
    const h = harness();
    await expect(h.session.sendText(PEER, "hi")).rejects.toThrow(
      "line_session_not_ready",
    );
    await expect(
      h.session.sendImage(PEER, {
        data: Uint8Array.of(1),
        mimeType: "image/png",
      }),
    ).rejects.toThrow("line_session_not_ready");
    expect(h.runtimes).toHaveLength(0);
  });

  test("a 64-bit message id is returned as text", async () => {
    const h = await connected();
    h.client.sendBehaviour = async () => ({ id: 12345678901234567890n });
    expect(await h.session.sendText(GROUP, "hi")).toEqual({
      messageId: "12345678901234567890",
    });
  });

  test("an image to a 1:1 chat or group goes through the sealed upload", async () => {
    const h = await connected();
    const sent = await h.session.sendImage(PEER, {
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/png",
    });
    expect(sent).toEqual({ messageId: "500" });
    expect(h.client.uploads).toHaveLength(1);
    const upload = h.client.uploads[0]!;
    expect(upload).toMatchObject({
      via: "e2ee",
      oType: "image",
      to: PEER,
      filename: "image.png",
    });
    const blob = upload.data as Blob;
    expect(blob.type).toBe("image/png");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([1, 2, 3]);
    // The sealed upload sends the message itself.
    expect(h.client.sent).toEqual([]);
  });

  test("an image to a room takes the plain upload and an image message", async () => {
    const h = await connected();
    const sent = await h.session.sendImage(ROOM, {
      data: Uint8Array.of(1, 2, 3, 4),
      mimeType: "image/jpeg",
      fileName: "receipt.jpg",
    });
    expect(sent).toEqual({ messageId: "500" });
    expect(h.client.uploads).toHaveLength(1);
    expect(h.client.uploads[0]).toMatchObject({
      via: "obs",
      to: ROOM,
      type: "image",
      filename: "receipt.jpg",
    });
    expect(h.client.sent).toEqual([
      {
        to: ROOM,
        contentType: "IMAGE",
        contentMetadata: { SID: "emi", OID: "object-1", FILE_SIZE: "4" },
      },
    ]);
  });

  test("the echo of a sent image is suppressed like any other send", async () => {
    const h = await connected();
    const sent = await h.session.sendImage(PEER, {
      data: Uint8Array.of(1),
      mimeType: "image/png",
    });
    h.deliver(
      raw({
        id: sent.messageId,
        from: SELF,
        to: PEER,
        contentType: 1,
        text: null,
      }),
    );
    await settle();
    expect(h.emitted).toEqual([]);
    expect(h.stored).toEqual([]);
  });
});

describe("LINE connect-time history import", () => {
  test("imports one page per chat, most recent chats first, within the limit", async () => {
    const h = await connected();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
      {
        id: SQUARE,
        lastDeliveredMessageId: { deliveredTime: 900n, messageId: 2n },
      },
      {
        id: GROUP,
        lastDeliveredMessageId: { deliveredTime: 300n, messageId: 3n },
      },
      { id: OTHER, lastDeliveredMessageId: null },
      {
        id: ROOM,
        lastDeliveredMessageId: { deliveredTime: 200n, messageId: 4n },
      },
    ];
    h.client.pages.set(GROUP, page(GROUP, 2, 100));
    h.client.pages.set(ROOM, page(ROOM, 1, 200));
    h.client.pages.set(PEER, page(PEER, 3, 300));

    const result = await h.session.backfill({
      chatLimit: 2,
      count: 50,
      pauseMs: 40,
    });

    expect(result).toEqual({ chats: 2, messages: 3, failedChats: 0 });
    // Exactly one request per chat: the open chat and the empty box are never
    // asked for, and the oldest chat falls outside the limit.
    expect(h.client.pageRequests).toEqual([
      {
        messageBoxId: GROUP,
        endMessageId: { deliveredTime: 300n, messageId: 3n },
        messagesCount: 50,
      },
      {
        messageBoxId: ROOM,
        endMessageId: { deliveredTime: 200n, messageId: 4n },
        messagesCount: 50,
      },
    ]);
    // A pause between chats, none after the last.
    expect(h.sleeps).toEqual([40]);
  });

  test("history is stored as history, with a checkpoint for older pages", async () => {
    const h = await connected();
    h.client.contactNames.set(PEER, "Aye Aye");
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    // Newest first, as LINE answers; with one message this account sent.
    const messages = page(PEER, 3, 300).reverse();
    messages[1] = { ...messages[1]!, from: SELF, to: PEER };
    h.client.pages.set(PEER, messages);

    const result = await h.session.backfill({ count: 3 });

    expect(result).toEqual({ chats: 1, messages: 3, failedChats: 0 });
    expect(h.emitted).toHaveLength(1);
    const events = h.emitted[0]!;
    expect(events.map((event) => event.kind)).toEqual([
      "participant.upsert",
      "message.upsert",
      "message.upsert",
      "message.upsert",
      "sync.checkpoint",
    ]);
    const stored = events.filter(isMessage);
    // Oldest first, so replies resolve and the conversation ends on its
    // latest message.
    expect(stored.map((event) => event.payload.externalMessageId)).toEqual([
      "300",
      "301",
      "302",
    ]);
    expect(stored.map((event) => event.payload.direction)).toEqual([
      "inbound",
      "outbound",
      "inbound",
    ]);
    for (const event of stored) {
      expect(event.payload.historySync).toBe(true);
      expect(event.eventId).toStartWith("line:history:");
    }
    // A full page means LINE may hold more; the cursor is the oldest held.
    expect(events.find(isCheckpoint)?.payload).toMatchObject({
      conversation: { externalThreadId: PEER },
      status: "available",
      cursorOrAnchor: "1700000000000:300",
    });
  });

  test("a short page marks the chat's history exhausted", async () => {
    const h = await connected();
    h.client.boxes = [
      {
        id: GROUP,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(GROUP, page(GROUP, 2, 100));
    await h.session.backfill({ count: 50 });
    expect(h.events().find(isCheckpoint)?.payload).toMatchObject({
      status: "exhausted",
      cursorOrAnchor: "1700000000000:100",
    });
  });

  test("a chat that fails is recorded and the import moves on, without a retry", async () => {
    const h = await connected();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 300n, messageId: 1n },
      },
      {
        id: GROUP,
        lastDeliveredMessageId: { deliveredTime: 200n, messageId: 2n },
      },
      {
        id: ROOM,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 3n },
      },
    ];
    h.client.pages.set(PEER, page(PEER, 1, 100));
    h.client.pages.set(GROUP, new Error("Request internal failed"));
    h.client.pages.set(ROOM, page(ROOM, 2, 200));

    const result = await h.session.backfill({ pauseMs: 0 });

    expect(result).toEqual({ chats: 3, messages: 3, failedChats: 1 });
    expect(
      h.client.pageRequests.map((request) => request.messageBoxId),
    ).toEqual([PEER, GROUP, ROOM]);
    const failed = h
      .events()
      .filter(isCheckpoint)
      .find((event) => event.payload.status === "failed");
    expect(failed?.payload).toMatchObject({
      conversation: { externalThreadId: GROUP },
      status: "failed",
      errorCode: "line_history_fetch_failed",
    });
  });

  test("messages of another chat in a page are not filed under this one", async () => {
    const h = await connected();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, [
      ...page(PEER, 1, 100),
      raw({ id: "999", from: OTHER, to: SELF }),
    ]);
    const result = await h.session.backfill();
    expect(result.messages).toBe(1);
    expect(
      h.messages().map((event) => event.payload.externalMessageId),
    ).toEqual(["100"]);
  });

  test("sealed history is opened, and what cannot be opened says so", async () => {
    const h = await connected();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, [
      raw({
        id: "100",
        text: null,
        chunks: ["sealed"],
        createdTime: 1_700_000_000_000,
      }),
      raw({
        id: "101",
        text: null,
        chunks: ["broken"],
        createdTime: 1_700_000_000_001,
      }),
    ]);
    h.client.decrypt = async (message) => {
      if (message.chunks?.[0] === "broken") throw new Error("NoE2EEKey");
      message.text = "opened";
      return message;
    };
    await h.session.backfill();
    expect(h.messages().map((event) => event.payload.textContent)).toEqual([
      "opened",
      "[Encrypted message could not be decrypted]",
    ]);
  });

  test("ids decoded as numbers are stored as text", async () => {
    const h = await connected();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, [
      raw({ id: 12345678901234567890n as unknown as string }),
    ]);
    await h.session.backfill();
    expect(h.messages()[0]?.payload.externalMessageId).toBe(
      "12345678901234567890",
    );
  });

  test("only the newest images of a chat come with the import", async () => {
    const h = await connected();
    h.client.plainDownload = async () => jpegFile();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, images(5));
    await h.session.backfill();
    // Newest first, so a tight budget is spent on what is seen first.
    expect(h.client.plainDownloads).toEqual(["104", "103", "102"]);
    const byId = new Map(
      h.messages().map((event) => [event.payload.externalMessageId, event]),
    );
    expect(attachmentOf(byId.get("104"))).toMatchObject({
      status: "available",
      storageUri: "s3://media/1",
      contentType: "image/jpeg",
    });
    // Not fetched yet is not broken.
    expect(attachmentOf(byId.get("100"))).toEqual({
      ordinal: 0,
      kind: "image",
      providerAttachmentId: "100",
      status: "pending",
      errorCode: "line_history_media_deferred",
    });
    expect(attachmentOf(byId.get("101"))?.status).toBe("pending");
  });

  test("one import stops downloading at its total", async () => {
    const h = await connected();
    h.client.plainDownload = async () => jpegFile();
    h.client.boxes = [PEER, OTHER].map((id) => ({
      id,
      lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
    }));
    h.client.pages.set(PEER, images(3, 100));
    h.client.pages.set(
      OTHER,
      images(3, 200).map((message) => ({ ...message, from: OTHER })),
    );
    await h.session.backfill({ imageLimit: 4 });
    expect(h.client.plainDownloads).toHaveLength(4);
    expect(
      h.messages().filter((event) => attachmentOf(event)?.status === "pending"),
    ).toHaveLength(2);
  });

  test("a sealed history image is opened with its envelope", async () => {
    const h = await connected();
    const opened: string[] = [];
    h.client.download = async (message) => {
      opened.push(message.id);
      return jpegFile();
    };
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, [
      raw({ contentType: 1, text: null, chunks: ["k"] }),
    ]);
    await h.session.backfill();
    expect(opened).toEqual(["1000"]);
    expect(h.client.plainDownloads).toEqual([]);
    expect(attachmentOf(h.messages()[0])?.status).toBe("available");
  });

  test("an image that fails during the import is left for later, and the page still arrives", async () => {
    const h = await connected();
    h.client.plainDownload = async ({ messageId }) => {
      if (messageId === "101") throw new Error("ObsError: HTTP 500");
      return jpegFile();
    };
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, images(2));
    await h.session.backfill();
    const statuses = h.messages().map((event) => attachmentOf(event)?.status);
    expect(statuses).toEqual(["available", "pending"]);
  });

  test("an image over the size limit is not downloaded", async () => {
    const h = await connected();
    h.client.plainDownload = async () => jpegFile();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, [
      raw({
        contentType: 1,
        text: null,
        contentMetadata: { FILE_SIZE: String(64 * 1024 * 1024) },
      }),
    ]);
    await h.session.backfill();
    expect(h.client.plainDownloads).toEqual([]);
    expect(attachmentOf(h.messages()[0])?.status).toBe("pending");
  });

  test("a repeated import reuses what is stored instead of downloading it again", async () => {
    const h = await connected();
    h.client.plainDownload = async () => jpegFile();
    h.held.set("101", {
      storageUri: "s3://media/held",
      contentType: "image/jpeg",
      byteSize: 6,
    });
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 100n, messageId: 1n },
      },
    ];
    h.client.pages.set(PEER, images(2));
    await h.session.backfill({ imagesPerChat: 1 });
    // 101 is the newest and is held; nothing older is fetched in its place
    // beyond the per-chat allowance, and 101 itself is never asked for.
    expect(h.client.plainDownloads).not.toContain("101");
    const byId = new Map(
      h.messages().map((event) => [event.payload.externalMessageId, event]),
    );
    expect(attachmentOf(byId.get("101"))).toEqual({
      ordinal: 0,
      kind: "image",
      providerAttachmentId: "101",
      status: "available",
      storageUri: "s3://media/held",
      contentType: "image/jpeg",
      byteSize: 6,
    });
  });

  test("stopping the session ends the import after the chat in progress", async () => {
    const h = await connected();
    h.client.boxes = [
      {
        id: PEER,
        lastDeliveredMessageId: { deliveredTime: 300n, messageId: 1n },
      },
      {
        id: GROUP,
        lastDeliveredMessageId: { deliveredTime: 200n, messageId: 2n },
      },
    ];
    h.client.pages.set(PEER, page(PEER, 1, 100));
    h.client.pages.set(GROUP, page(GROUP, 1, 200));
    const stopping = new LineSession(TARGET, h.ports, {
      runtime: () => ({ client: h.client, listen: () => undefined }),
      sleep: async () => {
        await stopping.stop();
      },
    });
    h.client.pageRequests.length = 0;
    await stopping.resume();
    const result = await stopping.backfill();
    expect(
      h.client.pageRequests.map((request) => request.messageBoxId),
    ).toEqual([PEER]);
    expect(result).toEqual({ chats: 2, messages: 1, failedChats: 0 });
  });

  test("an import needs a signed-in session", async () => {
    const h = harness();
    await expect(h.session.backfill()).rejects.toThrow(
      "line_session_not_ready",
    );
  });
});

describe("LINE older history on demand", () => {
  test("pages backwards from the cursor of the oldest held message", async () => {
    const h = await connected();
    h.client.pages.set(PEER, page(PEER, 3, 100));
    const result = await h.session.loadOlderHistory(PEER, {
      before: "1700000000500:12345678901234567890",
      count: 3,
      requestGeneration: 42,
    });
    expect(result).toEqual({ messageCount: 3, exhausted: false });
    // The id is 64-bit; it must reach LINE without passing through a double.
    expect(h.client.pageRequests).toEqual([
      {
        messageBoxId: PEER,
        endMessageId: {
          deliveredTime: 1_700_000_000_500,
          messageId: 12345678901234567890n,
        },
        messagesCount: 3,
      },
    ]);
    expect(h.messages().every((event) => event.payload.historySync)).toBe(true);
    expect(h.events().find(isCheckpoint)?.payload).toMatchObject({
      status: "available",
      cursorOrAnchor: "1700000000000:100",
      requestGeneration: 42,
    });
  });

  test("the anchor message itself is not imported again", async () => {
    const h = await connected();
    h.client.pages.set(PEER, page(PEER, 3, 100));
    const result = await h.session.loadOlderHistory(PEER, {
      before: "1700000000002:102",
      count: 3,
    });
    // LINE answered a full page, so more may remain even though one of the
    // three was already held.
    expect(result).toEqual({ messageCount: 2, exhausted: false });
    expect(
      h.messages().map((event) => event.payload.externalMessageId),
    ).toEqual(["100", "101"]);
  });

  test("an empty answer settles the request as exhausted", async () => {
    const h = await connected();
    const result = await h.session.loadOlderHistory(GROUP, {
      before: "1700000000000:100",
      requestGeneration: 7,
    });
    expect(result).toEqual({ messageCount: 0, exhausted: true });
    expect(h.events().map((event) => event.kind)).toEqual(["sync.checkpoint"]);
    expect(h.events()[0]?.payload).toMatchObject({
      status: "exhausted",
      requestGeneration: 7,
    });
    expect(h.events()[0]?.payload).not.toHaveProperty("cursorOrAnchor");
  });

  test("a repeated request still produces its own checkpoint", async () => {
    const h = await connected();
    await h.session.loadOlderHistory(GROUP, {
      before: "1700000000000:100",
      requestGeneration: 1,
    });
    await h.session.loadOlderHistory(GROUP, {
      before: "1700000000000:100",
      requestGeneration: 2,
    });
    const [first, second] = h.events();
    expect(first?.eventId).not.toBe(second?.eventId);
  });

  test("a cursor that is not one is refused before any LINE call", async () => {
    const h = await connected();
    await expect(
      h.session.loadOlderHistory(PEER, { before: "not-a-cursor" }),
    ).rejects.toThrow("line_history_cursor_invalid");
    expect(h.client.pageRequests).toEqual([]);
  });

  test("a failed request is the caller's to report", async () => {
    const h = await connected();
    h.client.pages.set(PEER, new Error("Request internal failed"));
    await expect(
      h.session.loadOlderHistory(PEER, { before: "1700000000000:100" }),
    ).rejects.toThrow("Request internal failed");
    expect(h.emitted).toEqual([]);
  });
});

describe("LINE history image on demand", () => {
  test("an image that is not sealed is fetched by its id, without asking for history", async () => {
    const h = await connected();
    h.client.plainDownload = async () => jpegFile("old.jpg");
    const image = await h.session.fetchHistoryImage(PEER, {
      id: "1000",
      deliveredTime: 1_700_000_000_000,
      sealed: false,
    });
    expect(h.client.plainDownloads).toEqual(["1000"]);
    expect(h.client.pageRequests).toEqual([]);
    expect(image.mimeType).toBe("image/jpeg");
    expect(image.fileName).toBe("old.jpg");
    expect([...image.data]).toEqual([...JPEG]);
    // Fetching is not storing: the caller decides where the bytes go.
    expect(h.stored).toEqual([]);
  });

  test("a sealed image is found again by a small page ending just past it", async () => {
    const h = await connected();
    const opened: LineRawMessage[] = [];
    h.client.download = async (message) => {
      opened.push(message);
      return jpegFile();
    };
    h.client.pages.set(PEER, [
      raw({ id: "999" }),
      raw({ id: "1000", contentType: 1, text: null, chunks: ["k"] }),
    ]);
    await h.session.fetchHistoryImage(PEER, {
      id: "1000",
      deliveredTime: 1_700_000_000_000,
      sealed: true,
    });
    expect(h.client.pageRequests).toHaveLength(1);
    expect(h.client.pageRequests[0]).toMatchObject({
      messageBoxId: PEER,
      endMessageId: {
        deliveredTime: 1_700_000_000_001,
        messageId: 1001n,
      },
    });
    expect(Number(h.client.pageRequests[0]?.messagesCount)).toBeLessThanOrEqual(
      5,
    );
    expect(opened.map((message) => message.id)).toEqual(["1000"]);
    expect(opened[0]?.chunks).toEqual(["k"]);
    // Nothing is imported by looking a message up again.
    expect(h.events()).toEqual([]);
  });

  test("a message LINE no longer returns is reported as not found", async () => {
    const h = await connected();
    h.client.pages.set(PEER, [raw({ id: "999" })]);
    await expect(
      h.session.fetchHistoryImage(PEER, {
        id: "1000",
        deliveredTime: 1_700_000_000_000,
      }),
    ).rejects.toThrow("line_history_message_not_found");
    await expect(
      h.session.fetchHistoryImage(PEER, { id: "local-1", deliveredTime: 1 }),
    ).rejects.toThrow("line_history_message_not_found");
  });

  test("media LINE has dropped is told apart from a fault", async () => {
    const h = await connected();
    h.client.plainDownload = async () => {
      throw Object.assign(new Error("download: HTTP 404"), {
        data: { status: 404 },
      });
    };
    await expect(
      h.session.fetchHistoryImage(PEER, {
        id: "1000",
        deliveredTime: 1,
        sealed: false,
      }),
    ).rejects.toThrow(LINE_MEDIA_EXPIRED);
    h.client.plainDownload = async () => {
      throw new Error("download: HTTP 503");
    };
    await expect(
      h.session.fetchHistoryImage(PEER, {
        id: "1000",
        deliveredTime: 1,
        sealed: false,
      }),
    ).rejects.toThrow("HTTP 503");
  });

  test("fetching needs a signed-in session", async () => {
    const h = harness();
    await expect(
      h.session.fetchHistoryImage(PEER, {
        id: "1000",
        deliveredTime: 1,
        sealed: false,
      }),
    ).rejects.toThrow("line_session_not_ready");
  });
});

describe("LINE error text", () => {
  test("cuts mids to their first six characters", () => {
    expect(
      errorMessage(
        new Error(`sendMessage(${PEER}) -> {"code":"NOT_A_MEMBER"}`),
      ),
    ).toBe('sendMessage(ubbbbb…) -> {"code":"NOT_A_MEMBER"}');
    expect(errorMessage(new Error(`${GROUP} and ${ROOM}`))).toBe(
      "cccccc… and rddddd…",
    );
  });

  test("bounds the length and accepts anything thrown", () => {
    expect(errorMessage(new Error("x".repeat(1_000)))).toHaveLength(300);
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(undefined)).toBe("unknown error");
  });
});
