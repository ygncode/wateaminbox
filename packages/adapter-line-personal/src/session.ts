import type {
  NormalizedAttachment,
  NormalizedChannelEvent,
} from "@wateaminbox/shared";
import { createLinejsRuntime } from "./linejs-runtime.js";
import {
  type LineRawMessage,
  lineChatKind,
  lineChatMid,
  lineHistoryCursor,
  normalizeLineAccountStatus,
  normalizeLineDirectParticipant,
  normalizeLineMessage,
  normalizeLineSyncCheckpoint,
  parseLineHistoryCursor,
  sniffLineImageType,
} from "./normalize.js";

export interface LineSessionTarget {
  companyId: string;
  channelAccountId: string;
}

/**
 * Where one account's LINE session state lives.
 *
 * Every linejs storage key is a single string, number, boolean or record, so
 * the host can keep them in its encrypted credential store unchanged.
 */
export interface LineStoragePort {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface LineLoginPrompt {
  /** Either the QR a phone scans, or the PIN that phone must type. */
  kind: "qr" | "pin";
  value: string;
}

export interface LineMediaInput {
  data: Uint8Array;
  mimeType: string;
  fileName?: string;
}

export type LineLoginResult =
  | { ok: true; mid: string; displayName?: string }
  | { ok: false; code: string; message: string };

export interface LineSessionPorts {
  storage(target: LineSessionTarget): LineStoragePort;
  /** Apply normalized events, in order, for one account. */
  emitEvents(
    target: LineSessionTarget,
    events: readonly NormalizedChannelEvent[],
  ): Promise<void>;
  /** Persist media and answer the reference the inbox reads. */
  storeMedia(
    target: LineSessionTarget,
    media: LineMediaInput,
  ): Promise<{ storageUri: string }>;
  onLoginPrompt(target: LineSessionTarget, prompt: LineLoginPrompt): void;
  onLoginResult(target: LineSessionTarget, result: LineLoginResult): void;
  log?(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    details?: Record<string, unknown>,
  ): void;
}

/** A message box id as LINE pages backwards from it. */
export interface LineMessageBoxCursor {
  deliveredTime: number | bigint;
  messageId: number | bigint;
}

/**
 * The part of the LINE client this session drives.
 *
 * Structural rather than the library's own class so the session can be run
 * against a fake offline: nothing here may be exercised against LINE in a
 * test, and a library upgrade that moves a method fails to compile in one
 * place (`linejs-runtime.ts`) instead of at runtime.
 */
export interface LineClientLike {
  authToken?: string;
  profile?: { mid?: string; displayName?: string } | null;
  on(event: string, listener: (...args: never[]) => void): unknown;
  loginProcess: {
    login(options: { authToken: string } | { qr: true }): Promise<void>;
  };
  talk: {
    sendMessage(options: {
      to: string;
      text?: string;
      contentType?: string;
      contentMetadata?: Record<string, string>;
    }): Promise<{ id: unknown }>;
    getMessageBoxes(request: { messageBoxListRequest: object }): Promise<{
      messageBoxes?: Array<{
        id: string;
        lastDeliveredMessageId?: LineMessageBoxCursor | null;
      }>;
    }>;
    getPreviousMessagesV2WithRequest(request: {
      request: {
        messageBoxId: string;
        endMessageId: LineMessageBoxCursor;
        messagesCount: number;
      };
    }): Promise<unknown>;
    getChats(options: { chatMids: string[] }): Promise<{
      chats?: Array<{ chatMid?: string; chatName?: string } | null>;
    } | null>;
    getContactsV2(options: { mids: string[] }): Promise<{
      contacts?: Record<
        string,
        { contact?: { mid?: string; displayName?: string } } | null
      >;
    } | null>;
  };
  e2ee: { decryptE2EEMessage(message: LineRawMessage): Promise<unknown> };
  obs: {
    uploadMediaByE2EE(options: {
      data: Blob;
      oType: "image";
      to: string;
      filename?: string;
    }): Promise<{ id: unknown }>;
    uploadObjTalk(
      to: string,
      type: "image",
      data: Blob,
      oid?: string,
      filename?: string,
    ): Promise<{ objId: string }>;
    downloadMediaByE2EE(message: LineRawMessage): Promise<{
      type: string;
      name: string;
      arrayBuffer(): Promise<ArrayBuffer>;
    } | null>;
  };
  push: { closeAll(): void };
}

export interface LineRuntime {
  client: LineClientLike;
  /** Start the live stream; `onMessage` receives sent and received messages. */
  listen(options: {
    signal: AbortSignal;
    onMessage(message: LineRawMessage): void;
  }): void;
}

export type LineRuntimeFactory = (init: {
  storage: LineStoragePort;
}) => LineRuntime;

export interface LineSessionOptions {
  runtime?: LineRuntimeFactory;
  sleep?: (ms: number) => Promise<void>;
}

export interface LineBackfillResult {
  chats: number;
  messages: number;
  failedChats: number;
}

export interface LineHistoryPageResult {
  messageCount: number;
  exhausted: boolean;
}

/** Messages per chat fetched at connect, and per older-history request. */
export const LINE_HISTORY_PAGE_SIZE = 50;
/**
 * Chats imported at connect. LINE lists every chat an account has ever had,
 * and each one costs a request, so the import stops at the most recent ones.
 */
export const LINE_BACKFILL_CHAT_LIMIT = 200;

const AUTH_TOKEN_KEY = "authToken";
const NAME_LOOKUP_BATCH = 100;
const SENT_ID_MEMORY = 1_000;
/** Sealed messages this session could not open. */
const UNDECRYPTABLE = Symbol("undecryptable");

type RawWithStatus = LineRawMessage & { [UNDECRYPTABLE]?: boolean };

/**
 * One live LINE account.
 *
 * The adapter owns the unofficial protocol; the host owns the credential
 * store, media storage and the event pipeline. Everything that reaches the
 * host is already a normalized event, so no provider payload crosses this
 * boundary except the media bytes themselves.
 */
export class LineSession {
  readonly #target: LineSessionTarget;
  readonly #ports: LineSessionPorts;
  readonly #storage: LineStoragePort;
  readonly #runtimeFactory: LineRuntimeFactory;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #names = new Map<string, string>();
  readonly #inFlightSends = new Set<Promise<unknown>>();
  readonly #sentIds = new Set<string>();
  #runtime: LineRuntime | null = null;
  #stop: AbortController | null = null;
  #listening = false;
  #loginPromise: Promise<void> | null = null;
  /** Bumped by `stop`, so a login that finishes afterwards is discarded. */
  #generation = 0;

