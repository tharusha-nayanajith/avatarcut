import { useRef, useState } from "react";
import { api, type CharacterView } from "../api.js";
import { Chip, Empty, Icon, Pill, Title, Toast, useData } from "../ui.js";

const SERVICES = ["fishaudio", "ai33", "genaipro", "elevenlabs", "xai", "windows"] as const;

function CharacterCard({ c }: { c: CharacterView }) {
  return (
    <div className="person">
      <div className="person-img">{c.portrait ? <img src={c.portrait} alt="" /> : <span>{c.name[0]}</span>}</div>
      <div className="person-meta">
        <Title text={c.name} as="h3" />
        {c.description ? <p className="muted small">{c.description}</p> : null}
        <div className="chips">
          <span className="chip static">{c.voice ? `${c.voice.service} · ${c.voice.id}` : "no voice"}</span>
          {c.rooms.length ? <span className="chip static">{c.rooms.length} rooms</span> : null}
          <span className="chip static">{c.projects} videos</span>
        </div>
      </div>
    </div>
  );
}

function NewCharacter({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [portrait, setPortrait] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [service, setService] = useState<(typeof SERVICES)[number]>("fishaudio");
  const [rooms, setRooms] = useState<{ name: string; file: File }[]>([]);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const pick = useRef<HTMLInputElement>(null);
  const roomPick = useRef<HTMLInputElement>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (!portrait) return setToast("Add a portrait.");
    f.set("portrait", portrait);
    f.set("voiceService", service);
    for (const r of rooms) {
      f.append("roomName", r.name);
      f.append("roomImage", r.file);
    }
    setBusy(true);
    try {
      await api.createCharacter(f);
      onDone();
    } catch (err) {
      setToast((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <form className="card new-person" onSubmit={submit}>
      <button type="button" className="drop" onClick={() => pick.current?.click()}>
        {preview ? <img src={preview} alt="" /> : <span>{Icon.plus} Portrait</span>}
      </button>
      <input
        ref={pick}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0] ?? null;
          setPortrait(file);
          setPreview(file ? URL.createObjectURL(file) : null);
        }}
      />
      <div className="form">
        <input name="name" className="field" placeholder="Name, e.g. Margaret" required />
        <input name="niche" className="field" placeholder="What the channel is about" />
        <input name="style" className="field" placeholder="Clothing and look, e.g. cream knit sweater, small gold earrings" />
        <div className="opt-row">
          <span>Voice</span>
          <div className="chips">
            {SERVICES.map((s) => (
              <Chip key={s} active={service === s} onClick={() => setService(s)}>
                {s}
              </Chip>
            ))}
          </div>
        </div>
        <div className="row2">
          <input name="voiceId" className="field" placeholder={service === "windows" ? "Voice name, e.g. Microsoft Zira Desktop" : "Voice ID"} />
          <input name="voiceSpeed" className="field small-field" placeholder="speed 1" inputMode="decimal" />
        </div>
        {service === "ai33" || service === "genaipro" ? (
          <div className="row2">
            <input name="voiceProvider" className="field" placeholder="Engine inside the service, e.g. elevenlabs" />
            <input name="voiceModel" className="field" placeholder="Model (optional)" />
          </div>
        ) : null}
        <div className="opt-row">
          <span>Rooms</span>
          <div className="chips">
            {rooms.map((r, i) => (
              <Chip key={i} onClick={() => setRooms(rooms.filter((_, k) => k !== i))}>
                {r.name} {Icon.close}
              </Chip>
            ))}
            <Chip onClick={() => roomPick.current?.click()}>{Icon.plus} Background</Chip>
          </div>
          <input
            ref={roomPick}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) setRooms([...rooms, { name: file.name.replace(/\.[^.]+$/, ""), file }]);
              e.target.value = "";
            }}
          />
        </div>
        <div className="form-actions">
          <Pill onClick={onCancel}>Cancel</Pill>
          <Pill variant="light" type="submit" disabled={busy}>
            {Icon.check} Save presenter
          </Pill>
        </div>
      </div>
      <Toast message={toast} onClose={() => setToast(null)} />
    </form>
  );
}

export function Characters() {
  const { data, reload } = useData(api.characters, []);
  const [adding, setAdding] = useState(false);
  return (
    <div className="page">
      <header className="page-head">
        <Title text="Your Presenters" />
        <div className="head-actions">
          {!adding ? (
            <Pill variant="light" onClick={() => setAdding(true)}>
              {Icon.plus} New presenter
            </Pill>
          ) : null}
        </div>
      </header>
      {adding ? (
        <NewCharacter
          onCancel={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            reload();
          }}
        />
      ) : null}
      {data && !data.length && !adding ? (
        <Empty title="No Presenters">
          <p className="muted">A presenter is a portrait the avatar is made from, plus the voice that reads your scripts.</p>
          <Pill variant="light" onClick={() => setAdding(true)}>
            {Icon.plus} Create a presenter
          </Pill>
        </Empty>
      ) : null}
      <div className="people">
        {(data ?? []).map((c) => (
          <CharacterCard key={c.id} c={c} />
        ))}
      </div>
    </div>
  );
}
