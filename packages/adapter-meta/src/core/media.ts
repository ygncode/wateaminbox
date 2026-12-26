import { type MetaFetch, MetaMediaError, readLimitedBody } from "./graph.js";

/**
 * Hosts Meta serves message media from.
 *
 * A media URL arrives inside a webhook or a Graph response. It is fetched by
 * this server, sometimes with an access token attached, so it is only ever
 * followed to Meta's own hosts over HTTPS. Anything else - an internal
 * address, a look-alike domain, plain HTTP - is refused before a connection
 * is opened.
 */
const META_MEDIA_HOST_SUFFIXES = [
  ".fbcdn.net",
  ".fbsbx.com",
  ".cdninstagram.com",
  ".facebook.com",
  ".instagram.com",
  ".whatsapp.net",
  ".whatsapp.com",
] as const;

const MAX_REDIRECTS = 3;
const MEDIA_TIMEOUT_MS = 30_000;

export function isMetaMediaUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  return META_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export interface MetaMediaDownload {
  data: Uint8Array;
  contentType?: string;
}

/**
 * Download media from a Meta CDN URL.
 *
 * `accessToken` is sent only when given (WhatsApp media URLs require it) and
 * only to a host on the allow-list; redirects are followed by hand so every
 * hop is checked the same way.
 */
export async function downloadMetaMedia(input: {
  url: string;
  accessToken?: string;
  maxBytes: number;
  fetch?: MetaFetch;
}): Promise<MetaMediaDownload> {
  const doFetch = input.fetch ?? ((url, init) => fetch(url, init));
  let current = input.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isMetaMediaUrl(current)) throw new MetaMediaError("invalid");
    let response: Response;
    try {
      response = await doFetch(current, {
        headers: input.accessToken
          ? { authorization: `Bearer ${input.accessToken}` }
          : {},
        redirect: "manual",
        signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
      });
    } catch {
      throw new MetaMediaError("unavailable");
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new MetaMediaError("unavailable");
      try {
        current = new URL(location, current).toString();
      } catch {
        throw new MetaMediaError("invalid");
      }
      continue;
    }
    // Media URLs are short-lived; one that is gone will not come back.
    if (
      response.status === 400 ||
      response.status === 403 ||
      response.status === 404 ||
      response.status === 410
    ) {
      throw new MetaMediaError("invalid");
    }
    if (!response.ok) throw new MetaMediaError("unavailable");
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > input.maxBytes) {
      throw new MetaMediaError("too_large");
    }
    return {
      data: await readLimitedBody(response, input.maxBytes),
      contentType: response.headers.get("content-type") ?? undefined,
    };
  }
  throw new MetaMediaError("unavailable");
}