  constructor(
    target: LineSessionTarget,
    ports: LineSessionPorts,
    options: LineSessionOptions = {},
  ) {
    this.#target = target;
    this.#ports = ports;
    this.#storage = ports.storage(target);
    this.#runtimeFactory = options.runtime ?? createLinejsRuntime;
    this.#sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get mid(): string | null {
    return this.#runtime?.client.profile?.mid ?? null;
  }

  get isListening(): boolean {
    return this.#listening;
  }

  /** Whether a stored session exists, so a restart does not need a scan. */
  async hasStoredSession(): Promise<boolean> {
    const token = await this.#storage.get(AUTH_TOKEN_KEY);
    return typeof token === "string" && token.length > 0;
  }

  /**
   * Resume with the stored token and start listening.
   *
   * A restart must not ask the operator to scan again, which is the whole
   * reason the token is kept encrypted at rest.
   */
  async resume(): Promise<void> {
    const token = await this.#storage.get(AUTH_TOKEN_KEY);
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("line_session_missing");
    }
    await this.#login({ authToken: token });
  }

  /**
   * QR login. Resolves once the account is signed in; the QR itself and the
   * PIN step arrive through `onLoginPrompt`.
   */
  async startQrLogin(): Promise<void> {
    await this.#login({ qr: true });
  }

  async stop(): Promise<void> {
    this.#generation += 1;
    const client = this.#runtime?.client;
    this.#stop?.abort();
    this.#stop = null;
    this.#listening = false;
    this.#runtime = null;
    try {
      // Also stops the push reconnect loop, which otherwise keeps the process
      // alive after listening ends.
      client?.push.closeAll();
    } catch {
      // Shutting down: a transport that is already gone is the expected case.
    }
  }

