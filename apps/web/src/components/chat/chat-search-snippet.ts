export interface SnippetSegment {
  text: string;
  match: boolean;
}

/** Characters kept before the first hit, so the match is visible in one line. */
const LEAD = 24;
const MAX_LENGTH = 140;

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function pushSegment(segments: SnippetSegment[], text: string, match: boolean) {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.match === match) last.text += text;
  else segments.push({ text, match });
}

/** Split PostgreSQL's `ts_headline` markup into segments (never rendered as HTML). */
function fromHeadline(headline: string): SnippetSegment[] {
  const segments: SnippetSegment[] = [];
  let match = false;
  for (const part of headline.split(/(<mark>|<\/mark>)/)) {
    if (part === "<mark>") match = true;
    else if (part === "</mark>") match = false;
    else pushSegment(segments, part, match);
  }
  return segments;
}

/**
 * One line of a message with the search hit marked.
 *
 * The server matches by substring in any language, so the literal query is
 * looked for first and the line is cut to start shortly before it - a hit deep
 * in a long message would otherwise be truncated away. A message matched only
 * through English stemming ("refund" finding "refunded") has no literal hit;
 * the server's headline marks those.
 */
export function buildSearchSnippet(
  content: string | null | undefined,
  query: string,
  headline?: string | null,
): SnippetSegment[] {
  const text = collapse(content ?? "");
  const needle = collapse(query);
  if (!text) return [];

  const haystack = text.toLowerCase();
  const lowered = needle.toLowerCase();
  // Case folding can change a string's length (e.g. "İ"); positions are only
  // reusable when it did not.
  const first =
    lowered && haystack.length === text.length ? haystack.indexOf(lowered) : -1;

  if (first === -1) {
    if (headline?.includes("<mark>")) {
      const segments = fromHeadline(collapse(headline));
      if (segments.some((segment) => segment.match)) return segments;
    }
    return [{ text: text.slice(0, MAX_LENGTH), match: false }];
  }

  let start = first > LEAD ? first - LEAD : 0;
  if (start > 0) {
    // Begin on a word where the script has spaces, rather than mid-word.
    const space = text.indexOf(" ", start);
    if (space !== -1 && space < first) start = space + 1;
  }
  const end = Math.min(text.length, start + MAX_LENGTH);
  const segments: SnippetSegment[] = [];
  if (start > 0) pushSegment(segments, "…", false);

  let cursor = start;
  let hit = first;
  while (hit !== -1 && hit < end) {
    pushSegment(segments, text.slice(cursor, hit), false);
    const hitEnd = Math.min(hit + lowered.length, end);
    pushSegment(segments, text.slice(hit, hitEnd), true);
    cursor = hitEnd;
    hit = haystack.indexOf(lowered, cursor);
  }
  pushSegment(segments, text.slice(cursor, end), false);
  if (end < text.length) pushSegment(segments, "…", false);
  return segments;
}
