import type {
  LineMediaInput,
  LineOutboundTarget,
  LineSessionSender,
  LineTransportPorts,
} from "@wateaminbox/adapter-line-personal";
import { getLineSession } from "../../../services/line-session.service.js";
import { readLineOutboundMedia, resolveLineOutboundContext } from "./ports.js";

/**
 * The host half of a personal LINE send, bound once at composition time.
 *
 * Three things the adapter package must not know about meet here: where a
 * thread's chat mid is stored, where attachment bytes live, and which of this
 * deployment's replicas is actually holding the account's session.
 */
export const lineTransportPorts: LineTransportPorts = {
  resolveOutboundContext: async (target: LineOutboundTarget) => {
    const context = await resolveLineOutboundContext(target);
    return {
      chatMid: context.chatMid,
      accountStatus: context.accountStatus,
    };
  },
  readAttachment: async (
    companyId: string,
    attachment: Record<string, unknown> | undefined,
  ): Promise<LineMediaInput & { contentType: string }> => {
    const media = await readLineOutboundMedia(companyId, attachment);
    return {
      data: media.data,
      mimeType: media.mimeType,
      contentType: media.mimeType,
      ...(media.fileName ? { fileName: media.fileName } : {}),
    };
  },
  getSession: (target: LineOutboundTarget): LineSessionSender | null => {
    const session = getLineSession(target.companyId, target.channelAccountId);
    if (!session) return null;
    return {
      sendText: (chatMid, text) => session.sendText(chatMid, text),
      sendImage: (chatMid, image) => session.sendImage(chatMid, image),
    };
  },
};
