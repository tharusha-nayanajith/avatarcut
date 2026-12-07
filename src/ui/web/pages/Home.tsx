import { useEffect } from "react";
import { api, ago, type ProjectSummary } from "../api.js";
import { Empty, Icon, Link, Pill, Title, navigate, useData } from "../ui.js";

const STAGE_LABEL: Record<ProjectSummary["stage"], string> = {
  running: "Working",
  failed: "Stopped",
  review: "Needs review",
  waiting: "Needs HeyGen videos",
  done: "Finished",
  draft: "Draft",
};

/** Board card in the Luma style: gradient ground, fanned thumbnails, big title, small count. */
function Board({ p, i }: { p: ProjectSummary; i: number }) {
  const thumbs = p.thumbs.slice(0, 3);
  return (
    <Link to={`/p/${p.id}`} className={`board board-tone-${i % 4}`}>
      <div className="board-fan">
        {thumbs.length ? (
          thumbs.map((t, k) => <img key={t} src={t} alt="" className={`fan fan-${k}`} loading="lazy" />)
        ) : (
          <div className="fan fan-0 fan-blank">{Icon.film}</div>
        )}
      </div>
      <div className="board-meta">
        <span className={`stage stage-${p.stage}`}>
          {p.stage === "running" ? <span className="pulse" /> : null}
          {STAGE_LABEL[p.stage]}
        </span>
        <Title text={p.title} as="h3" className="board-title" />
        <div className="board-sub">
          {p.scenes ? `${p.scenes} scenes` : "No scenes yet"} · {p.aspect} · {ago(p.updatedAt)}
          {p.character ? ` · ${p.character.name}` : ""}
        </div>
      </div>
    </Link>
  );
}

export function Home() {
  const { data, error, reload } = useData(api.overview, []);
  // Keep stage badges fresh while something is running.
  useEffect(() => {
    if (!data?.running.length) return;
    const t = setInterval(reload, 4000);
    return () => clearInterval(t);
  }, [data?.running.length, reload]);

  const projects = data?.projects ?? [];
  const review = projects.filter((p) => p.stage === "review");
  return (
    <div className="page">
      <header className="page-head">
        <Title text="Your Videos" />
        <div className="head-actions">
          <Pill variant="light" onClick={() => navigate("/new")}>
            {Icon.plus} New video
          </Pill>
        </div>
      </header>
      {error ? <div className="banner banner-bad">{error}</div> : null}
      {review.length ? (
        <div className="banner">
          {Icon.spark}
          <span>
            {review.length === 1 ? `“${review[0].title}” is` : `${review.length} videos are`} waiting for you to check the storyboard.
          </span>
          <Link to={`/p/${review[0].id}`} className="banner-link">
            Review
          </Link>
        </div>
      ) : null}
      {data && !projects.length ? (
        <Empty title="No Videos">
          <p className="muted">Paste a script, pick a presenter, and avatarcut makes the voice, scenes, pictures and the final cut.</p>
          {data.characters.length ? (
            <Pill variant="light" onClick={() => navigate("/new")}>
              {Icon.plus} Start a video
            </Pill>
          ) : (
            <Pill variant="light" onClick={() => navigate("/characters")}>
              {Icon.person} Create a presenter first
            </Pill>
          )}
        </Empty>
      ) : null}
      <div className="boards">
        {projects.map((p, i) => (
          <Board key={p.id} p={p} i={i} />
        ))}
      </div>
      {!data && !error ? <div className="muted center">Loading…</div> : null}
      <button className="fab" onClick={() => navigate("/new")} title="New video">
        {Icon.plus}
      </button>
    </div>
  );
}
