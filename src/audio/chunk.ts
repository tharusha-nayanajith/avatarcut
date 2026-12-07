// Request chunking and timeouts for speech services (spec 6.9 and 6.10).

/** Timeout for one generation task: clamp(ceil(chars / 900) * 4, 20, 180) minutes, returned in ms. */
export function speechTimeoutMs(chars: number): number {
  const minutes = Math.min(180, Math.max(20, Math.ceil(chars / 900) * 4));
  return minutes * 60_000;
}

const SENTENCE_RE = /[^\n]*?[.!?…]+["'”’)\]»]*(?=\s|$)|[^\n]+/g;

/**
 * Cut `text` into chunks of at most `max` characters. Whole sentences are packed greedily (joined with one
 * space). A sentence longer than `max` is hard-split at the last ", " or "; " past the halfway mark, else at
 * the last space, else at `max`.
 */
export function splitForSpeech(text: string, max: number): string[] {
  const t = text.trim();
  if (!t) return [];
  if (t.length <= max) return [t];
  const sentences = (t.match(SENTENCE_RE) ?? [t]).map((s) => s.trim()).filter(Boolean);
  const chunks: string[] = [];
  let cur = "";
  const flush = () => {
    if (cur) chunks.push(cur);
    cur = "";
  };
  for (const s of sentences) {
    if (s.length > max) {
      flush();
      let rest = s;
      while (rest.length > max) {
        const head = rest.slice(0, max);
        const cut = hardCut(head, max);
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      cur = rest;
      continue;
    }
    if (!cur) cur = s;
    else if (cur.length + 1 + s.length <= max) cur += " " + s;
    else {
      flush();
      cur = s;
    }
  }
  flush();
  return chunks.filter(Boolean);
}

function hardCut(head: string, max: number): number {
  const half = max / 2;
  const comma = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "));
  if (comma > half) return comma + 1; // keep the punctuation, drop the space after it
  const space = head.lastIndexOf(" ");
  if (space > 0) return space;
  return max;
}

export function chunkFileName(base: string, i: number): string {
  return `${base}-${String(i + 1).padStart(3, "0")}.mp3`;
}
