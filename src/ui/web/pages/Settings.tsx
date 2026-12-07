import { useEffect, useState, type ReactNode } from "react";
import { api, type SettingsView } from "../api.js";
import { Chip, Pill, Title, Toast, useData } from "../ui.js";

const KEY_LABELS: Record<string, { label: string; what: string }> = {
  openRouter: { label: "OpenRouter", what: "AI images, motion clips, presenter clips, cheap text and vision models, speech to text" },
  fishAudio: { label: "Fish Audio", what: "voice" },
  ai33: { label: "ai33", what: "voice" },
  genaipro: { label: "GenAIPro", what: "voice" },
  elevenLabs: { label: "ElevenLabs", what: "voice" },
  xai: { label: "xAI", what: "voice" },
  serper: { label: "Serper", what: "web image search" },
  assemblyAi: { label: "AssemblyAI", what: "speech to text (used before OpenRouter when set)" },
};

type Defaults = {
  aspect: "16:9" | "9:16";
  footageSearch: boolean;
  budgetMode: "perMinute" | "total";
  budgetPerMinuteUsd: number;
  budgetUsd: number;
  captions: boolean;
  renderQuality: "1080p" | "720p" | "360p";
  avatarMode: "api" | "manual";
};

type Draft = {
  defaults: Defaults;
  planOrder: "claude" | "codex";
  motionProvider: "openrouter" | "muse";
  render: { engine: "local" | "lambda" };
  hosting: { provider: "none" | "litterbox" | "s3" };
};

function draftOf(v: SettingsView): Draft {
  const s = v.settings;
  return {
    defaults: { avatarMode: "api", ...s.defaults },
    planOrder: s.planOrder,
    motionProvider: s.motionProvider,
    render: { engine: s.render.engine },
    hosting: { provider: s.hosting.provider },
  };
}

function Choice<T extends string | boolean>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="chips">
      {options.map(([v, label]) => (
        <Chip key={String(v)} active={v === value} onClick={() => onChange(v)}>
          {label}
        </Chip>
      ))}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="set-row">
      <div>
        <div className="set-label">{label}</div>
        {hint ? <div className="muted small">{hint}</div> : null}
      </div>
      <div className="set-control">{children}</div>
    </div>
  );
}

