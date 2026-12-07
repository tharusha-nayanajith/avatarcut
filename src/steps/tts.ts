// Voice step (spec 6.1-6.12): name the video, pick a voice service, add expressive tags, speak with fallback,
// join the chunks, apply speed, obtain word times and write audio/voice.mp3 plus audio/transcript.json.
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { StepContext } from "../core/context.js";
import { StepError } from "../core/context.js";
import { LAYOUT } from "../core/paths.js";
import { writeJson } from "../core/store.js";
import { transcribeFile } from "../core/stt.js";
import type { TranscriptSegment, VoiceRef, VoiceService } from "../core/types.js";
import { normalize } from "../audio/ff.js";
import {
  NAMING_MIN_WORDS,
  TITLE_MAX,
  actsOnTags,
  alignToScript,
  applySpeed,
  cleanTitle,
  isConnected,
  joinParts,
  modelsFor,
  resolveModel,
  scaleSegments,
  segmentFromWords,
  serviceKey,
  speakWithFallback,
  voiceCandidates,
} from "../audio/speech.js";
import { addExpressiveTags, sanitizeScript, stripTags } from "../audio/tags.js";
import { fishCredit, FISH_FREE_MODEL } from "../audio/providers/fishaudio.js";

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** 6.2: give an implicitly titled project a short name. Every failure is ignored. */
async function nameVideo(ctx: StepContext): Promise<void> {
  try {
    const p = ctx.store.project();
    if (!p.titleImplicit || wordCount(p.script) < NAMING_MIN_WORDS) return;
    const { text } = await ctx.llm.text({
      role: "textCheap",
      system: [
        "You name videos from their script.",
        `Reply with the title only: 2 to 5 plain words, in the same language as the script, at most ${TITLE_MAX} characters.`,
        "No quotation marks, no emoji, no hashtags, no trailing punctuation.",
      ].join("\n"),
      prompt: p.script.slice(0, 3000),
      temperature: 0.4,
      timeoutMs: 30_000,
      signal: ctx.signal,
    });
    const title = cleanTitle(text);
    if (title) ctx.store.updateProject({ title, titleImplicit: true });
  } catch {
    // keep the old title
  }
}

function writeTranscript(ctx: StepContext, segments: TranscriptSegment[]): void {
  ctx.store.ensureDir(LAYOUT.audioDir);
  writeJson(ctx.store.path(LAYOUT.transcript), segments);
}

function recordStt(ctx: StepContext, model: string, usd: number, estimated?: boolean): void {
  if (usd > 0) ctx.cost({ model, usd, estimated });
}

/** 6.7: the user brought their own recording. */
async function uploadedVoice(ctx: StepContext): Promise<void> {
  const { store } = ctx;
  const rel = store.project().voicePath!;
  const src = isAbsolute(rel) ? rel : resolve(store.dir, rel);
  const inside = relative(resolve(store.dir), resolve(src));
  if (inside.startsWith("..") || isAbsolute(inside)) throw new StepError("The voice recording must be inside the project folder.");
  if (!existsSync(src)) throw new StepError(`The voice recording was not found: ${rel}`);

  store.ensureDir(LAYOUT.audioDir);
  ctx.note("Converting the recording");
  const out = store.path(LAYOUT.voice);
  const tmp = out + ".tmp.mp3";
  try {
    await normalize(src, tmp, ctx.signal);
  } catch (e) {
    throw new StepError(`Could not read the voice recording: ${e instanceof Error ? e.message : String(e)}`);
  }
  renameSync(tmp, out);
  rmSync(store.path(LAYOUT.voiceRaw), { force: true });

  ctx.note("Listening to the recording");
  let heard;
  try {
    heard = await transcribeFile(ctx.settings, out, { signal: ctx.signal });
  } catch (e) {
    throw new StepError(`Could not transcribe the voice recording: ${e instanceof Error ? e.message : String(e)}`);
  }
  recordStt(ctx, heard.model, heard.usd, heard.estimated);
  if (!heard.words.length) throw new StepError("No speech was heard in the voice recording.");
  writeTranscript(ctx, segmentFromWords(heard.words));
  store.updateProject({ script: heard.text.trim() || heard.words.map((w) => w.text).join(" ") });
}

