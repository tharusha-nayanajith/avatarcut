// Free, offline voice through Windows' built-in speech engine (System.Speech). No key. Word times come from the
// engine's own SpeakProgress events, so no speech-to-text is needed. Sounds robotic; meant for tests and drafts.
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../../core/media.js";
import type { SpeakInput, SpeakResult, VoiceProvider, Word } from "./types.js";

const SCRIPT = String.raw`
param([string]$TextFile, [string]$WavFile, [string]$JsonFile, [string]$Voice, [int]$Rate)
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($Voice) { $s.SelectVoice($Voice) }
$s.Rate = $Rate
$words = New-Object System.Collections.ArrayList
Register-ObjectEvent -InputObject $s -EventName SpeakProgress -SourceIdentifier rsProgress | Out-Null
# The engine reports AudioPosition as if the audio were 16 kHz whatever it writes, so write 16 kHz to keep times exact.
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($WavFile, $fmt)
$text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
$s.Speak($text)
$s.SetOutputToNull()
foreach ($e in Get-Event -SourceIdentifier rsProgress) {
  $a = $e.SourceEventArgs
  [void]$words.Add(@{ t = $a.Text; ms = [int]$a.AudioPosition.TotalMilliseconds; c = $a.CharacterPosition })
}
Unregister-Event -SourceIdentifier rsProgress
$s.Dispose()
ConvertTo-Json -InputObject @($words) -Compress | Set-Content -Path $JsonFile -Encoding UTF8
`;

/** Turn engine word starts into timed words. A word ends where the next starts (minus a small gap), capped by its length. */
export function wordsFromProgress(events: { t: string; ms: number }[], totalMs: number): Word[] {
  const ev = events.filter((e) => e.t && e.t.trim()).sort((a, b) => a.ms - b.ms);
  return ev.map((e, i) => {
    const next = i + 1 < ev.length ? ev[i + 1].ms : totalMs;
    const natural = 120 + e.t.length * 70;
    const endMs = Math.max(e.ms + 60, Math.min(next - 20, e.ms + natural));
    return { text: e.t.trim(), start: e.ms / 1000, end: endMs / 1000, type: "word" as const };
  });
}

/** Map the character's speed (1 = normal) to the engine's -10..10 rate. */
export const rateFor = (speed: number) => Math.max(-10, Math.min(10, Math.round((speed - 1) * 10)));

export const windowsProvider: VoiceProvider = {
  service: "windows",
  async speak(input: SpeakInput): Promise<SpeakResult> {
    if (process.platform !== "win32") throw new Error("the Windows voice only works on Windows");
    const script = join(input.workDir, "speak.ps1");
    const textFile = join(input.workDir, `${input.base}.txt`);
    const wav = join(input.workDir, `${input.base}-001.wav`);
    const json = join(input.workDir, `${input.base}.json`);
    writeFileSync(script, SCRIPT);
    writeFileSync(textFile, input.text);
    const voice = input.voiceId === "default" ? "" : input.voiceId;
    await run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, textFile, wav, json, voice, String(rateFor(input.speed))], { signal: input.signal });
    const raw = readFileSync(json, "utf8").replace(/^﻿/, "").trim();
    const events = (raw ? JSON.parse(raw) : []) as { t: string; ms: number }[];
    const { probeDurationMs } = await import("../../core/media.js");
    const words = wordsFromProgress(Array.isArray(events) ? events : [events], await probeDurationMs(wav));
    input.progress?.(1, 1);
    return {
      parts: [{ file: wav, transcript: [{ text: words.map((w) => w.text).join(" "), words }] }],
      cost: { model: "windows-speech", credits: 0, unit: "chars" },
      speedApplied: true,
    };
  },
};
