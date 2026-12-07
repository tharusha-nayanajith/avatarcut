import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, clock, KIND_LABELS, STEP_LABELS, usd, type AvatarMode, type AvatarPackView, type BeatView, type LogLine, type ProjectDetail, type StepName, type StepView } from "../api.js";
import { Chip, Icon, Pill, Title, Toast, useData } from "../ui.js";

type Filter = "all" | "attention" | BeatView["kind"];
type Panel = "log" | "costs" | "script" | null;

const isAttention = (b: BeatView) => b.status === "needs_attention" || b.status === "failed";
const isWorking = (b: BeatView) => b.status === "pending" || b.status === "queued" || b.status === "running";

function StepStrip({ steps, onRunFrom, busy }: { steps: StepView[]; onRunFrom: (s: StepName) => void; busy: boolean }) {
  return (
    <ol className="steps">
      {steps.map((s) => {
        const pct = s.progressTotal ? Math.round((100 * s.progressDone) / s.progressTotal) : s.status === "done" || s.status === "skipped" ? 100 : 0;
        return (
          <li key={s.name} className={`step step-${s.status}`} title={s.error ?? s.message ?? s.status}>
            <div className="step-top">
              <span className="step-dot">{s.status === "done" ? Icon.check : s.status === "failed" ? "!" : null}</span>
              <span className="step-name">{STEP_LABELS[s.name]}</span>
              {s.progressTotal ? (
                <span className="step-count">
                  {s.progressDone}/{s.progressTotal}
                </span>
              ) : null}
            </div>
            <div className="step-bar">
              <span style={{ width: `${pct}%` }} />
            </div>
            <div className="step-msg">{s.error ?? s.message ?? (s.status === "pending" ? "" : s.status)}</div>
            {!busy ? (
              <button className="step-run" onClick={() => onRunFrom(s.name)} title={`Run again from ${STEP_LABELS[s.name]}`}>
                {Icon.play}
              </button>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function Tile({ b, aspect, onOpen }: { b: BeatView; aspect: string; onOpen: () => void }) {
  const working = isWorking(b) && !b.image && !b.video;
  return (
    <button className={`tile${isAttention(b) ? " tile-attention" : ""}${aspect === "9:16" ? " tile-tall" : ""}`} onClick={onOpen}>
      {b.image ? (
        <img src={b.image} alt="" loading="lazy" />
      ) : b.video ? (
        <video src={b.video} muted preload="metadata" />
      ) : (
        <div className={`tile-blank${working ? " dreaming" : ""}`}>
          {working ? <span>Dreaming…</span> : <span className="tile-intent">{b.intent}</span>}
        </div>
      )}
      <div className="tile-top">
        <span className="tile-no">{b.idx + 1}</span>
        <span className="tile-kind">{KIND_LABELS[b.kind]}</span>
        {b.video ? <span className="tile-kind">{Icon.play}</span> : null}
      </div>
      <div className="tile-bottom">
        <span>{clock(b.startMs)}</span>
        <span>{((b.endMs - b.startMs) / 1000).toFixed(1)} s</span>
      </div>
      {isAttention(b) ? <div className="tile-flag">{b.error ?? "needs attention"}</div> : null}
    </button>
  );
}

/** Full-screen viewer: filmstrip on top, the scene in the middle, pill actions underneath. */
function Viewer({ beats, index, onIndex, onClose }: { beats: BeatView[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const b = beats[index];
  const strip = useRef<HTMLDivElement>(null);
  const [showStill, setShowStill] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight") onIndex(Math.min(beats.length - 1, index + 1));
      if (e.key === "ArrowLeft") onIndex(Math.max(0, index - 1));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [index, beats.length, onIndex, onClose]);
  useEffect(() => {
    strip.current?.querySelector(".strip-on")?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
    setShowStill(false);
  }, [index]);
  if (!b) return null;
  const video = b.video && !showStill ? b.video : null;
  return (
    <div className="viewer" onClick={onClose}>
      <div className="viewer-inner" onClick={(e) => e.stopPropagation()}>
        <div className="strip" ref={strip}>
          {beats.map((x, i) => (
            <button key={x.id} className={`strip-item${i === index ? " strip-on" : ""}${isAttention(x) ? " strip-bad" : ""}`} onClick={() => onIndex(i)}>
              {x.image ? <img src={x.image} alt="" loading="lazy" /> : <span>{x.idx + 1}</span>}
            </button>
          ))}
        </div>
        <div className="viewer-stage">
          <button className="viewer-nav viewer-prev" onClick={() => onIndex(Math.max(0, index - 1))} disabled={index === 0}>
            {Icon.left}
          </button>
          <div className="viewer-media">
            {video ? (
              <video key={video} src={video} controls autoPlay loop />
            ) : b.image ? (
              <img src={b.image} alt={b.intent} />
            ) : (
              <div className="tile-blank dreaming viewer-blank">
                <span>{isWorking(b) ? "Dreaming…" : "No picture yet"}</span>
              </div>
            )}
          </div>
          <button className="viewer-nav viewer-next" onClick={() => onIndex(Math.min(beats.length - 1, index + 1))} disabled={index === beats.length - 1}>
            {Icon.right}
          </button>
        </div>
        <div className="viewer-caption">
          <div className="viewer-quote">“{b.text}”</div>
          <div className="viewer-intent">{b.intent}</div>
          {isAttention(b) ? <div className="viewer-error">{b.error ?? "needs attention"}</div> : null}
          {b.review ? (
            <div className="viewer-review">
              Reviewer: {b.review.do} <span className="muted">({b.review.why})</span>
            </div>
          ) : null}
        </div>
        <div className="viewer-actions">
          <span className="pill pill-ghost static">
            Scene {b.idx + 1} · {KIND_LABELS[b.kind]} · {clock(b.startMs)}–{clock(b.endMs)}
          </span>
          {b.model ? <span className="pill pill-ghost static">{b.model}</span> : null}
          {b.video && b.image ? <Pill onClick={() => setShowStill(!showStill)}>{showStill ? "Show clip" : "Show still"}</Pill> : null}
          {b.source && /^https?:/.test(b.source) ? (
            <a className="pill pill-dark" href={b.source} target="_blank" rel="noreferrer">
              Source
            </a>
          ) : b.source ? (
            <span className="pill pill-ghost static">{b.source}</span>
          ) : null}
          <Pill onClick={onClose}>{Icon.close} Close</Pill>
        </div>
      </div>
    </div>
  );
}

function LogPanel({ log }: { log: LogLine[] }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [log.length]);
  if (!log.length) return <p className="muted">Nothing yet. Logs from runs started here appear live.</p>;
  return (
    <div className="log">
      {log.map((l, i) => (
        <div key={i} className={`log-line${/failed|crashed|stopped/.test(l.line) ? " log-bad" : ""}`}>
          <span className="log-time">{new Date(l.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
          <span className="log-step">{l.step === "ui" ? "·" : STEP_LABELS[l.step]}</span>
          <span>{l.line}</span>
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}

function CostsPanel({ id, money, tick }: { id: string; money: ProjectDetail["money"]; tick: number }) {
  const { data } = useData(() => api.costs(id), [id, tick]);
  return (
    <div>
      <div className="money">
        <div>
          <div className="money-n">{usd(money.spentRunUsd)}</div>
          <div className="muted">this run</div>
        </div>
        <div>
          <div className="money-n">{usd(money.budgetUsd)}</div>
          <div className="muted">budget</div>
        </div>
        <div>
          <div className="money-n">{usd(money.spentTotalUsd)}</div>
          <div className="muted">all time</div>
        </div>
      </div>
      {money.budgetUsd ? (
        <div className="meter">
          <span style={{ width: `${Math.min(100, (100 * money.spentRunUsd) / (money.ceilingUsd ?? money.budgetUsd))}%` }} />
        </div>
      ) : null}
      <table className="costs">
        <tbody>
          {(data?.rows ?? []).map((r) => (
            <tr key={`${r.step} ${r.model}`}>
              <td>{STEP_LABELS[r.step as StepName] ?? r.step}</td>
              <td className="costs-model">{r.model}</td>
              <td className="num">{r.calls}×</td>
              <td className="num">{usd(r.usd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data && !data.rows.length ? <p className="muted">No spending recorded yet.</p> : null}
    </div>
  );
}

/** One avatar pack: its audio to download for HeyGen, and a slot for the video HeyGen made from it. */
function PackRow({ pk, busy, onUpload }: { pk: AvatarPackView; busy: boolean; onUpload: (f: File) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <li className={`pack${pk.clipUrl ? " pack-done" : ""}`}>
      <div className="pack-main">
        <div className="pack-name">
          <strong>{pk.id}</strong>
          <span className="muted small">
            {clock(pk.durationMs)} · {pk.aspect} · scene{pk.scenes.length === 1 ? "" : "s"} {pk.scenes.join(", ")}
          </span>
        </div>
        {pk.preview ? <div className="pack-preview muted small">“{pk.preview}…”</div> : null}
        {pk.audioUrl ? <audio src={pk.audioUrl} controls preload="none" /> : null}
      </div>
      <div className="pack-actions">
        {pk.audioUrl ? (
          <a className="pill pill-dark" href={pk.audioUrl} download={`${pk.id}.mp3`}>
            Download audio
          </a>
        ) : null}
        <input
          ref={input}
          type="file"
          accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) onUpload(f);
          }}
        />
        <Pill variant={pk.clipUrl ? "ghost" : "light"} onClick={() => input.current?.click()} disabled={busy} title="The video HeyGen made from this pack's audio">
          {pk.clipUrl ? "Replace video" : "Upload HeyGen video"}
        </Pill>
        {pk.clipUrl ? <span className="pack-ok">{Icon.check} video in</span> : null}
      </div>
    </li>
  );
}

function AvatarPacks({ packs, waiting, busy, onUpload }: { packs: AvatarPackView[]; waiting: string[]; busy: boolean; onUpload: (pack: string, f: File) => void }) {
  return (
    <section className="card packs">
      <Title text="Presenter Packs" as="h2" />
      <p className="muted small">
        The presenter scenes&apos; narration, cut into packs of up to a minute. Make a HeyGen video from each pack&apos;s audio, then upload it here; avatarcut cuts it
        back into the scenes. {waiting.length ? `Waiting for ${waiting.length} of ${packs.length}.` : "All videos are in."}
      </p>
      <ol className="pack-list">
        {packs.map((pk) => (
          <PackRow key={pk.id} pk={pk} busy={busy} onUpload={(f) => onUpload(pk.id, f)} />
        ))}
      </ol>
    </section>
  );
}

export function ProjectPage({ id }: { id: string }) {
  const { data, error, reload } = useData(() => api.project(id), [id]);
  const [log, setLog] = useState<LogLine[]>([]);
  const [running, setRunning] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [viewer, setViewer] = useState<number | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [video, setVideo] = useState(0);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!data) return;
    setLog(data.log);
    setRunning(data.running);
    // only seed the composer once per project
    setFeedback((f) => f || data.project.reviewFeedback || "");
  }, [data]);

  // Live log and run state over server-sent events.
  useEffect(() => {
    const es = new EventSource(`/api/projects/${id}/events`);
    es.addEventListener("log", (e) => setLog((l) => [...l.slice(-599), JSON.parse((e as MessageEvent).data) as LogLine]));
    es.addEventListener("state", (e) => {
      setRunning((JSON.parse((e as MessageEvent).data) as { running: boolean }).running);
      reload();
      setTick((t) => t + 1);
    });
    return () => es.close();
  }, [id, reload]);

  // Step progress and new pictures are on disk; refresh while a run is going.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(reload, 2500);
    return () => clearInterval(t);
  }, [running, reload]);

  const act = useCallback(
    async (fn: () => Promise<unknown>, after?: () => void) => {
      setBusy(true);
      try {
        await fn();
        after?.();
        reload();
      } catch (e) {
        setToast((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [reload],
  );

  const beats = data?.beats ?? [];
  const shown = useMemo(
    () => beats.filter((b) => (filter === "all" ? true : filter === "attention" ? isAttention(b) : b.kind === filter)),
    [beats, filter],
  );
  const counts = useMemo(() => {
    const c: Record<string, number> = { attention: beats.filter(isAttention).length };
    for (const b of beats) c[b.kind] = (c[b.kind] ?? 0) + 1;
    return c;
  }, [beats]);

  if (error && !data) return <div className="page"><div className="banner banner-bad">{error}</div></div>;
  if (!data) return <div className="page muted center">Loading…</div>;

  const p = data.project;
  const stage = running ? "running" : data.stage;
  const current = data.steps.find((s) => s.status === "running");
  const atReview = stage === "review";
  const manual = data.avatarMode === "manual";
  const setMode = (m: AvatarMode) => act(() => api.patchProject(id, { avatarMode: m }));
  const upload = (pack: string, file: File) =>
    act(
      async () => {
        setToast(`Uploading ${pack}…`);
        const r = await api.uploadAvatarClip(id, pack, file);
        setToast(r.rendering ? "All presenter videos are in. Rendering…" : r.waiting.length ? `${pack} is in. Still waiting for ${r.waiting.join(", ")}.` : `${pack} is in.`);
        if (r.rendering) setPanel("log");
      },
    );
  const finished = data.renders.length > 0;

  const run = (from?: StepName) => act(() => api.run(id, { from }), () => setPanel("log"));
  const replan = () =>
    act(async () => {
      await api.patchProject(id, { reviewFeedback: feedback });
      await api.run(id, { from: "beats" });
    }, () => setPanel("log"));

  return (
    <div className={`page project${panel ? " with-panel" : ""}`}>
      <header className="page-head">
        <div>
          <div className="eyebrow">
            {data.character ? (
              <span className="who">
                {data.character.portrait ? <img src={data.character.portrait} alt="" /> : null}
                {data.character.name}
              </span>
            ) : null}
            <span>{p.aspect}</span>
            {data.durationMs ? <span>{clock(data.durationMs)}</span> : null}
            <span>{beats.length} scenes</span>
            <span className={`stage stage-${stage}`}>
              {stage === "running" ? <span className="pulse" /> : null}
              {stage === "running" ? `Working · ${current ? STEP_LABELS[current.name] : "starting"}` : stage === "review" ? "Needs review" : stage === "waiting" ? "Needs HeyGen videos" : stage === "failed" ? "Stopped" : stage === "done" ? "Finished" : "Draft"}
            </span>
          </div>
          <Title text={p.title} />
        </div>
        <div className="head-actions">
          <Pill variant={panel === "log" ? "light" : "dark"} onClick={() => setPanel(panel === "log" ? null : "log")}>
            {Icon.log} Log
          </Pill>
          <Pill variant={panel === "costs" ? "light" : "dark"} onClick={() => setPanel(panel === "costs" ? null : "costs")}>
            {Icon.coins} {usd(data.money.spentRunUsd)}
          </Pill>
          <Pill variant={panel === "script" ? "light" : "dark"} onClick={() => setPanel(panel === "script" ? null : "script")}>
            Script
          </Pill>
          {running ? (
            <Pill variant="danger" onClick={() => act(() => api.stop(id))} disabled={busy}>
              {Icon.stop} Stop
            </Pill>
          ) : atReview ? (
            <Pill variant="glow" onClick={() => act(() => api.approve(id), () => setPanel("log"))} disabled={busy} title="Approve the storyboard, then make the presenter clips and render">
              {Icon.check} Approve & render
            </Pill>
          ) : (
            <Pill variant="light" onClick={() => run()} disabled={busy}>
              {Icon.play} {stage === "done" ? "Run again" : stage === "failed" ? "Resume" : "Start"}
            </Pill>
          )}
        </div>
      </header>

      {stage === "failed" && data.note ? <div className="banner banner-bad">{data.note}</div> : null}
      {atReview && !running ? (
        <div className="banner">
          {Icon.spark}
          <span>
            The storyboard is ready. Check the scenes{counts.attention ? `, ${counts.attention} need attention` : ""}.{" "}
            {manual
              ? "Approving cuts the presenter scenes' narration into packs for you to make in HeyGen; the render waits for those videos."
              : "Approving starts the paid presenter clips and the render."}
          </span>
          <span className="chips">
            <Chip active={!manual} onClick={() => setMode("api")}>
              HeyGen API
            </Chip>
            <Chip active={manual} onClick={() => setMode("manual")}>
              Manual packs
            </Chip>
          </span>
        </div>
      ) : null}
      {stage === "waiting" && data.note ? (
        <div className="banner">
          {Icon.spark}
          <span>Make a HeyGen video from each pack below and upload it. The render starts once every pack has its video.</span>
        </div>
      ) : null}

      <StepStrip steps={data.steps} onRunFrom={(s) => run(s)} busy={running || busy} />

      {finished ? (
        <section className="final">
          <video key={data.renders[video]?.url} src={data.renders[video]?.url} controls className={p.aspect === "9:16" ? "final-tall" : ""} />
          <div className="final-meta">
            <Title text="Final Cut" as="h2" />
            <div className="chips">
              {data.renders.map((r, i) => (
                <Chip key={r.url} active={i === video} onClick={() => setVideo(i)}>
                  {r.name}
                </Chip>
              ))}
            </div>
            <a className="pill pill-light" href={data.renders[video]?.url} download={data.renders[video]?.name}>
              Download
            </a>
          </div>
        </section>
      ) : null}

      {data.avatarPacks?.packs.length ? <AvatarPacks packs={data.avatarPacks.packs} waiting={data.avatarPacks.waiting} busy={busy || running} onUpload={upload} /> : null}

      {data.story ? <p className="story">{data.story}</p> : null}

      <div className="board-head">
        <Title text="Storyboard" as="h2" />
        <div className="chips">
          <Chip active={filter === "all"} onClick={() => setFilter("all")}>
            All {beats.length}
          </Chip>
          {counts.attention ? (
            <Chip active={filter === "attention"} onClick={() => setFilter("attention")}>
              Needs attention {counts.attention}
            </Chip>
          ) : null}
          {(Object.keys(KIND_LABELS) as BeatView["kind"][]).map((k) =>
            counts[k] ? (
              <Chip key={k} active={filter === k} onClick={() => setFilter(k)}>
                {KIND_LABELS[k]} {counts[k]}
              </Chip>
            ) : null,
          )}
        </div>
      </div>

      {beats.length ? (
        <div className={`grid${p.aspect === "9:16" ? " grid-tall" : ""}`}>
          {shown.map((b) => (
            <Tile key={b.id} b={b} aspect={p.aspect} onOpen={() => setViewer(shown.indexOf(b))} />
          ))}
        </div>
      ) : (
        <div className="grid">
          {Array.from({ length: running ? 8 : 4 }, (_, i) => (
            <div key={i} className="tile">
              <div className={`tile-blank${running ? " dreaming" : ""}`}>{running ? <span>Dreaming…</span> : null}</div>
            </div>
          ))}
        </div>
      )}
      {!beats.length && !running ? <p className="muted center">Scenes appear here once the pipeline plans them. Press Start.</p> : null}

      {beats.length && !running ? (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (feedback.trim()) replan();
          }}
        >
          <input value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="Tell avatarcut what to change in the scenes, then re-plan…" />
          <span className="composer-tag">RE-PLAN · FROM SCENES</span>
          <button type="submit" className="send" disabled={!feedback.trim() || busy} title="Save the note and plan the scenes again (costs money)">
            {Icon.up}
          </button>
        </form>
      ) : null}

      <aside className={`panel${panel ? " panel-open" : ""}`}>
        <div className="panel-head">
          <Title text={panel === "log" ? "Live Log" : panel === "costs" ? "Spend" : "Script"} as="h3" />
          <button className="icon-btn" onClick={() => setPanel(null)}>
            {Icon.close}
          </button>
        </div>
        <div className="panel-body">
          {panel === "log" ? <LogPanel log={log} /> : null}
          {panel === "costs" ? <CostsPanel id={id} money={data.money} tick={tick} /> : null}
          {panel === "script" ? (
            <>
              {p.voiceUrl ? <audio src={p.voiceUrl} controls className="voice" /> : null}
              <p className="script">{p.script}</p>
            </>
          ) : null}
        </div>
      </aside>

      {viewer != null ? <Viewer beats={shown} index={viewer} onIndex={setViewer} onClose={() => setViewer(null)} /> : null}
      <Toast message={toast} onClose={() => setToast(null)} />
    </div>
  );
}
