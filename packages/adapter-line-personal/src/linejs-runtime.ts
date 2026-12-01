import { Client, type TalkMessage } from "@evex-dev/linejs";
import { BaseClient } from "@evex-dev/linejs/base";
import { BaseStorage, type Storage } from "@evex-dev/linejs/storage";
import type { LineRawMessage } from "./normalize.js";
import type {
  LineClientLike,
  LineRuntime,
  LineStoragePort,
} from "./session.js";

/**
 * The only file that touches linejs.
 *
 * Everything else in this package talks to `LineClientLike`, so the library
 * can be replaced or upgraded here without the session, the transport or the
 * tests noticing.
 */
class LineStorageAdapter extends BaseStorage {
  readonly #port: LineStoragePort;

  constructor(port: LineStoragePort) {
    super();
    this.#port = port;
  }

  async set(key: Storage["Key"], value: Storage["Value"]): Promise<void> {
    await this.#port.set(key, value);
  }

  async get(key: Storage["Key"]): Promise<Storage["Value"] | undefined> {
    return (await this.#port.get(key)) as Storage["Value"] | undefined;
  }

  async delete(key: Storage["Key"]): Promise<void> {
    await this.#port.delete(key);
  }

  async clear(): Promise<void> {
    await this.#port.clear();
  }

  async migrate(storage: BaseStorage): Promise<void> {
    // Nothing to migrate: the host store is authoritative from the first run.
    void storage;
  }
}

export function createLinejsRuntime(init: {
  storage: LineStoragePort;
}): LineRuntime {
  const base = new BaseClient({
    // A Windows desktop sub-device. The device class is part of the session,
    // so it must not change for an account that has a stored token.
    device: "DESKTOPWIN",
    storage: new LineStorageAdapter(init.storage),
    // linejs #280: the LEGY `/enc` endpoint answers 404, which breaks the
    // encrypted transport before any LINE protocol work happens.
    legy: { encrypted: false },
  });
  return {
    client: base as unknown as LineClientLike,
    listen({ signal, onMessage }) {
      const client = new Client(base);
      client.on("message", (message: TalkMessage) => {
        const raw = asRawMessage(message);
        if (raw) onMessage(raw);
      });
      client.listen({ talk: true, square: false, signal });
    },
  };
}

/**
 * The raw LINE message behind a `TalkMessage`.
 *
 * linejs decrypts sealed text before emitting, so `raw` already holds the
 * plaintext while keeping the envelope this adapter needs for media.
 */
function asRawMessage(message: TalkMessage): LineRawMessage | null {
  const raw = (message as unknown as { raw?: LineRawMessage }).raw;
  if (!raw?.id || !raw.from || !raw.to) return null;
  raw.id = String(raw.id);
  return raw;
}
