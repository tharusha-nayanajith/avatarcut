// Timing step (spec 7.1-7.6, 8.x): restore the pristine voice, shape it like an ordinary microphone, re-time the
// words against the final audio when that is clearly better, split long sentences, store the timing, write the
// subtitle file and find the spoken calls to action.
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { StepContext } from "../core/context.js";
import { StepError } from "../core/context.js";
import { LAYOUT } from "../core/paths.js";
import { transcribeFile } from "../core/stt.js";
import type { Timing, TranscriptSegment } from "../core/types.js";
import { plainMic } from "../audio/mic.js";
import { buildSrt, findSpokenCtas, realignTiming, splitLongSentences, timingFromTranscript } from "../audio/timing.js";

/** Below this mean shift the provider's own word times are kept (they are more precise). */
export const RETIME_ONLY_ABOVE_MS = 250;

export async function runTiming(ctx: StepContext): Promise<void> {
  const { store, settings } = ctx;
  if (!store.exists(LAYOUT.transcript)) throw new StepError("No transcript on disk, run the voice step first.");
  let segments: TranscriptSegment[];
  try {
    segments = JSON.parse(readFileSync(store.path(LAYOUT.transcript), "utf8")) as TranscriptSegment[];
  } catch {
    throw new StepError("The transcript file is damaged, run the voice step again.");
  }
  let timing: Timing = timingFromTranscript(segments);
  if (!timing.sentences.length) throw new StepError("The transcript has no words, run the voice step again.");
  if (!store.exists(LAYOUT.voice)) throw new StepError("No voice audio on disk, run the voice step first.");

  // 1. sync-undo leftovers
  rmSync(store.path(`${LAYOUT.audioDir}/before-sync.json`), { force: true });
  rmSync(store.path(`${LAYOUT.audioDir}/voice.before-sync.mp3`), { force: true });

  // 2. restoreVoice: always start from the pristine voice
  const voice = store.path(LAYOUT.voice);
  const raw = store.path(LAYOUT.voiceRaw);
  if (existsSync(raw)) copyFileSync(raw, voice);
  else copyFileSync(voice, raw);

  // 3. ordinary-microphone character (not for the user's own recording)
  const project = store.project();
  const shape = !project.voicePath && (project.plainMic ?? settings.defaults.plainMic) !== false;
  if (shape) {
    try {
      ctx.note("Shaping the voice like an ordinary microphone");
      await plainMic(voice, ctx.signal);
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      ctx.note("Microphone shaping failed, keeping the unprocessed voice");
    }
  }

  // 4. retimeFromFinalVoice
  try {
    ctx.note("Checking word times against the final voice");
    const heard = await transcribeFile(settings, voice, { signal: ctx.signal });
    if (heard.usd > 0) ctx.cost({ model: heard.model, usd: heard.usd, estimated: heard.estimated });
    const r = heard.words.length ? realignTiming(timing, heard.words) : null;
    if (!r) ctx.note("Could not match the final voice closely enough, keeping the original word times");
    else if (r.shiftMeanMs < RETIME_ONLY_ABOVE_MS) ctx.note(`Word times already agree (average shift ${Math.round(r.shiftMeanMs)} ms)`);
    else {
      timing = r.timing;
      ctx.note(`Word times adjusted by ${Math.round(r.shiftMeanMs)} ms on average`);
    }
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.note("Re-timing failed, keeping the original word times");
  }

  // 5-6. phrases, storage and subtitles
  timing = splitLongSentences(timing);
  store.saveTiming({ sentences: timing.sentences, durationMs: timing.durationMs });
  writeFileSync(store.path(LAYOUT.subtitles), buildSrt(timing));
  ctx.note(`${timing.sentences.length} phrases timed`);

  // 7. calls to action
  try {
    const slots = await findSpokenCtas(ctx.llm, timing.sentences, { productTitle: project.product?.title, signal: ctx.signal });
    store.saveCtaSlots(slots);
    const found = slots.map((s) => s.slot);
    const plugged = found.includes("product");
    ctx.note(found.length ? `Calls to action found: ${[...new Set(found)].join(", ")}` : "No spoken calls to action found");
    if (project.product?.title && !plugged && timing.sentences.length >= 3) ctx.note("The product is never plugged in the voice-over");
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    store.saveCtaSlots([]);
    ctx.note("Call-to-action detection failed, continuing without it");
  }
}
