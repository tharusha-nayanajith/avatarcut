// The cut as readable text, for the review gate (`beats/storyboard.txt`).
import type { Beat, CtaSlot } from "../core/types.js";

const clock = (ms: number): string => {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const KIND_LABEL: Record<string, string> = { avatar: "speaker", ai_image: "picture", image_search: "web image", yt_clip: "footage" };

export interface StoryboardInput {
  title: string;
  beats: Beat[];
  slots?: CtaSlot[];
  story?: string | null;
  budgetUsd?: number | null;
  projectedUsd?: number | null;
}

/** Per-scene tags: what the viewer will see besides the base kind. */
function tags(b: Beat): string[] {
  const r = b.sourceRef ?? {};
  const t: string[] = [];
  if (b.avatarLocked) t.push("locked");
  if (b.kind === "avatar" && r.overlay) t.push(r.presenter ? "presenter view" : "split view");
  if (b.kind === "avatar" && r.emphasis) t.push("punch-in");
  if (b.kind === "avatar" && r.gesture) t.push("gesture");
  if (r.animate) t.push("moving");
  if (r.assigned) t.push(`real footage: ${r.assigned.title}`);
  if (r.plug) t.push(`product ${r.plugStyle ?? "card"}`);
  if (r.hookCutaway) t.push("hook cutaway");
  if (r.pace) t.push(r.pace);
  if (r.move && r.move !== "none") t.push(r.move);
  if (r.chapter) t.push(`chapter "${r.chapter}"`);
  if (r.caption) t.push(`caption "${r.caption}"`);
  if (r.review) t.push(`editor: ${r.review.do}`);
  return t;
}

export function storyboardText(i: StoryboardInput): string {
  const L: string[] = [];
  const total = i.beats.length ? i.beats[i.beats.length - 1].endMs : 0;
  const face = i.beats.filter((b) => b.kind === "avatar").reduce((n, b) => n + (b.endMs - b.startMs) / 1000, 0);
  L.push(`Storyboard: ${i.title}`);
  L.push(`${i.beats.length} scenes, ${clock(total)} long, speaker on camera ${Math.round(face)} s`);
  if (i.budgetUsd != null && i.projectedUsd != null) L.push(`Projected cost $${i.projectedUsd.toFixed(2)} of $${i.budgetUsd.toFixed(2)}`);
  if (i.story?.trim()) L.push("", `Story: ${i.story.trim()}`);
  L.push("");
  const slotOf = new Map<string, CtaSlot>();
  for (const s of i.slots ?? []) if (s.beatId) slotOf.set(s.beatId, s);
  for (const b of i.beats) {
    const secs = ((b.endMs - b.startMs) / 1000).toFixed(1);
    const tg = tags(b);
    const slot = slotOf.get(b.id);
    L.push(`${String(b.idx + 1).padStart(3, " ")}. ${clock(b.startMs)}  ${secs.padStart(5, " ")}s  ${(KIND_LABEL[b.kind] ?? b.kind).padEnd(9)}${slot ? ` [${slot.slot} call to action]` : ""}${tg.length ? ` (${tg.join(", ")})` : ""}`);
    if (b.kind !== "avatar") L.push(`       shows: ${b.intent}`);
    else if (b.sourceRef?.overlay?.intent) L.push(`       beside the speaker: ${b.sourceRef.overlay.intent}`);
    L.push(`       says:  "${b.text}"`);
    if (b.sourceRef?.review?.why) L.push(`       why:   ${b.sourceRef.review.why}`);
  }
  return L.join("\n") + "\n";
}
