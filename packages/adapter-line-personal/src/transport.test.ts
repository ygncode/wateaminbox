import { describe, expect, test } from "bun:test";
import type {
  ChannelActionIntent,
  OutboundMessageIntent,
} from "@wateaminbox/shared";
import type { LineMediaInput } from "./session";
import {
  classifyLineSendFailure,
  LINE_LOCAL_FAILURE_CODES,
  LineLocalFailureError,
  type LineOutboundTarget,
  type LineSessionSender,
  LineSessionTransport,
  type LineTransportPorts,
} from "./transport";

const PEER = `u${"b".repeat(32)}`;
const GROUP = `c${"c".repeat(32)}`;

function intent(
  normalizedPayload: Record<string, unknown>,
): OutboundMessageIntent {
  return {
    id: "intent-1",
    companyId: "company-1",
    channelAccountId: "account-1",
    conversationId: "conversation-1",
    messageId: "message-1",
    operation: "send",
    idempotencyKey: "key-1",
    requestFingerprint: "fingerprint-1",
    normalizedPayload,
    attemptKey: "intent-1:1",
  };
}

function action(operation: string): ChannelActionIntent {
  return {
    companyId: "company-1",
    channelAccountId: "account-1",
    conversationId: "conversation-1",
    operation,
    idempotencyKey: "key-1",
    payload: { externalMessageId: "1000" },
  };
}

function harness(
  overrides: Partial<LineTransportPorts> & {
    session?: Partial<LineSessionSender> | null;
    chatMid?: string;
  } = {},
) {
  const texts: Array<{ chatMid: string; text: string }> = [];
  const images: Array<{ chatMid: string; image: LineMediaInput }> = [];
  const attachmentReads: Array<{
    companyId: string;
    attachment: Record<string, unknown> | undefined;
  }> = [];
  const contextTargets: LineOutboundTarget[] = [];
  const sessionTargets: LineOutboundTarget[] = [];
  const session: LineSessionSender | null =
    overrides.session === null
      ? null
      : {
          sendText: async (chatMid, text) => {
            texts.push({ chatMid, text });
            return { messageId: "9001" };
          },
          sendImage: async (chatMid, image) => {
            images.push({ chatMid, image });
            return { messageId: "9002" };
          },
          ...overrides.session,
        };
  const ports: LineTransportPorts = {
    resolveOutboundContext:
      overrides.resolveOutboundContext ??
      (async (target) => {
        contextTargets.push(target);
        return { chatMid: overrides.chatMid ?? PEER };
      }),
    readAttachment:
      overrides.readAttachment ??
      (async (companyId, attachment) => {
        attachmentReads.push({ companyId, attachment });
        return {
          data: Uint8Array.of(1, 2, 3),
          mimeType: "application/octet-stream",
          contentType: "image/png",
          fileName: "photo.png",
        };
      }),
    getSession:
      overrides.getSession ??
      ((target) => {
        sessionTargets.push(target);
        return session;
      }),
  };
  return {
    transport: new LineSessionTransport(ports),
    texts,
    images,
    attachmentReads,
    contextTargets,
    sessionTargets,
  };
}