  /** Text to one chat. LINE picks E2EE where the chat requires it. */
  async sendText(
    chatMid: string,
    text: string,
  ): Promise<{ messageId: string }> {
    const client = this.#requireClient();
    return this.#trackSend(async () => {
      const sent = await client.talk.sendMessage({ to: chatMid, text });
      return { messageId: String(sent.id) };
    });
  }

  /**
   * An image to one chat.
   *
   * Sealed media is only defined for 1:1 and group mids; a room takes the
   * plain OBS path.
   */
  async sendImage(
    chatMid: string,
    image: LineMediaInput,
  ): Promise<{ messageId: string }> {
    const client = this.#requireClient();
    const fileName = image.fileName ?? `image.${extensionFor(image.mimeType)}`;
    const blob = new Blob([new Uint8Array(image.data)], {
      type: image.mimeType,
    });
    return this.#trackSend(async () => {
      if (chatMid.startsWith("u") || chatMid.startsWith("c")) {
        const sent = await client.obs.uploadMediaByE2EE({
          data: blob,
          oType: "image",
          to: chatMid,
          filename: fileName,
        });
        return { messageId: String(sent.id) };
      }
      const uploaded = await client.obs.uploadObjTalk(
        chatMid,
        "image",
        blob,
        undefined,
        fileName,
      );
      const sent = await client.talk.sendMessage({
        to: chatMid,
        contentType: "IMAGE",
        contentMetadata: {
          SID: "emi",
          OID: uploaded.objId,
          FILE_SIZE: String(image.data.byteLength),
        },
      });
      return { messageId: String(sent.id) };
    });
  }

  /**
   * Import the recent messages of the most recently active chats.
   *
   * One list request, then exactly one page request per chat, in sequence
   * with a pause between them. A chat that fails is recorded as failed and
   * the import moves on: one unreadable chat must not cost the account its
   * history, and nothing here is retried.
   */
  async backfill(
    options: { chatLimit?: number; count?: number; pauseMs?: number } = {},
  ): Promise<LineBackfillResult> {
    const client = this.#requireClient();
    const count = options.count ?? LINE_HISTORY_PAGE_SIZE;
    const boxes = await client.talk.getMessageBoxes({
      messageBoxListRequest: {},
    });
    const chats = (boxes.messageBoxes ?? [])
      .filter(
        (
          box,
        ): box is {
          id: string;
          lastDeliveredMessageId: LineMessageBoxCursor;
        } => Boolean(lineChatKind(box.id) && box.lastDeliveredMessageId),
      )
      .sort(
        (left, right) =>
          Number(right.lastDeliveredMessageId.deliveredTime) -
          Number(left.lastDeliveredMessageId.deliveredTime),
      )
      .slice(0, options.chatLimit ?? LINE_BACKFILL_CHAT_LIMIT);
    await this.#resolveNames(chats.map((chat) => chat.id));

    const result: LineBackfillResult = {
      chats: chats.length,
      messages: 0,
      failedChats: 0,
    };
    for (const [index, chat] of chats.entries()) {
      if (!this.#runtime) break;
      try {
        const page = await this.#fetchPage(
          chat.id,
          chat.lastDeliveredMessageId,
          count,
        );
        result.messages += (
          await this.#emitHistoryPage(chat.id, page, count)
        ).messageCount;
      } catch (error) {
        result.failedChats += 1;
        this.#log("warn", "LINE chat history import failed", error);
        await this.#emitFailedCheckpoint(chat.id).catch(() => undefined);
      }
      if (index < chats.length - 1) await this.#sleep(options.pauseMs ?? 250);
    }
    return result;
  }

  /**
   * One older page of a chat, ending just before `before`.
   *
   * `requestGeneration` makes the resulting checkpoint unique to the request,
   * so a repeated answer still settles the request that asked for it.
   */
  async loadOlderHistory(
    chatMid: string,
    options: { before: string; count?: number; requestGeneration?: number },
  ): Promise<LineHistoryPageResult> {
    const cursor = parseLineHistoryCursor(options.before);
    if (!cursor) throw new Error("line_history_cursor_invalid");
    const count = options.count ?? LINE_HISTORY_PAGE_SIZE;
    const page = await this.#fetchPage(
      chatMid,
      {
        deliveredTime: cursor.deliveredTime,
        messageId: BigInt(cursor.messageId),
      },
      count,
    );
    return this.#emitHistoryPage(
      chatMid,
      // LINE may answer with the anchor itself; it is already held.
      page.filter((message) => message.id !== cursor.messageId),
      count,
      { requestGeneration: options.requestGeneration, fetched: page.length },
    );
  }

  async #fetchPage(
    chatMid: string,
    end: LineMessageBoxCursor,
    count: number,
  ): Promise<RawWithStatus[]> {
    const client = this.#requireClient();
    const page = await client.talk.getPreviousMessagesV2WithRequest({
      request: {
        messageBoxId: chatMid,
        endMessageId: end,
        messagesCount: count,
      },
    });
    const messages = asMessages(page);
    for (const message of messages) await this.#decrypt(message);
    return messages;
  }

  async #emitHistoryPage(
    chatMid: string,
    page: RawWithStatus[],
    count: number,
    options: { requestGeneration?: number; fetched?: number } = {},
  ): Promise<LineHistoryPageResult> {
    const selfMid = this.#requireSelfMid();
    const messages = page
      .filter((message) => lineChatMid(message, selfMid) === chatMid)
      .sort(
        (left, right) =>
          Number(left.createdTime) - Number(right.createdTime) ||
          left.id.localeCompare(right.id),
      );
    await this.#resolveNames([
      chatMid,
      ...messages.map((message) => message.from),
    ]);
    const context = this.#context(true);
    const events: NormalizedChannelEvent[] = [];
    if (lineChatKind(chatMid) === "direct" && messages.length > 0) {
      events.push(normalizeLineDirectParticipant(chatMid, context));
    }
    for (const message of messages) {
      events.push(
        ...normalizeLineMessage(message, {
          ...context,
          undecryptable: message[UNDECRYPTABLE] === true,
        }),
      );
    }
    const exhausted = (options.fetched ?? page.length) < count;
    const oldest = messages[0];
    events.push(
      normalizeLineSyncCheckpoint(chatMid, context, {
        status: exhausted ? "exhausted" : "available",
        cursor: oldest ? lineHistoryCursor(oldest) : null,
        requestGeneration: options.requestGeneration,
      }),
    );
    await this.#ports.emitEvents(this.#target, events);
    return { messageCount: messages.length, exhausted };
  }

  async #emitFailedCheckpoint(chatMid: string): Promise<void> {
    await this.#ports.emitEvents(this.#target, [
      normalizeLineSyncCheckpoint(chatMid, this.#context(true), {
        status: "failed",
        errorCode: "line_history_fetch_failed",
      }),
    ]);
  }

  async #login(options: { authToken: string } | { qr: true }): Promise<void> {
    if (this.#loginPromise) return this.#loginPromise;
    this.#loginPromise = this.#doLogin(options).finally(() => {
      this.#loginPromise = null;
    });
    return this.#loginPromise;
  }

  async #doLogin(options: { authToken: string } | { qr: true }): Promise<void> {
    const generation = this.#generation;
    const current = () => this.#generation === generation;
    const runtime = this.#runtimeFactory({ storage: this.#storage });
    const client = runtime.client;
    this.#runtime = runtime;
    client.on("update:authtoken", ((token: string) => {
      // A login that completes after the session was stopped must not write
      // a token for an account the host has already given up on.
      if (!current()) return;
      client.authToken = token;
      void this.#storage.set(AUTH_TOKEN_KEY, token).catch((error: unknown) => {
        this.#log("error", "LINE session token could not be stored", error);
      });
    }) as never);
    client.on("qrcall", ((url: string) => {
      if (!current()) {
        this.#log("info", "LINE login QR issued by a superseded attempt");
        return;
      }
      // The URL is single-use and half of it is a secret, so only its arrival
      // is recorded. Without this line a stuck login produces no trace at all.
      this.#log("info", "LINE login QR issued");
      this.#ports.onLoginPrompt(this.#target, { kind: "qr", value: url });
    }) as never);
    client.on("pincall", ((pincode: string) => {
      // Generation-gated like the token write: a PIN from an attempt the host
      // already abandoned must not appear over a freshly issued code. That is
      // safe only because the host keeps a live login alive - see
      // `loginPending` in line-session.service.ts, without which a session
      // mid-scan is reaped as if LINE had ended it.
      if (!current()) {
        this.#log("info", "LINE login PIN arrived for a superseded attempt");
        return;
      }
      this.#log("info", "LINE login PIN requested by the phone");
      this.#ports.onLoginPrompt(this.#target, {
        kind: "pin",
        value: pincode,
      });
    }) as never);
    client.on("log", ((entry: unknown) => {
      // The library reports transport and protocol trouble only through this
      // channel - a long-poll that fails, a request the server refused. Left
      // unforwarded, a login that never reaches the phone is silent. Only the
      // classification and the message are kept: the payload can carry an
      // access token.
      const record = entry as { type?: unknown; data?: { error?: unknown } };
      const type = String(record?.type ?? "");
      if (!/error|login|timeout|obs/i.test(type)) return;
      const data = (record?.data ?? {}) as Record<string, unknown>;
      const error = data.error as unknown;
      // Info, not debug: a stuck login is an operator-facing problem, and the
      // default log level is info. Fields are chosen from what the library
      // logs here - a login method, a poll budget - never a payload.
      this.#log(
        "info",
        `LINE client reported ${type || "an event"}`,
        undefined,
        {
          ...(typeof data.method === "string" ? { method: data.method } : {}),
          ...(typeof data.longPollingMaxCount === "number"
            ? { pollCount: data.longPollingMaxCount }
            : {}),
          ...(typeof data.longPollingIntervalSec === "number"
            ? { pollIntervalSec: data.longPollingIntervalSec }
            : {}),
          ...(error === undefined
            ? {}
            : {
                clientError:
                  typeof error === "string"
                    ? error.slice(0, 200)
                    : error instanceof Error
                      ? error.message.slice(0, 200)
                      : JSON.stringify(error).slice(0, 200),
              }),
        },
      );
    }) as never);
    client.on("end", (() => {
      // LINE signed this device out: revoked from the phone, or the token was
      // rejected. Listening is over whether or not the stream noticed.
      if (!current()) return;
      this.#listening = false;
      void this.#emitAccountStatus("disconnected", "signed_out").catch(
        (error: unknown) => {
          this.#log("warn", "LINE sign-out could not be recorded", error);
        },
      );
    }) as never);

    try {
      await client.loginProcess.login(options);
    } catch (error) {
      if (current()) {
        this.#runtime = null;
        this.#ports.onLoginResult(this.#target, {
          ok: false,
          code: loginErrorCode(error),
          message: errorMessage(error),
        });
      }
      throw error;
    }
    if (!current()) {
      try {
        client.push.closeAll();
      } catch {
        // Already closed by `stop`.
      }
      throw new Error("line_login_cancelled");
    }

    const profile = client.profile;
    if (!profile?.mid) {
      this.#runtime = null;
      this.#ports.onLoginResult(this.#target, {
        ok: false,
        code: "line_profile_unavailable",
        message: "LINE did not return a profile for this account",
      });
      throw new Error("line_profile_unavailable");
    }
    this.#remember(profile.mid, profile.displayName);
    this.#ports.onLoginResult(this.#target, {
      ok: true,
      mid: profile.mid,
      displayName: profile.displayName || undefined,
    });
    this.#listen(runtime);
  }

  #listen(runtime: LineRuntime): void {
    if (this.#listening) return;
    this.#listening = true;
    this.#stop = new AbortController();
    runtime.listen({
      signal: this.#stop.signal,
      onMessage: (message) => {
        // The listener must never reject: one bad message cannot be allowed
        // to take down delivery for every message after it.
        void this.#onMessage(message).catch((error: unknown) => {
          this.#log("warn", "LINE message handling failed", error);
        });
      },
    });
  }

  async #onMessage(raw: RawWithStatus): Promise<void> {
    if (!raw?.id || !raw.from || !raw.to) return;
    const selfMid = this.#requireSelfMid();
    if (raw.from === selfMid && (await this.#isOwnSend(raw.id))) return;
    await this.#decrypt(raw);
    const chatMid = lineChatMid(raw, selfMid);
    if (!chatMid) return;
    await this.#resolveNames([chatMid, raw.from]);

    const context = this.#context(false);
    const events: NormalizedChannelEvent[] = [];
    if (lineChatKind(chatMid) === "direct") {
      events.push(normalizeLineDirectParticipant(chatMid, context));
    }
    const attachment = isImage(raw) ? await this.#storeImage(raw) : undefined;
    events.push(
      ...normalizeLineMessage(raw, {
        ...context,
        attachment,
        undecryptable: raw[UNDECRYPTABLE] === true,
      }),
    );
    await this.#ports.emitEvents(this.#target, events);
  }

  /**
   * Whether a message on the stream is the echo of a send made through this
   * session.
   *
   * LINE reports every sent message back on the stream, usually before the
   * send call has returned its id. The host records its own sends, so an
   * echo applied as a new message would show every reply twice. Waiting for
   * the sends in flight makes the id known before the echo is judged; a
   * message sent from the phone is in neither set and passes through.
   */
  async #isOwnSend(messageId: string): Promise<boolean> {
    if (this.#inFlightSends.size > 0) {
      await Promise.allSettled([...this.#inFlightSends]);
    }
    return this.#sentIds.has(messageId);
  }

  async #trackSend(
    run: () => Promise<{ messageId: string }>,
  ): Promise<{ messageId: string }> {
    const sending = run().then((sent) => {
      this.#sentIds.add(sent.messageId);
      if (this.#sentIds.size > SENT_ID_MEMORY) {
        const oldest = this.#sentIds.values().next().value;
        if (oldest !== undefined) this.#sentIds.delete(oldest);
      }
      return sent;
    });
    const settled = sending.catch(() => undefined);
    this.#inFlightSends.add(settled);
    void settled.finally(() => this.#inFlightSends.delete(settled));
    return sending;
  }

  /**
   * Download and persist a live image before its message row is created, so
   * the row carries a media reference from the first render.
   */
  async #storeImage(raw: LineRawMessage): Promise<NormalizedAttachment> {
    try {
      const client = this.#requireClient();
      const file = await client.obs.downloadMediaByE2EE(raw);
      if (!file) throw new Error("line_media_unavailable");
      const data = new Uint8Array(await file.arrayBuffer());
      const mimeType =
        file.type || sniffLineImageType(data) || "application/octet-stream";
      const stored = await this.#ports.storeMedia(this.#target, {
        data,
        mimeType,
        fileName: file.name || undefined,
      });
      return {
        ordinal: 0,
        kind: "image",
        providerAttachmentId: raw.id,
        status: "available",
        storageUri: stored.storageUri,
        contentType: mimeType,
        byteSize: data.byteLength,
        ...(file.name ? { fileName: file.name } : {}),
      };
    } catch (error) {
      this.#log("warn", "LINE image could not be stored", error);
      return {
        ordinal: 0,
        kind: "image",
        providerAttachmentId: raw.id,
        status: "failed",
        errorCode: "line_media_download_failed",
      };
    }
  }

  /** Decrypt a sealed message in place; keep going when it cannot be opened. */
  async #decrypt(message: RawWithStatus): Promise<void> {
    if (!Array.isArray(message.chunks) || message.chunks.length === 0) return;
    if (message.text) return;
    try {
      await this.#requireClient().e2ee.decryptE2EEMessage(message);
    } catch (error) {
      message[UNDECRYPTABLE] = true;
      this.#log("warn", "LINE sealed message could not be decrypted", error);
    }
  }

  /**
   * Names for people and groups, cached for the session.
   *
   * Batched, so a page of fifty messages costs at most one lookup per kind,
   * and a failure only costs the names: messages are still delivered.
   */
  async #resolveNames(mids: readonly string[]): Promise<void> {
    const selfMid = this.mid;
    const wanted = [...new Set(mids)].filter(
      (mid) => mid && mid !== selfMid && !this.#names.has(mid),
    );
    const client = this.#runtime?.client;
    if (wanted.length === 0 || !client) return;
    const chats = wanted.filter((mid) => lineChatKind(mid) === "group");
    const users = wanted.filter((mid) => lineChatKind(mid) === "direct");
    try {
      for (const batch of batches(chats, NAME_LOOKUP_BATCH)) {
        const response = await client.talk.getChats({ chatMids: batch });
        for (const chat of response?.chats ?? []) {
          if (chat?.chatMid) this.#remember(chat.chatMid, chat.chatName);
        }
      }
      for (const batch of batches(users, NAME_LOOKUP_BATCH)) {
        const response = await client.talk.getContactsV2({ mids: batch });
        for (const entry of Object.values(response?.contacts ?? {})) {
          const contact = entry?.contact;
          if (contact?.mid) this.#remember(contact.mid, contact.displayName);
        }
      }
    } catch (error) {
      this.#log("debug", "LINE name lookup failed", error);
    }
  }

  #remember(mid: string, name: string | undefined | null): void {
    if (name) this.#names.set(mid, name);
  }

  #context(historySync: boolean) {
    return {
      companyId: this.#target.companyId,
      channelAccountId: this.#target.channelAccountId,
      selfMid: this.#requireSelfMid(),
      receivedAt: new Date().toISOString(),
      names: this.#names,
      historySync,
    };
  }

  #requireSelfMid(): string {
    const mid = this.mid;
    if (!mid) throw new Error("line_session_not_ready");
    return mid;
  }

  #requireClient(): LineClientLike {
    const client = this.#runtime?.client;
    if (!client?.authToken || !client.profile?.mid) {
      throw new Error("line_session_not_ready");
    }
    return client;
  }

  async #emitAccountStatus(
    status: "connected" | "disconnected",
    providerStatus?: string,
  ): Promise<void> {
    await this.#ports.emitEvents(this.#target, [
      normalizeLineAccountStatus(
        {
          companyId: this.#target.companyId,
          channelAccountId: this.#target.channelAccountId,
          receivedAt: new Date().toISOString(),
        },
        status,
        providerStatus,
      ),
    ]);
  }

  #log(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    error?: unknown,
    details?: Record<string, unknown>,
  ): void {
    this.#ports.log?.(level, message, {
      companyId: this.#target.companyId,
      channelAccountId: this.#target.channelAccountId,
      ...(error === undefined ? {} : { error: errorMessage(error) }),
      ...details,
    });
  }
}