function Keys({ view, onSaved, onError }: { view: SettingsView; onSaved: (v: SettingsView) => void; onError: (m: string) => void }) {
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const save = async (keys: Record<string, string | null>) => {
    setBusy(true);
    try {
      onSaved(await api.saveSettings({ keys }));
      setTyped({});
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const pending = Object.fromEntries(Object.entries(typed).filter(([, v]) => v.trim()));
  return (
    <section className="card set-card">
      <Title text="API Keys" as="h2" />
      <p className="muted small">Stored in {view.path}. A key set in the environment wins over the file.</p>
      {Object.entries(view.keys).map(([k, s]) => (
        <Row key={k} label={KEY_LABELS[k]?.label ?? k} hint={KEY_LABELS[k]?.what}>
          <input
            className="field"
            type="password"
            autoComplete="off"
            value={typed[k] ?? ""}
            onChange={(e) => setTyped({ ...typed, [k]: e.target.value })}
            placeholder={s.set ? `${s.hint ?? "set"}${s.fromEnv ? " (from environment)" : ""}` : "not set"}
          />
          {s.set && !s.fromEnv ? (
            <Pill variant="ghost" onClick={() => void save({ [k]: null })} disabled={busy} title="Remove the key from the settings file">
              Remove
            </Pill>
          ) : null}
        </Row>
      ))}
      <div className="form-actions">
        <Pill variant="light" onClick={() => void save(pending)} disabled={busy || !Object.keys(pending).length}>
          Save keys
        </Pill>
      </div>
    </section>
  );
}

export function SettingsPage() {
  const { data, error } = useData(api.settings, []);
  const [view, setView] = useState<SettingsView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (data) {
      setView(data);
      setDraft(draftOf(data));
    }
  }, [data]);

  if (error && !view) return <div className="page"><div className="banner banner-bad">{error}</div></div>;
  if (!view || !draft) return <div className="page muted center">Loading…</div>;

  const d = draft.defaults;
  const setD = (patch: Partial<Defaults>) => setDraft({ ...draft, defaults: { ...d, ...patch } });
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftOf(view));

  const save = async () => {
    setBusy(true);
    try {
      const next = await api.saveSettings({ settings: draft });
      setView(next);
      setDraft(draftOf(next));
      setToast("Saved.");
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page settings">
      <header className="page-head">
        <Title text="Your Settings" />
        <div className="head-actions">
          {dirty ? (
            <Pill variant="ghost" onClick={() => setDraft(draftOf(view))}>
              Discard
            </Pill>
          ) : null}
          <Pill variant="light" onClick={() => void save()} disabled={busy || !dirty}>
            Save changes
          </Pill>
        </div>
      </header>

      <section className="card set-card">
        <Title text="New Videos" as="h2" />
        <Row label="Shape">
          <Choice value={d.aspect} options={[["16:9", "16:9 landscape"], ["9:16", "9:16 vertical"]]} onChange={(aspect) => setD({ aspect })} />
        </Row>
        <Row label="Real footage" hint="Search YouTube for clips that match a scene">
          <Choice value={d.footageSearch} options={[[true, "On"], [false, "Off"]]} onChange={(footageSearch) => setD({ footageSearch })} />
        </Row>
        <Row label="Budget">
          <Choice value={d.budgetMode} options={[["perMinute", "Per minute"], ["total", "Total"]]} onChange={(budgetMode) => setD({ budgetMode })} />
          <input
            className="field small-field"
            inputMode="decimal"
            value={String(d.budgetMode === "perMinute" ? d.budgetPerMinuteUsd : d.budgetUsd)}
            onChange={(e) => {
              const n = Number(e.target.value.replace(/[^\d.]/g, ""));
              if (!Number.isFinite(n)) return;
              setD(d.budgetMode === "perMinute" ? { budgetPerMinuteUsd: n } : { budgetUsd: n });
            }}
          />
          <span className="muted small">{d.budgetMode === "perMinute" ? "USD / min" : "USD"}</span>
        </Row>
        <Row label="Presenter clips" hint="Manual packs: download 1-minute audio packs, make them in HeyGen (free plan), upload the videos">
          <Choice value={d.avatarMode} options={[["api", "HeyGen API"], ["manual", "Manual packs"]]} onChange={(avatarMode) => setD({ avatarMode })} />
        </Row>
        <Row label="Captions">
          <Choice value={d.captions} options={[[true, "On"], [false, "Off"]]} onChange={(captions) => setD({ captions })} />
        </Row>
        <Row label="Render quality">
          <Choice value={d.renderQuality} options={[["1080p", "1080p"], ["720p", "720p"], ["360p", "360p"]]} onChange={(renderQuality) => setD({ renderQuality })} />
        </Row>
      </section>

      <section className="card set-card">
        <Title text="Pipeline" as="h2" />
        <Row label="Planner" hint="Which logged-in CLI plans and writes first">
          <Choice value={draft.planOrder} options={[["claude", "Claude"], ["codex", "Codex"]]} onChange={(planOrder) => setDraft({ ...draft, planOrder })} />
        </Row>
        <Row label="Motion clips" hint="Who animates the AI images in the first 45 s">
          <Choice value={draft.motionProvider} options={[["openrouter", "OpenRouter"], ["muse", "Muse"]]} onChange={(motionProvider) => setDraft({ ...draft, motionProvider })} />
        </Row>
        <Row label="Render on" hint="Lambda needs AWS credentials and a deployed site">
          <Choice value={draft.render.engine} options={[["local", "This computer"], ["lambda", "AWS Lambda"]]} onChange={(engine) => setDraft({ ...draft, render: { engine } })} />
        </Row>
        <Row label="Upload hosting" hint="Where files go when a model needs a public URL">
          <Choice
            value={draft.hosting.provider}
            options={[["none", "None"], ["litterbox", "Litterbox"], ["s3", "S3"]]}
            onChange={(provider) => setDraft({ ...draft, hosting: { provider } })}
          />
        </Row>
        <p className="muted small">Models, prices and the rest stay in {view.path}.</p>
      </section>

      <Keys view={view} onSaved={setView} onError={setToast} />
      <Toast message={toast} onClose={() => setToast(null)} />
    </div>
  );
}