describe("LINE outbound send", () => {
  test("text goes to the chat the conversation mirrors", async () => {
    const h = harness();
    const result = await h.transport.send(
      intent({ messageType: "text", textContent: "on our way" }),
    );
    expect(result).toEqual({
      outcome: "confirmed",
      externalMessageId: "9001",
      // The scope inbound messages use, so a later copy of this message
      // updates the queued row instead of adding a second one.
      externalIdentityScope: `line-chat:${PEER}`,
    });
    expect(h.texts).toEqual([{ chatMid: PEER, text: "on our way" }]);
    expect(h.contextTargets[0]).toMatchObject({
      companyId: "company-1",
      channelAccountId: "account-1",
      conversationId: "conversation-1",
    });
    expect(h.sessionTargets[0]).toMatchObject({
      companyId: "company-1",
      channelAccountId: "account-1",
    });
  });

  test("a payload without a type is text", async () => {
    const h = harness({ chatMid: GROUP });
    const result = await h.transport.send(intent({ textContent: "hello" }));
    expect(result).toMatchObject({
      outcome: "confirmed",
      externalIdentityScope: `line-chat:${GROUP}`,
    });
    expect(h.texts).toEqual([{ chatMid: GROUP, text: "hello" }]);
  });

  test("an image is read from storage and uploaded as bytes", async () => {
    const h = harness();
    const attachment = {
      storageUri: "s3://whatsapp-media/company-1/photo.png",
      contentType: "image/png",
    };
    const result = await h.transport.send(
      intent({ messageType: "image", attachments: [attachment] }),
    );
    expect(result).toEqual({
      outcome: "confirmed",
      externalMessageId: "9002",
      externalIdentityScope: `line-chat:${PEER}`,
    });
    // The company comes from the intent, never from the attachment, so one
    // workspace's reference cannot pull another's media.
    expect(h.attachmentReads).toEqual([{ companyId: "company-1", attachment }]);
    expect(h.images).toHaveLength(1);
    expect(h.images[0]?.chatMid).toBe(PEER);
    expect(h.images[0]?.image.mimeType).toBe("image/png");
    expect(h.images[0]?.image.fileName).toBe("photo.png");
    expect([...h.images[0]!.image.data]).toEqual([1, 2, 3]);
    expect(h.texts).toEqual([]);
  });

  test("an image without media fails for good and sends nothing", async () => {
    const h = harness({
      readAttachment: async () => {
        throw new LineLocalFailureError("line_attachment_missing");
      },
    });
    const result = await h.transport.send(
      intent({ messageType: "image", attachments: [] }),
    );
    expect(result).toEqual({
      outcome: "permanent_failure",
      errorCode: "line_attachment_missing",
    });
    expect(h.images).toEqual([]);
  });

  test("a message type outside v1 is refused without calling LINE", async () => {
    const h = harness();
    for (const messageType of ["video", "audio", "document", "sticker"]) {
      expect(await h.transport.send(intent({ messageType }))).toEqual({
        outcome: "permanent_failure",
        errorCode: "line_message_type_unsupported",
      });
    }
    expect(h.texts).toEqual([]);
    expect(h.images).toEqual([]);
    expect(h.attachmentReads).toEqual([]);
  });

  test("a replica that does not hold the session asks for a retry", async () => {
    // A personal account is signed in once, on one replica. A send that lands
    // elsewhere has not failed at LINE; it belongs to another process.
    const h = harness({ session: null });
    expect(
      await h.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "line_session_not_ready",
      retryAfterMs: 5_000,
    });
  });

  test("a session that is not signed in yet asks for a retry", async () => {
    const h = harness({
      session: {
        sendText: async () => {
          throw new Error("line_session_not_ready");
        },
      },
    });
    expect(
      await h.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "line_session_not_ready",
      retryAfterMs: 5_000,
    });
  });

  test("a conversation that cannot be resolved fails before any session work", async () => {
    let asked = 0;
    const h = harness({
      // The host's ports throw a plain Error carrying the code.
      resolveOutboundContext: async () => {
        throw new Error("line_conversation_unavailable");
      },
      getSession: () => {
        asked += 1;
        return null;
      },
    });
    expect(
      await h.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "line_conversation_unavailable",
    });
    expect(asked).toBe(0);
  });

  test("LINE refusing the request is final", async () => {
    const h = harness({
      session: {
        sendText: async () => {
          throw Object.assign(new Error("Request internal failed"), {
            type: "RequestError",
            data: { code: "NOT_A_MEMBER", reason: "left the group" },
          });
        },
      },
    });
    expect(
      await h.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "line_request_rejected",
    });
  });

  test("a send that broke on the wire is unknown, never retried", async () => {
    // LINE has no send idempotency key. A request that died may have been
    // delivered, and sending it again would post the message twice.
    const h = harness({
      session: {
        sendImage: async () => {
          throw new Error("socket hang up");
        },
      },
    });
    const result = await h.transport.send(
      intent({
        messageType: "image",
        attachments: [{ storageUri: "s3://x/y" }],
      }),
    );
    expect(result).toEqual({
      outcome: "uncertain",
      errorCode: "line_send_outcome_unknown",
    });
    expect(result).not.toHaveProperty("retryAfterMs");
  });
});

describe("LINE send outcome classification", () => {
  test("every local code is final, as an error class or as a bare message", () => {
    for (const code of LINE_LOCAL_FAILURE_CODES) {
      const expected = {
        outcome: "permanent_failure" as const,
        errorCode: code,
      };
      expect(classifyLineSendFailure(new LineLocalFailureError(code))).toEqual(
        expected,
      );
      expect(classifyLineSendFailure(new Error(code))).toEqual(expected);
    }
  });

  test("a missing credential key is a fault to fix, not an unknown outcome", () => {
    // The send certainly never happened; "uncertain" would park it for ever
    // behind the label for "we could not tell".
    expect(
      classifyLineSendFailure(
        new LineLocalFailureError("line_credential_key_unavailable"),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "line_credential_key_unavailable",
    });
  });

  test("a rejection needs LINE's own code, not just an error object", () => {
    const unknown = {
      outcome: "uncertain" as const,
      errorCode: "line_send_outcome_unknown",
    };
    expect(
      classifyLineSendFailure(
        Object.assign(new Error("Request failed"), { data: { code: "" } }),
      ),
    ).toEqual(unknown);
    expect(
      classifyLineSendFailure(
        Object.assign(new Error("Request failed"), { data: { status: 502 } }),
      ),
    ).toEqual(unknown);
  });

  test("anything that is not an error is unknown", () => {
    const unknown = {
      outcome: "uncertain" as const,
      errorCode: "line_send_outcome_unknown",
    };
    expect(classifyLineSendFailure(undefined)).toEqual(unknown);
    expect(classifyLineSendFailure(null)).toEqual(unknown);
    expect(classifyLineSendFailure("line_attachment_missing")).toEqual(unknown);
  });

  test("the error class carries its code", () => {
    const error = new LineLocalFailureError("line_session_missing");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("LineLocalFailureError");
    expect(error.code).toBe("line_session_missing");
    expect(error.message).toBe("line_session_missing");
  });
});

describe("LINE message actions", () => {
  test("deleting, editing and reacting are not offered in v1", async () => {
    const h = harness();
    for (const operation of ["delete", "edit", "reaction"]) {
      expect(await h.transport.perform(action(operation))).toEqual({
        outcome: "unsupported",
        errorCode: "line_action_unsupported",
      });
    }
    expect(h.contextTargets).toEqual([]);
    expect(h.sessionTargets).toEqual([]);
  });
});