function isImage(message: LineRawMessage): boolean {
  const type = String(message.contentType ?? "");
  return type === "1" || type === "IMAGE";
}

function asMessages(value: unknown): RawWithStatus[] {
  const list = Array.isArray(value)
    ? value
    : Array.isArray((value as { success?: unknown })?.success)
      ? (value as { success: unknown[] }).success
      : [];
  return list
    .map((entry) => entry as RawWithStatus)
    .filter((entry) => Boolean(entry?.id && entry.from && entry.to))
    .map((entry) => {
      // LINE ids are 64-bit; a client that decodes them as numbers or bigints
      // must not leak that into ids the inbox stores as text.
      entry.id = String(entry.id);
      return entry;
    });
}

function batches<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function loginErrorCode(error: unknown): string {
  const type = (error as { type?: string })?.type;
  if (typeof type === "string" && type) return `line_${type}`;
  const message = errorMessage(error);
  if (/timed out|Timeout/i.test(message)) return "line_login_timeout";
  return "line_login_failed";
}

/**
 * A provider error as one bounded line.
 *
 * linejs puts the server's answer in its error messages, and that answer can
 * name a mid. Mids are identifiers of real people, so they are cut to their
 * first six characters before anything is logged or stored.
 */
export function errorMessage(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? "unknown error");
  return message
    .replace(/\b([ucr][0-9a-f]{5})[0-9a-f]{27}\b/g, "$1…")
    .slice(0, 300);
}

function extensionFor(mimeType: string): string {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    default:
      return "jpg";
  }
}
