import type { Catalog, FootageMoment } from "./types.js";
import type { ProjectStore } from "./store.js";
import { LAYOUT } from "./paths.js";
import { readJson } from "./store.js";

/**
 * Flatten the research catalog (plus any own media the caller passes) into moments with an incrementing
 * integer `key`. The beats planner refers to moments by key. Own media titles start with "your ".
 */
export function loadFootageMoments(store: ProjectStore, own: Omit<FootageMoment, "key">[] = []): FootageMoment[] {
  const cat = readJson<Catalog | null>(store.path(LAYOUT.catalog), null);
  const out: FootageMoment[] = [];
  let key = 1;
  for (const m of own) out.push({ ...m, key: key++ });
  for (const v of cat?.videos ?? [])
    for (const m of v.moments)
      out.push({ key: key++, videoId: v.id, title: v.title, channel: v.channel, startS: m.startS, endS: m.endS, onScreen: m.onScreen });
  return out;
}