export async function runTts(ctx: StepContext): Promise<void> {
  const { store, settings } = ctx;
  const project = store.project();

  if (project.voicePath) {
    await uploadedVoice(ctx);
    await nameVideo(ctx);
    return;
  }

  if (!project.script.trim()) throw new StepError("The script is empty, so there is nothing to record.");
  await nameVideo(ctx);

  const character = store.character();
  const voice: VoiceRef | null = character.voice;
  if (!voice?.id) throw new StepError(`${character.name} has no voice yet. Choose a voice for the character first.`);

  const candidates = voiceCandidates(settings.voiceOrder, (s) => isConnected(settings, s), voice);
  if (!candidates.length) throw new StepError(`The voice for ${character.name} is on ${voice.service}, which has no API key. Add the key to the settings.`);

  const plain = sanitizeScript(project.script);
  if (!plain.trim()) throw new StepError("The script has no words left to record after cleaning.");

  // Fish Audio: without a chosen model, use the free engine when the account has no paid credit.
  let fishFree = false;
  if (candidates.includes("fishaudio") && !voice.model) {
    const credit = await fishCredit(serviceKey(settings, "fishaudio")!, ctx.signal);
    fishFree = credit !== null && credit <= 0;
    if (fishFree) ctx.note("No paid Fish Audio credit, using the free engine");
  }

  const wantExpressive = (project.expressiveVoice ?? settings.defaults.expressiveVoice) !== false;
  const first = candidates[0];
  const expressive = wantExpressive && actsOnTags(first, resolveModel(modelsFor(first, voice), voice.model, true), voice);
  const modelFor = (s: VoiceService): string | null => {
    if (s === "fishaudio" && fishFree) return FISH_FREE_MODEL;
    return resolveModel(modelsFor(s, voice), voice.model, expressive);
  };

  let spoken = expressive ? plain : stripTags(plain);
  if (expressive) {
    ctx.note("Adding delivery tags");
    try {
      const persona = [character.persona?.voiceStyle, character.description].filter(Boolean).join(". ");
      const tagged = await addExpressiveTags(ctx.llm, plain, { speaker: character.name, persona, signal: ctx.signal });
      if (tagged.failedPieces) ctx.note(`${tagged.failedPieces} part(s) of the script stayed untagged`);
      spoken = tagged.text;
      ctx.note(`Added ${tagged.tagCount} delivery tag(s)`);
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      ctx.note("Delivery tagging failed, using the plain script");
    }
  }
  store.ensureDir(LAYOUT.audioDir);
  writeFileSync(store.path(LAYOUT.scriptSpoken), spoken);
  store.updateProject({ scriptSpoken: spoken });

  const speed = voice.speed && voice.speed > 0 ? voice.speed : 1;
  const workDir = store.path(`${LAYOUT.audioDir}/speech`);
  ctx.note(`Recording the voice with ${first}`);
  let spoke;
  try {
    spoke = await speakWithFallback({
      candidates,
      voice,
      text: spoken,
      expressive,
      speed,
      base: `voice-${store.id}`,
      workDir,
      modelFor,
      apiKey: (s) => serviceKey(settings, s)!,
      signal: ctx.signal,
      progress: (d, t) => ctx.progress(d, t),
      note: (t) => ctx.note(t),
    });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    throw new StepError(e instanceof Error ? e.message : String(e));
  }

  const { result, service } = spoke;
  const voicePath = store.path(LAYOUT.voice);
  rmSync(store.path(LAYOUT.voiceRaw), { force: true });
  let segments: TranscriptSegment[] | null;
  try {
    segments = await joinParts(result.parts, voicePath, ctx.signal);
    const factor = await applySpeed(voicePath, speed, result.speedApplied, voicePath + ".tempo.mp3", ctx.signal);
    if (segments && factor !== 1) segments = scaleSegments(segments, factor);
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    throw new StepError(`Could not assemble the voice audio: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (!segments) {
    ctx.note("Listening to the voice to find word times");
    let heard;
    try {
      heard = await transcribeFile(settings, voicePath, { signal: ctx.signal });
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      throw new StepError(`Could not get word times for the voice: ${e instanceof Error ? e.message : String(e)}`);
    }
    recordStt(ctx, heard.model, heard.usd, heard.estimated);
    if (!heard.words.length) throw new StepError("The voice came back silent. Try again or pick another voice service.");
    const aligned = alignToScript(stripTags(spoken), heard.words);
    if (aligned) {
      ctx.note(`Matched ${aligned.matched} of ${aligned.total} words to the script`);
      segments = segmentFromWords(aligned.words);
    } else {
      segments = segmentFromWords(heard.words);
    }
  }
  writeTranscript(ctx, segments);
  rmSync(workDir, { recursive: true, force: true });

  ctx.cost({ model: `${service}:voice`, usd: 0, tokensIn: stripTags(spoken).length, credits: result.cost.credits });
  ctx.note(`Voice ready (${service})`);
}
