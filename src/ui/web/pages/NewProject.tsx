import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { Chip, Icon, Pill, Title, Toast, navigate, useData } from "../ui.js";

type Tab = "presenter" | "format" | "budget" | "extras";

/** Script composer, after Luma's floating prompt box: one big text field, chips for the choices, a popover for details. */
export function NewProject() {
  const { data: chars } = useData(api.characters, []);
  const { data: settings } = useData(api.settings, []);
  const [script, setScript] = useState("");
  const [title, setTitle] = useState("");
  const [characterId, setCharacterId] = useState<string | null>(null);
  const [aspect, setAspect] = useState<"16:9" | "9:16" | null>(null);
  const [footage, setFootage] = useState(true);
  const [budgetMode, setBudgetMode] = useState<"default" | "perMinute" | "total">("default");
  const [budget, setBudget] = useState("");
  const [maxAvatar, setMaxAvatar] = useState("");
  const [avatarMode, setAvatarMode] = useState<"api" | "manual" | null>(null);
  const [voice, setVoice] = useState<File | null>(null);
  const [productTitle, setProductTitle] = useState("");
  const [productUrl, setProductUrl] = useState("");
  const [tab, setTab] = useState<Tab | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const voiceInput = useRef<HTMLInputElement>(null);
  const textInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (chars?.length && !characterId) setCharacterId(chars[0].id);
  }, [chars, characterId]);
  const defaults = settings?.settings.defaults as { aspect: "16:9" | "9:16"; budgetMode: string; budgetPerMinuteUsd: number; budgetUsd: number; footageSearch: boolean; avatarMode?: "api" | "manual" } | undefined;
  const effAvatarMode = avatarMode ?? defaults?.avatarMode ?? "api";
  const effAspect = aspect ?? defaults?.aspect ?? "16:9";
  const words = script.trim().split(/\s+/).filter(Boolean).length;
  const minutes = words / 150;
  const character = chars?.find((c) => c.id === characterId);

  const defaultBudget = defaults
    ? defaults.budgetMode === "perMinute"
      ? `$${defaults.budgetPerMinuteUsd}/min`
      : `$${defaults.budgetUsd}`
    : "default";
  const budgetLabel = budgetMode === "default" || !budget ? defaultBudget : budgetMode === "perMinute" ? `$${budget}/min` : `$${budget}`;

  async function submit(start: boolean) {
    if (!script.trim()) return setToast("Paste or write the narration first.");
    if (!characterId) return setToast("Create a presenter first.");
    const f = new FormData();
    f.set("script", script);
    if (title.trim()) f.set("title", title.trim());
    f.set("characterId", characterId);
    f.set("aspect", effAspect);
    f.set("footageSearch", String(footage));
    if (budgetMode === "perMinute" && budget) f.set("budgetPerMinuteUsd", budget);
    if (budgetMode === "total" && budget) f.set("budgetUsd", budget);
    if (maxAvatar) f.set("maxAvatarSeconds", maxAvatar);
    if (avatarMode) f.set("avatarMode", avatarMode);
    if (voice) f.set("voice", voice);
    if (productTitle.trim()) {
      f.set("productTitle", productTitle.trim());
      if (productUrl.trim()) f.set("productUrl", productUrl.trim());
    }
    f.set("start", String(start));
    setBusy(true);
    try {
      const { id } = await api.createProject(f);
      navigate(`/p/${id}`);
    } catch (e) {
      setToast((e as Error).message);
      setBusy(false);
    }
  }

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    setScript((await file.text()).trim());
    if (!title) setTitle(file.name.replace(/\.[^.]+$/, ""));
  };

  return (
    <div className="page new">
      <div className="new-hero">
        <Title text="What do you want to make" />
        <p className="muted">Paste the narration. avatarcut voices it, plans the scenes, finds or makes the pictures, and stops for your review before anything expensive.</p>
      </div>

      {chars && !chars.length ? (
        <div className="banner">
          {Icon.person}
          <span>Every video needs a presenter (a portrait and a voice).</span>
          <button className="banner-link" onClick={() => navigate("/characters")}>
            Create one
          </button>
        </div>
      ) : null}

      <div className="compose">
        <input className="compose-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title (optional)" />
        <textarea
          className="compose-text"
          value={script}
          onChange={(e) => setScript(e.target.value)}
          placeholder="What should the presenter say…"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void loadFile(e.dataTransfer.files[0]);
          }}
          autoFocus
        />
        <div className="compose-bar">
          <button className="icon-btn" title="Load a .txt file" onClick={() => textInput.current?.click()}>
            {Icon.attach}
          </button>
          <input ref={textInput} type="file" accept=".txt,.md,text/plain" hidden onChange={(e) => void loadFile(e.target.files?.[0])} />
          <Chip active={tab === "presenter"} onClick={() => setTab(tab === "presenter" ? null : "presenter")}>
            {character?.portrait ? <img className="chip-face" src={character.portrait} alt="" /> : Icon.person}
            {character?.name ?? "Presenter"}
          </Chip>
          <Chip active={tab === "format"} onClick={() => setTab(tab === "format" ? null : "format")}>
            VIDEO · {effAspect}
          </Chip>
          <Chip active={tab === "budget"} onClick={() => setTab(tab === "budget" ? null : "budget")}>
            {Icon.coins} {budgetLabel}
          </Chip>
          <Chip active={tab === "extras"} onClick={() => setTab(tab === "extras" ? null : "extras")}>
            {voice ? Icon.mic : Icon.spark} {voice ? voice.name : "More"}
          </Chip>
          <span className="compose-count">{words ? `${words} words · about ${Math.max(1, Math.round(minutes))} min` : ""}</span>
          <Pill onClick={() => void submit(false)} disabled={busy || !script.trim()}>
            Save draft
          </Pill>
          <button className="send" onClick={() => void submit(true)} disabled={busy || !script.trim() || !characterId} title="Create and start">
            {Icon.up}
          </button>
        </div>

        {tab ? (
          <div className="popover">
            <div className="tabs">
              {(["presenter", "format", "budget", "extras"] as Tab[]).map((t) => (
                <button key={t} className={`tab${tab === t ? " tab-on" : ""}`} onClick={() => setTab(t)}>
                  {t === "extras" ? "voice & product" : t}
                </button>
              ))}
            </div>
            {tab === "presenter" ? (
              <div className="faces">
                {(chars ?? []).map((c) => (
                  <button key={c.id} className={`face${c.id === characterId ? " face-on" : ""}`} onClick={() => setCharacterId(c.id)}>
                    {c.portrait ? <img src={c.portrait} alt="" /> : <span>{c.name[0]}</span>}
                    <div>{c.name}</div>
                  </button>
                ))}
                <button className="face face-add" onClick={() => navigate("/characters")}>
                  <span>{Icon.plus}</span>
                  <div>New</div>
                </button>
              </div>
            ) : null}
            {tab === "format" ? (
              <div className="opts">
                <div className="opt-row">
                  <span>Shape</span>
                  <div className="chips">
                    <Chip active={effAspect === "16:9"} onClick={() => setAspect("16:9")}>
                      16:9 landscape
                    </Chip>
                    <Chip active={effAspect === "9:16"} onClick={() => setAspect("9:16")}>
                      9:16 vertical
                    </Chip>
                  </div>
                </div>
                <div className="opt-row">
                  <span>Real footage</span>
                  <div className="chips">
                    <Chip active={footage} onClick={() => setFootage(true)}>
                      Search YouTube
                    </Chip>
                    <Chip active={!footage} onClick={() => setFootage(false)}>
                      Pictures only
                    </Chip>
                  </div>
                </div>
                {defaults && !defaults.footageSearch ? <p className="muted small">Footage search is off in Settings, so this project will use pictures only.</p> : null}
                <div className="opt-row">
                  <span>Presenter clips</span>
                  <div className="chips">
                    <Chip active={effAvatarMode === "api"} onClick={() => setAvatarMode("api")}>
                      HeyGen API
                    </Chip>
                    <Chip active={effAvatarMode === "manual"} onClick={() => setAvatarMode("manual")}>
                      Manual packs (HeyGen free)
                    </Chip>
                  </div>
                </div>
                {effAvatarMode === "manual" ? (
                  <p className="muted small">After approval you get 1-minute audio packs to make in HeyGen yourself; upload the videos and avatarcut cuts them into the scenes.</p>
                ) : null}
              </div>
            ) : null}
            {tab === "budget" ? (
              <div className="opts">
                <div className="opt-row">
                  <span>Budget</span>
                  <div className="chips">
                    <Chip active={budgetMode === "default"} onClick={() => setBudgetMode("default")}>
                      Default ({defaultBudget})
                    </Chip>
                    <Chip active={budgetMode === "perMinute"} onClick={() => setBudgetMode("perMinute")}>
                      Per minute
                    </Chip>
                    <Chip active={budgetMode === "total"} onClick={() => setBudgetMode("total")}>
                      Total
                    </Chip>
                  </div>
                </div>
                {budgetMode !== "default" ? (
                  <label className="opt-row">
                    <span>{budgetMode === "perMinute" ? "USD per spoken minute" : "USD for the whole video"}</span>
                    <input className="field small-field" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value.replace(/[^\d.]/g, ""))} placeholder="e.g. 1.5" />
                  </label>
                ) : null}
                <label className="opt-row">
                  <span>Presenter on camera, max seconds</span>
                  <input className="field small-field" inputMode="numeric" value={maxAvatar} onChange={(e) => setMaxAvatar(e.target.value.replace(/\D/g, ""))} placeholder="no cap" />
                </label>
                <p className="muted small">The run stops by itself when spending goes 20% (plus $0.50) over the budget.</p>
              </div>
            ) : null}
            {tab === "extras" ? (
              <div className="opts">
                <div className="opt-row">
                  <span>Your own recording</span>
                  <div className="chips">
                    <Chip onClick={() => voiceInput.current?.click()}>
                      {Icon.mic} {voice ? voice.name : "Upload audio"}
                    </Chip>
                    {voice ? <Chip onClick={() => setVoice(null)}>Use text-to-speech</Chip> : null}
                  </div>
                  <input ref={voiceInput} type="file" accept="audio/*" hidden onChange={(e) => setVoice(e.target.files?.[0] ?? null)} />
                </div>
                <label className="opt-row">
                  <span>Product to plug</span>
                  <input className="field" value={productTitle} onChange={(e) => setProductTitle(e.target.value)} placeholder="e.g. The Holiday Color Guide" />
                </label>
                {productTitle ? (
                  <label className="opt-row">
                    <span>Product link</span>
                    <input className="field" value={productUrl} onChange={(e) => setProductUrl(e.target.value)} placeholder="https://…" />
                  </label>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <Toast message={toast} onClose={() => setToast(null)} />
    </div>
  );
}
