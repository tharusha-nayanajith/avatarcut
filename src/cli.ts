#!/usr/bin/env -S npx tsx
import "dotenv/config";
import { readFileSync, existsSync, copyFileSync, mkdirSync, openSync, closeSync, readdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { STEPS, type StepName, type Aspect, type Character, type VoiceService } from "./core/types.js";
import { ProjectStore, listCharacters, newId, saveCharacter } from "./core/store.js";
import { loadSettings, saveSettings, settingsPath, SettingsSchema } from "./core/settings.js";
import { characterDir, LAYOUT } from "./core/paths.js";
import { checkBudget } from "./core/budget.js";
import { acquireLock, activeLock, ProjectBusyError, RUN_LOG } from "./core/lock.js";
import {
  EXIT, describeResult, findScene, firstUnfinished, importMotionClip, matchPackFiles, projectState,
  runProject, runSpecOptions, setSceneMedia, stopProject, type ProjectState, type RunSpec,
} from "./core/control.js";
import { applyDefaultProduct, clearDefaultProduct, saveDefaultProduct, setProjectProduct, productUrlProblem } from "./core/product.js";

const program = new Command()
  .name("avatarcut")
  .description("Script in, finished video out.")
  .addHelpText("after", `
Exit codes (run, approve, retry, wait, status --json):
  0 done   1 error   2 a step failed   3 waiting for the user (approval, HeyGen videos, or a run they stopped)
  4 a sign-in expired (AWS, HeyGen)   5 over budget   6 the project is already running   7 still running (wait timed out)`);

const parseStep = (s: string): StepName => {
  if (!(STEPS as readonly string[]).includes(s)) throw new Error(`unknown step "${s}". Steps: ${STEPS.join(", ")}`);
  return s as StepName;
};
const json = (v: unknown) => console.log(JSON.stringify(v, null, 2));
const CLI_PATH = fileURLToPath(import.meta.url);

/** Commands that change a project refuse while a run of it is going. */
function notRunning(store: ProjectStore): void {
  const held = activeLock(store);
  if (held) throw new ProjectBusyError(held, store.id);
}

program
  .command("character")
  .description("create a presenter character (portrait + voice)")
  .requiredOption("--name <name>")
  .requiredOption("--portrait <image>", "reference portrait the avatar is made from")
  .option("--niche <text>", "what the channel is about", "")
  .option("--voice-service <service>", "fishaudio | ai33 | genaipro | elevenlabs | xai | windows (free, offline)")
  .option("--voice-id <id>")
  .option("--voice-provider <provider>", "engine inside the service, e.g. elevenlabs for ai33")
  .option("--voice-model <model>")
  .option("--voice-speed <n>", "1 = normal", "1")
  .option("--style <text>", "clothing and look, used in prompts")
  .option("--room <name=image...>", "named backgrounds for avatar scenes")
  .action((o) => {
    const id = newId("c");
    const dir = characterDir(id);
    mkdirSync(dir, { recursive: true });
    const portrait = `portrait${extname(o.portrait).toLowerCase()}`;
    copyFileSync(resolve(o.portrait), join(dir, portrait));
    const rooms = ((o.room as string[] | undefined) ?? []).map((spec, i) => {
      const [name, img] = spec.split("=");
      if (!img) throw new Error(`--room expects name=image, got "${spec}"`);
      const file = `room-${i}${extname(img).toLowerCase()}`;
      copyFileSync(resolve(img), join(dir, file));
      return { id: `r${i}`, name, imagePath: file };
    });
    const c: Character = {
      id,
      name: o.name,
      description: o.niche,
      persona: {},
      styleText: o.style,
      voice: o.voiceId ? { service: (o.voiceService ?? "fishaudio") as VoiceService, id: o.voiceId, provider: o.voiceProvider ?? null, model: o.voiceModel ?? null, speed: Number(o.voiceSpeed) } : null,
      portraitPath: portrait,
      rooms,
      people: [],
    };
    saveCharacter(c);
    console.log(`character ${id} (${c.name}) saved in ${dir}`);
  });

program
  .command("characters")
  .description("list characters")
  .action(() => {
    for (const c of listCharacters()) console.log(`${c.id}  ${c.name}  voice=${c.voice ? `${c.voice.service}:${c.voice.id}` : "none"}  rooms=${c.rooms.length}`);
  });

program
  .command("new")
  .description("create a video project from a script file (gets the default product unless --product is given)")
  .argument("<script>", "text file with the narration")
  .requiredOption("--character <id>")
  .option("--title <title>")
  .option("--aspect <aspect>", "16:9 or 9:16")
  .option("--voice <file>", "use this recording instead of text-to-speech")
  .option("--budget <usd>", "total budget in USD")
  .option("--per-minute <usd>", "budget per spoken minute in USD")
  .option("--max-avatar-seconds <n>", "cap on seconds of the presenter on camera")
  .option("--no-footage-search", "do not search YouTube for real footage")
  .option("--avatar-mode <mode>", "api (the presenter step makes the clips) or manual (1-minute audio packs to make in HeyGen yourself)")
  .option("--product <title>", "the product the plug scenes show (default: the saved default product)")
  .option("--product-url <url>", "its page; drawn as a QR code")
  .option("--product-image <file>", "its picture (book cover, card)")
  .option("--no-product", "no product for this project, even when a default is saved")
  .option("--json", "print the new project as JSON")
  .action((script, o) => {
    const settings = loadSettings();
    listCharacters().find((c) => c.id === o.character) ?? (() => { throw new Error(`no character ${o.character}; run \`avatarcut characters\``); })();
    if (o.avatarMode != null && o.avatarMode !== "api" && o.avatarMode !== "manual") throw new Error("--avatar-mode must be api or manual");
    // commander folds --product <title> and --no-product into one option: a string, true (neither given) or false
    const productTitle = typeof o.product === "string" ? o.product : null;
    const urlProblem = productUrlProblem(o.productUrl);
    if (urlProblem) throw new Error(urlProblem);
    if (o.productImage && !existsSync(resolve(o.productImage))) throw new Error(`no file ${resolve(o.productImage)}`);
    if (!productTitle && (o.productUrl || o.productImage)) throw new Error("--product-url and --product-image need --product <title>");
    const store = ProjectStore.create({
      title: o.title ?? basename(script, extname(script)),
      titleImplicit: !o.title,
      script: readFileSync(script, "utf8").trim(),
      characterId: o.character,
      aspect: (o.aspect ?? settings.defaults.aspect) as Aspect,
      footageSearch: o.footageSearch && settings.defaults.footageSearch,
      textOnScreen: false,
      budgetUsd: o.budget != null ? Number(o.budget) : null,
      budgetPerMinuteUsd: o.perMinute != null ? Number(o.perMinute) : null,
      maxAvatarSeconds: o.maxAvatarSeconds != null ? Math.round(Number(o.maxAvatarSeconds)) : null,
      avatarMode: o.avatarMode ?? null,
      product: null,
      approved: false,
    });
    const product = productTitle
      ? setProjectProduct(store, { title: productTitle, url: o.productUrl ?? null, image: o.productImage ?? null })
      : o.product === false ? null : applyDefaultProduct(store, settings);
    if (o.voice) {
      const rel = `${LAYOUT.audioDir}/upload${extname(o.voice).toLowerCase()}`;
      store.ensureDir(LAYOUT.audioDir);
      copyFileSync(resolve(o.voice), store.path(rel));
      store.updateProject({ voicePath: rel });
    }
    if (o.json) return json({ id: store.id, dir: store.dir, title: store.project().title, product, next: `avatarcut run ${store.id} --detach` });
    console.log(`project ${store.id} created in ${store.dir}`);
    console.log(product
      ? `product: ${product.title}${product.url ? ` (${product.url})` : ""}${product.imagePath ? ", with picture" : ""}`
      : "no product: plug scenes draw nothing (`avatarcut product set --default ...` saves one for every new project)");
    console.log(`next: avatarcut run ${store.id}`);
  });

/** Start a run in a detached child that outlives this process; its output goes to logs/run.log. */
function startDetached(id: string, spec: RunSpec): { id: string; pid: number; log: string } {
  const store = new ProjectStore(id);
  store.project();
  notRunning(store);
  mkdirSync(store.path(LAYOUT.logsDir), { recursive: true });
  const logPath = store.path(RUN_LOG);
  const fd = openSync(logPath, "a");
  const child = spawn(process.execPath, [...process.execArgv, CLI_PATH, "_run-child", id, JSON.stringify(spec)], {
    detached: true,
    stdio: ["ignore", fd, fd],
    windowsHide: true,
    env: process.env,
  });
  closeSync(fd);
  if (!child.pid) throw new Error("could not start the background run");
  // claim the lock for the child now, so a second `run --detach` straight after is refused
  acquireLock(store, { from: spec.from ?? (spec.retry ? "sourcing" : firstUnfinished(store)), to: spec.to ?? null, source: "detached", pid: child.pid });
  child.unref();
  return { id, pid: child.pid, log: logPath };
}

function printDetached(r: { id: string; pid: number; log: string }, asJson: boolean) {
  if (asJson) return json({ ...r, next: `avatarcut wait ${r.id} --timeout 40` });
  console.log(`running in the background (pid ${r.pid}); log: ${r.log}`);
  console.log(`follow it: avatarcut wait ${r.id} --timeout 40   (repeat while it exits with 7)`);
}

/** Run in this process, print the outcome and the next step, and exit with the run's code. */
async function runHere(id: string, spec: RunSpec, source: "cli" | "detached") {
  const ctl = new AbortController();
  const stop = () => {
    console.log("\nstopping...");
    ctl.abort(new Error("cancelled"));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  // a detached child's stdout is logs/run.log, which runProject writes already; don't write each line twice
  const log = source === "detached" ? () => {} : (s: string, l: string) => console.log(`[${s}] ${l}`);
  let r;
  try {
    r = await runProject(id, { ...runSpecOptions(spec), source, signal: ctl.signal, log });
  } catch (e) {
    if (!(e instanceof ProjectBusyError)) throw e;
    console.error(e.message);
    process.exit(EXIT.busy);
  }
  if (source === "cli") {
    console.log(`run ${describeResult(r)}`);
    const st = projectState(id);
    if (st.next.command && st.next.action !== "done") console.log(`next: ${st.next.command}${st.next.needsUser ? " (needs the user)" : ""} - ${st.next.why}`);
  }
  process.exit(r.exitCode);
}

const runOrDetach = (id: string, spec: RunSpec, o: { detach?: boolean; json?: boolean }) =>
  o.detach ? printDetached(startDetached(id, spec), !!o.json) : runHere(id, spec, "cli");

program
  .command("run")
  .description("run the pipeline (stops at the review gate until approved)")
  .argument("<project>")
  .option("--from <step>", "first step", parseStep)
  .option("--to <step>", "last step", parseStep)
  .option("--approve", "skip the review gate (approve automatically)")
  .option("--detach", "run in the background and return at once; follow it with `wait` and `logs`")
  .option("--json", "with --detach: print the pid and log path as JSON")
  .action((id, o) => runOrDetach(id, { from: o.from, to: o.to, approve: !!o.approve }, o));

// the detached child that `--detach` starts; not for direct use
program
  .command("_run-child", { hidden: true })
  .argument("<project>")
  .argument("<spec>")
  .action((id, spec) => runHere(id, JSON.parse(spec) as RunSpec, "detached"));

program
  .command("approve")
  .description("approve the storyboard and run avatar + render")
  .argument("<project>")
  .option("--no-run", "only approve")
  .option("--detach", "run in the background")
  .option("--json", "with --detach: print the pid and log path as JSON")
  .action((id, o) => {
    const store = new ProjectStore(id);
    notRunning(store);
    store.updateProject({ approved: true });
    store.updateStep("review", { status: "done", message: "approved" });
    if (!o.run) return console.log("approved");
    return runOrDetach(id, { from: "avatar" }, o);
  });

program
  .command("retry")
  .description("source some scenes again (picture scenes get new footage, presenter scenes a new side picture); keeps the approval")
  .argument("<project>")
  .option("--scene <n...>", "scene numbers (as in `storyboard`) or ids")
  .option("--failed", "every scene that failed or needs attention")
  .option("--detach", "run in the background")
  .option("--json", "with --detach: print the pid and log path as JSON")
  .action((id, o) => {
    if (!o.scene?.length && !o.failed) throw new Error("say which scenes: --scene 4 7, or --failed");
    const store = new ProjectStore(id);
    if (o.scene) for (const s of o.scene as string[]) findScene(store, s);
    return runOrDetach(id, { retry: o.failed ? "failed" : (o.scene as string[]) }, o);
  });

function printState(st: ProjectState) {
  console.log(`${st.title} (${st.id})  ${st.state}${st.run ? ` - pid ${st.run.pid}, started ${st.run.startedAt.slice(0, 19)}` : ""}`);
  for (const [s, v] of Object.entries(st.steps)) console.log(`  ${s.padEnd(9)} ${v.status.padEnd(9)}${v.progress ? ` ${v.progress}` : ""}  ${v.error ?? v.message ?? ""}`);
  console.log(`  scenes: ${st.scenes}; need attention: ${st.attention.length}`);
  // group by what is wrong, so 50 scenes with one cause read as one line
  const groups = new Map<string, number[]>();
  for (const a of st.attention) {
    const k = `${a.kind} ${a.problem}${a.error ? `: ${a.error.slice(0, 120)}` : ""}`;
    groups.set(k, [...(groups.get(k) ?? []), a.scene]);
  }
  for (const [k, s] of groups) console.log(`    ${k}  (scene${s.length === 1 ? "" : "s"} ${s.slice(0, 12).join(", ")}${s.length > 12 ? `, +${s.length - 12} more` : ""})`);
  if (st.waitingPacks.length) console.log(`  waiting for HeyGen videos: ${st.waitingPacks.join(", ")}`);
  console.log(`  product: ${st.product ? `${st.product.title}${st.product.url ? ` (${st.product.url})` : ""}${st.product.hasImage ? "" : ", no picture"}` : "none"}`);
  console.log(`  spent $${st.spentUsd.toFixed(3)} total; this run $${st.runSpentUsd.toFixed(3)} of ${st.budgetUsd ? `$${st.budgetUsd.toFixed(2)}` : "unlimited"}`);
  if (st.output) console.log(`  video: ${st.output}`);
  console.log(`  next: ${st.next.command ?? st.next.action}${st.next.needsUser ? " (needs the user)" : ""} - ${st.next.why}`);
}

program
  .command("status")
  .description("where a project is, what needs attention and what to do next")
  .argument("[project]")
  .option("--json", "machine-readable; the exit code matches `wait`")
  .action((id, o) => {
    if (!id) {
      const list = ProjectStore.list().map((p) => ({ id: p.id, title: p.title, aspect: p.aspect, approved: !!p.approved, running: !!activeLock(new ProjectStore(p.id)) }));
      if (o.json) return json(list);
      for (const p of list) console.log(`${p.id}  ${p.title}  ${p.aspect}  ${p.approved ? "approved" : ""}${p.running ? "  running" : ""}`);
      return;
    }
    const st = projectState(id);
    if (!o.json) return printState(st);
    json(st);
    process.exitCode = st.exitCode;
  });

/** The run log from byte `from` on. */
function readLogFrom(store: ProjectStore, from: number): { text: string; size: number } {
  const p = store.path(RUN_LOG);
  if (!existsSync(p)) return { text: "", size: 0 };
  const buf = readFileSync(p);
  return { text: buf.subarray(Math.min(from, buf.length)).toString("utf8"), size: buf.length };
}

program
  .command("wait")
  .description("wait up to --timeout seconds for a run to end or need the user, then print new log lines and the state. Exit 7 = still running: call again")
  .argument("<project>")
  .option("--timeout <s>", "seconds to wait", "40")
  .option("--since <byte>", "print the log from this byte offset (logOffset of the last --json output); default: the last 20 lines")
  .option("--json", "print the state as JSON, with the new log lines")
  .action(async (id, o) => {
    const store = new ProjectStore(id);
    store.project();
    const deadline = Date.now() + Math.max(1, Number(o.timeout)) * 1000;
    while (activeLock(store) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
    const st = projectState(id);
    const start = o.since != null ? Number(o.since) : null;
    const log = readLogFrom(store, start ?? 0);
    const lines = log.text.split(/\r?\n/).filter(Boolean);
    const shown = start == null ? lines.slice(-20) : lines;
    if (o.json) json({ ...st, log: shown, logOffset: log.size });
    else {
      for (const l of shown) console.log(l);
      console.log("---");
      const prog = st.stage ? st.steps[st.stage].progress : null;
      console.log(`${st.state}${st.stage ? ` (${st.stage}${prog ? ` ${prog}` : ""})` : ""}: ${st.next.why}`);
      if (st.next.command) console.log(`next: ${st.next.command}${st.next.needsUser ? " (needs the user)" : ""}`);
    }
    process.exitCode = st.exitCode;
  });

program
  .command("logs")
  .description("print the project's run log (every run, from the CLI or the web app)")
  .argument("<project>")
  .option("--tail <n>", "last n lines", "50")
  .option("--follow", "keep printing new lines until the run ends")
  .action(async (id, o) => {
    const store = new ProjectStore(id);
    let { text, size } = readLogFrom(store, 0);
    for (const l of text.split(/\r?\n/).filter(Boolean).slice(-Number(o.tail))) console.log(l);
    if (!o.follow) return;
    while (activeLock(store)) {
      await new Promise((r) => setTimeout(r, 1000));
      const more = readLogFrom(store, size);
      if (more.text) process.stdout.write(more.text);
      size = more.size;
    }
    process.stdout.write(readLogFrom(store, size).text);
  });

program
  .command("stop")
  .description("stop a project's run (CLI, background or web app) and everything it started")
  .argument("<project>")
  .action((id) => {
    const lock = stopProject(new ProjectStore(id));
    console.log(lock ? `stopped the run (pid ${lock.pid}, ${lock.source})` : "nothing is running for this project");
  });

program
  .command("avatar-packs")
  .description("manual avatar mode: list the audio packs to make in HeyGen and which videos are still missing")
  .argument("<project>")
  .option("--mode <mode>", "switch this project to api or manual first")
  .option("--json", "machine-readable, with absolute audio paths")
  .action(async (id, o) => {
    const { packStatus } = await import("./avatar/manual.js");
    const store = new ProjectStore(id);
    if (o.mode != null) {
      if (o.mode !== "api" && o.mode !== "manual") throw new Error("--mode must be api or manual");
      store.updateProject({ avatarMode: o.mode });
      if (!o.json) console.log(`avatar mode: ${o.mode}`);
    }
    const st = packStatus(store, loadSettings());
    if (o.json) {
      return json(st ? {
        waiting: st.waiting,
        packs: st.packs.map((p) => ({ ...p, audio: store.path(p.audio), clip: p.clip ? store.path(p.clip) : null })),
      } : { waiting: [], packs: [] });
    }
    if (!st) {
      console.log("no avatar packs yet. In manual mode (`avatarcut avatar-packs <id> --mode manual`) they are written as soon as the scenes are planned.");
      return;
    }
    for (const p of st.packs) {
      const len = `${(p.durationMs / 1000).toFixed(1)} s`;
      console.log(`${p.id}  ${len.padStart(7)}  ${p.aspect}  scenes ${p.scenes.join(",")}  ${p.clip ? "video in" : "needs a video"}`);
      console.log(`    audio: ${store.path(p.audio)}`);
      if (p.preview) console.log(`    "${p.preview}..."`);
    }
    console.log(st.waiting.length ? `waiting for: ${st.waiting.join(", ")}. Give them all with \`avatarcut avatar-clip-all ${id} <folder>\`, or one with \`avatarcut avatar-clip ${id} <pack> <video>\`` : "every pack has its video");
  });

/** After the HeyGen videos are in: render when every pack has one and the project is approved. */
function afterPacks(id: string, waiting: string[], o: { render?: boolean; detach?: boolean; json?: boolean }) {
  if (waiting.length) return console.log(`still waiting for: ${waiting.join(", ")}`);
  if (!o.render) return console.log(`every pack has its video; render with \`avatarcut run ${id} --from render\``);
  if (!new ProjectStore(id).project().approved) return console.log(`every pack has its video; approve with \`avatarcut approve ${id}\` to render`);
  return runOrDetach(id, { from: "render" }, o);
}

program
  .command("avatar-clip")
  .description("manual avatar mode: give the HeyGen video made from one pack; renders once every pack has its video")
  .argument("<project>")
  .argument("<pack>", "pack id, e.g. pack-01 (or just 1)")
  .argument("<video>", "the video HeyGen made from that pack's audio")
  .option("--no-render", "do not start the render when this was the last video")
  .option("--detach", "render in the background")
  .action(async (id, pack, video, o) => {
    const { importPackClip } = await import("./avatar/manual.js");
    const { getLlm } = await import("./llm/chain.js");
    const store = new ProjectStore(id);
    notRunning(store);
    const settings = loadSettings();
    const packId = /^\d+$/.test(pack) ? `pack-${pack.padStart(2, "0")}` : pack;
    const file = resolve(video);
    if (!existsSync(file)) throw new Error(`no file ${file}`);
    const r = await importPackClip(store, packId, file, { llm: getLlm(settings, { store, step: "avatar" }) });
    console.log(`${r.pack.id}: video in (${((r.pack.clipMs ?? 0) / 1000).toFixed(1)} s)${r.assembled.length ? `; cut ${r.assembled.length} presenter clip${r.assembled.length === 1 ? "" : "s"}` : ""}`);
    return afterPacks(id, r.waiting, o);
  });

program
  .command("avatar-clip-all")
  .description("manual avatar mode: give every HeyGen video in a folder at once, matched to packs by the number in the file name (pack-03.mp4, 3.mp4)")
  .argument("<project>")
  .argument("<folder>")
  .option("--in-order", "files without a pack number go to the waiting packs in name order")
  .option("--dry-run", "only show which file goes to which pack")
  .option("--no-render", "do not start the render when every pack has its video")
  .option("--detach", "render in the background")
  .action(async (id, folder, o) => {
    const { importPackClip, packStatus, CLIP_EXT } = await import("./avatar/manual.js");
    const { getLlm } = await import("./llm/chain.js");
    const store = new ProjectStore(id);
    notRunning(store);
    const settings = loadSettings();
    const st = packStatus(store, settings);
    if (!st) throw new Error("this project has no avatar packs yet; in manual mode they are written once the scenes are planned");
    const dir = resolve(folder);
    const files = readdirSync(dir).filter((f) => CLIP_EXT.includes(extname(f).toLowerCase())).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((f) => join(dir, f));
    if (!files.length) throw new Error(`no videos (${CLIP_EXT.join(", ")}) in ${dir}`);
    const matches = matchPackFiles(files, st.packs.map((p) => p.id));
    if (o.inOrder) {
      const free = st.waiting.filter((w) => !matches.some((m) => m.pack === w));
      for (const m of matches) if (!m.pack && free.length) Object.assign(m, { pack: free.shift()!, why: "order" });
    }
    for (const m of matches) console.log(`${basename(m.file)} -> ${m.pack ?? `skipped (${m.why})`}${m.pack && m.why === "order" ? " (by order)" : ""}${m.pack && !st.waiting.includes(m.pack) ? " (replaces its video)" : ""}`);
    if (o.dryRun) return;
    const llm = getLlm(settings, { store, step: "avatar" });
    let waiting = st.waiting;
    for (const m of matches) {
      if (!m.pack) continue;
      const r = await importPackClip(store, m.pack, m.file, { llm });
      console.log(`${r.pack.id}: video in (${((r.pack.clipMs ?? 0) / 1000).toFixed(1)} s)${r.assembled.length ? `; cut ${r.assembled.length} presenter clips` : ""}`);
      waiting = r.waiting;
    }
    return afterPacks(id, waiting, o);
  });

program
  .command("storyboard")
  .description("print the scene list for review")
  .argument("<project>")
  .option("--json", "machine-readable")
  .action((id, o) => {
    const store = new ProjectStore(id);
    const beats = store.beats();
    if (o.json) {
      return json(beats.map((b) => ({
        scene: b.idx + 1, id: b.id, kind: b.kind, status: b.status, startMs: b.startMs, endMs: b.endMs, intent: b.intent, text: b.text,
        asset: b.assetPath ? store.path(b.assetPath) : null, sourceType: b.sourceType, animated: !!b.sourceRef.animated,
        sidePicture: b.overlayPath ? store.path(b.overlayPath) : null, error: b.error ?? b.sourceRef.sideError ?? null,
      })));
    }
    for (const b of beats) {
      const t = `${Math.floor(b.startMs / 60000)}:${String(Math.floor((b.startMs / 1000) % 60)).padStart(2, "0")}`;
      const len = ((b.endMs - b.startMs) / 1000).toFixed(1);
      console.log(`${String(b.idx + 1).padStart(3)}. ${t} ${len.padStart(5)}s ${b.kind.padEnd(12)} ${b.status.padEnd(15)} ${b.intent.slice(0, 70)}`);
      console.log(`     "${b.text.slice(0, 100)}"${b.assetPath ? `  -> ${b.assetPath}` : ""}`);
    }
  });

program
  .command("costs")
  .description("cost ledger summary")
  .argument("<project>")
  .option("--json", "machine-readable")
  .action((id, o) => {
    const rows = new ProjectStore(id).ledger();
    const by = new Map<string, { step: string; model: string; usd: number; calls: number }>();
    for (const r of rows) {
      const k = `${r.step} ${r.model}`;
      const v = by.get(k) ?? { step: String(r.step), model: r.model, usd: 0, calls: 0 };
      v.usd += r.usd;
      v.calls++;
      by.set(k, v);
    }
    const total = rows.reduce((s, r) => s + r.usd, 0);
    if (o.json) return json({ totalUsd: total, rows: [...by.values()].sort((a, b) => `${a.step} ${a.model}`.localeCompare(`${b.step} ${b.model}`)) });
    for (const [k, v] of [...by].sort()) console.log(`${k.padEnd(60)} ${String(v.calls).padStart(4)} calls  $${v.usd.toFixed(4)}`);
    console.log(`total $${total.toFixed(4)}`);
  });

const sceneCmd = program.command("scene").description("change one scene by hand");
sceneCmd
  .command("set")
  .description("use your own picture or clip for a scene (on a presenter scene: its side picture); the render then runs again")
  .argument("<project>")
  .argument("<scene>", "scene number (as in `storyboard`) or id")
  .requiredOption("--image <file>", "a picture (.png .jpg .webp) or clip (.mp4 .mov .webm)")
  .action(async (id, scene, o) => {
    const store = new ProjectStore(id);
    notRunning(store);
    const b = await setSceneMedia(store, scene, resolve(o.image));
    console.log(`scene ${b.idx + 1}: ${b.kind === "avatar" ? `side picture ${b.overlayPath}` : b.assetPath}. Render again: avatarcut run ${id} --from render`);
  });

const productCmd = program.command("product").alias("cta").description("the product the plug scenes show (title, page for the QR code, picture)");
productCmd
  .command("set")
  .description("set a project's product, or with --default the one every new project gets")
  .argument("[project]")
  .option("--default", "save as the default for new projects")
  .option("--title <title>")
  .option("--url <url>", "the product page; drawn as a QR code")
  .option("--image <file>", "the book card or cover")
  .option("--style <style>", "card, corner or poster")
  .option("--always", "draw the plug even without plug scenes")
  .option("--no-always")
  .action((id, o) => {
    const always = o.always === undefined ? undefined : !!o.always;
    const input = { title: o.title, url: o.url, image: o.image ? resolve(o.image) : undefined, style: o.style, always };
    if (o.default) {
      const p = saveDefaultProduct(input);
      console.log(`default product: ${p.title}${p.url ? ` (${p.url})` : " (no url)"}${p.imagePath ? `, picture ${p.imagePath}` : ", no picture"}`);
      if (!id) return;
    }
    if (!id) throw new Error("give a project id, or --default");
    const store = new ProjectStore(id);
    notRunning(store);
    const p = setProjectProduct(store, input);
    renderStale(store);
    console.log(`${id}: ${p.title}${p.url ? ` (${p.url})` : ""}${p.imagePath ? `, picture ${p.imagePath}` : ""}. Render again to draw it: avatarcut run ${id} --from render`);
  });
productCmd
  .command("show")
  .argument("[project]")
  .option("--json")
  .action((id, o) => {
    const d = loadSettings().defaults.product;
    const p = id ? new ProjectStore(id).project().product ?? null : undefined;
    if (o.json) return json(id ? { project: p, default: d } : { default: d });
    console.log(`default: ${d ? `${d.title}${d.url ? ` (${d.url})` : ""}${d.imagePath ? `, ${d.imagePath}` : ""}` : "none"}`);
    if (id) console.log(`${id}: ${p ? `${p.title}${p.url ? ` (${p.url})` : ""}${p.imagePath ? `, ${p.imagePath}` : ""}` : "none"}`);
  });
productCmd
  .command("clear")
  .argument("[project]")
  .option("--default", "forget the default product")
  .action((id, o) => {
    if (o.default) {
      clearDefaultProduct();
      console.log("default product cleared");
    }
    if (id) {
      const store = new ProjectStore(id);
      notRunning(store);
      store.updateProject({ product: null });
      renderStale(store);
      console.log(`${id}: no product`);
    } else if (!o.default) throw new Error("give a project id, or --default");
  });

function renderStale(store: ProjectStore) {
  if (store.steps().render.status === "done") store.updateStep("render", { status: "pending", message: "the product changed; render again to draw it" });
}

const settingsCmd = program.command("settings").description("show or change settings");
const lambdaCmd = program.command("lambda").description("manage regional Remotion Lambda rendering");
lambdaCmd.command("setup")
  .description("create paid AWS rendering resources")
  .option("--yes", "confirm AWS resource creation")
  .action(async (o) => {
    const { setupLambda } = await import("./render/lambda.js");
    const cfg = await setupLambda(loadSettings().render.lambda, { yes: o.yes, onNote: console.log });
    console.log(`Lambda ready in ${cfg.region}: ${cfg.functionName}, ${cfg.serveUrl}`);
  });
lambdaCmd.command("status")
  .description("list compatible Lambda functions and sites (read-only)")
  .action(async () => {
    const { lambdaStatus } = await import("./render/lambda.js");
    console.log(JSON.stringify(await lambdaStatus(loadSettings().render.lambda), null, 2));
  });
lambdaCmd.command("teardown")
  .description("delete the configured site, function, tracked renders and project uploads")
  .option("--yes", "confirm deletion")
  .action(async (o) => {
    const { teardownLambda } = await import("./render/lambda.js");
    await teardownLambda(loadSettings().render.lambda, { yes: o.yes, onNote: console.log });
  });
settingsCmd
  .command("show")
  .action(() => {
    const s = loadSettings();
    const masked = { ...s, keys: Object.fromEntries(Object.entries(s.keys).map(([k, v]) => [k, v ? `${String(v).slice(0, 4)}...` : v])) };
    console.log(settingsPath());
    console.log(JSON.stringify(masked, null, 2));
  });
settingsCmd
  .command("set")
  .description("set a dotted key, e.g. hosting.provider s3 (values are parsed as JSON when possible)")
  .argument("<key>")
  .argument("<value>")
  .action((key: string, value: string) => {
    const raw = existsSync(settingsPath()) ? JSON.parse(readFileSync(settingsPath(), "utf8")) : SettingsSchema.parse({});
    let v: unknown = value;
    try {
      v = JSON.parse(value);
    } catch {}
    const parts = key.split(".");
    let o = raw;
    for (const p of parts.slice(0, -1)) o = o[p] ??= {};
    o[parts[parts.length - 1]] = v;
    saveSettings(raw);
    console.log(`${key} = ${JSON.stringify(v)}`);
  });
lambdaCmd.command("fetch")
  .description("download a finished Lambda render (e.g. after the CLI was closed mid-render)")
  .argument("[renderId]", "default: the newest tracked render (of --project, if given)")
  .option("--project <id>")
  .option("--out <file>", "where to save it (default: where the render step would have)")
  .action(async (renderId, o) => {
    const { fetchLambdaRender } = await import("./render/lambda.js");
    const r = await fetchLambdaRender(loadSettings().render.lambda, { renderId, projectId: o.project, outFile: o.out ? resolve(o.out) : undefined, onNote: console.log });
    if (o.project) {
      const store = new ProjectStore(o.project);
      if (r.outFile.startsWith(store.dir)) store.updateStep("render", { status: "done", error: null, message: `done: ${store.rel(r.outFile)} (fetched)` });
    }
    console.log(`saved: ${r.outFile}`);
  });

program
  .command("motion")
  .description("animate a still scene with the configured motion provider, or --import a clip you made yourself (e.g. in Muse)")
  .argument("<project>")
  .requiredOption("--beat <scene>", "scene ID or 1-based storyboard number; presenter scenes are excluded")
  .option("--import <clip>", "use this clip instead of generating one (costs nothing)")
  .action(async (id, o) => {
    const store = new ProjectStore(id);
    if (o.import) {
      notRunning(store);
      const b = await importMotionClip(store, o.beat, resolve(o.import), { provider: "muse", note: (t) => console.log(`[motion] ${t}`) });
      return console.log(`scene ${b.idx + 1}: ${store.path(b.assetPath!)} (${((b.sourceRef.clipMs ?? 0) / 1000).toFixed(1)} s). Render again: avatarcut run ${id} --from render`);
    }
    const { animatePicture } = await import("./source/motion.js");
    const { makeHost } = await import("./core/hosting.js");
    const { motionClipSeconds } = await import("./core/openrouter.js");
    const settings = loadSettings();
    const beat = findScene(store, o.beat);
    if (beat.kind === "avatar") throw new Error("The motion command only animates picture scenes. Presenter scenes use HeyGen.");
    if (!beat.assetPath || !/\.(png|jpe?g|webp|gif)$/i.test(beat.assetPath) || !existsSync(store.path(beat.assetPath))) {
      throw new Error("This scene needs an existing still image. Already generated videos are kept.");
    }
    const model = settings.motionProvider === "muse" ? "muse/video" : settings.models.motion;
    const planned = motionClipSeconds(model, (beat.endMs - beat.startMs) / 1000) * settings.prices.motionUsdPerSec;
    const budget = checkBudget(store, settings, planned);
    if (!budget.ok) throw new Error(budget.message!);
    const release = acquireLock(store, { from: "sourcing", to: "sourcing", source: "cli" });
    const ctl = new AbortController();
    const stop = () => ctl.abort(new Error("cancelled"));
    process.once("SIGINT", stop);
    try {
      const ok = await animatePicture({
        store, settings, signal: ctl.signal, host: makeHost(settings), aspect: store.project().aspect,
        note: (line) => console.log(`[motion] ${line}`),
        cost: (row) => store.addCost({ step: "sourcing", ...row, tokensIn: 0, tokensOut: 0, estimated: row.estimated ?? false }),
      }, beat, store.path(beat.assetPath));
      if (!ok) throw new Error("Motion generation failed; the scene still uses its original image.");
      store.updateStep("render", { status: "pending", message: "A picture scene was animated; render again to include it." });
      console.log(`saved: ${store.path(store.beat(beat.id)!.assetPath!)}`);
    } finally {
      process.removeListener("SIGINT", stop);
      release();
    }
  });

program
  .command("doctor")
  .description("check disk space, ffmpeg, Codex, Muse, HeyGen, the AWS sign-in and the default product before a run")
  .option("--json")
  .action(async (o) => {
    const { doctor } = await import("./core/doctor.js");
    const checks = await doctor();
    if (o.json) json(checks);
    else for (const c of checks) console.log(`${c.level === "ok" ? "ok  " : c.level === "warn" ? "warn" : "FAIL"}  ${c.name.padEnd(20)} ${c.detail}${c.fix ? `\n      fix: ${c.fix}` : ""}`);
    if (checks.some((c) => c.level === "fail")) process.exitCode = checks.some((c) => c.level === "fail" && c.name.startsWith("aws")) ? EXIT.login : EXIT.error;
  });

program
  .command("clean")
  .description("list leftover temp files (avatarcut temp folders, half-written files, Muse scratch, Codex picture copies); --yes deletes them")
  .option("--yes", "delete them")
  .option("--json")
  .action(async (o) => {
    const { cleanTargets, removeTargets, fmtGb } = await import("./core/doctor.js");
    const items = cleanTargets();
    const total = items.reduce((s, i) => s + i.bytes, 0);
    if (o.json && !o.yes) return json({ totalBytes: total, items });
    for (const i of items) console.log(`${(i.bytes / 1024 ** 2).toFixed(1).padStart(8)} MB  ${i.why.padEnd(30)} ${i.path}`);
    console.log(`${items.length} items, ${fmtGb(total)}`);
    if (!o.yes) {
      if (items.length) console.log("nothing deleted; run `avatarcut clean --yes` to delete these");
      return;
    }
    const r = removeTargets(items);
    console.log(`deleted ${r.removed} items, freed ${fmtGb(r.bytes)}`);
    for (const e of r.errors) console.log(`  could not delete ${e}`);
  });

program
  .command("heygen-login")
  .description("connect your HeyGen account (opens the browser)")
  .action(async () => {
    const { heygenLogin } = await import("./avatar/heygen.js");
    const info = await heygenLogin();
    console.log(`connected: ${JSON.stringify(info)}`);
  });

program
  .command("heygen-tools")
  .description("list the tools your HeyGen MCP connection offers")
  .action(async () => {
    const { listHeygenTools } = await import("./avatar/heygen.js");
    console.log(JSON.stringify(await listHeygenTools(), null, 2));
  });

program
  .command("ui")
  .description("open the local web app (projects, storyboard, runs, characters, settings)")
  .option("--port <n>", "port on 127.0.0.1", "4178")
  .option("--no-open", "do not open the browser")
  .action(async (o) => {
    const { startServer, UI_DIST } = await import("./ui/server.js");
    const { runs } = await import("./ui/runs.js");
    if (!existsSync(join(UI_DIST, "index.html"))) console.log("The web app is not built yet; run `npm run ui:build` first.");
    const { url } = await startServer(Number(o.port));
    console.log(`avatarcut ui on ${url} (Ctrl+C to stop)`);
    process.once("SIGINT", () => {
      console.log("\nstopping runs...");
      runs.stopAll();
      setTimeout(() => process.exit(0), 1500).unref();
    });
    if (o.open) await (await import("open")).default(url);
  });

program.parseAsync().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(e instanceof ProjectBusyError ? EXIT.busy : EXIT.error);
});
