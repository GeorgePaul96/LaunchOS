"use client";
import { useCallback, useEffect, useRef, useState } from "react";

type Platform = "tiktok" | "instagram" | "youtube";
interface Settings {
  gameName: string; gameDescription: string; cta: string; link: string; hashtags: string[];
  clipSeconds: number; clipsPerVideo: number; layout: "auto" | "blur" | "zoom" | "crop";
  processInbox: boolean; autoApprove: boolean; postTimes: string[]; platforms: Platform[];
  publisher: "manual" | "uploadpost"; uploadPostUser: string;
}
interface Source { id: string; name: string; duration: number | null; status: string; progress: string; error: string | null; clipIds: string[]; createdAt: string }
interface Clip {
  id: string; sourceId: string; start: number; end: number; score: number; hook: string; title: string; caption: string;
  hashtags: string[]; status: string; scheduledFor: string | null; error: string | null; note?: string | null; unconfirmed: boolean; hasVideo: boolean; hasThumb: boolean;
  fullCaption: string; postedAt: string | null; results: Partial<Record<Platform, { ok: boolean; url?: string; error?: string }>>;
}
interface Overview { settings: Settings; sources: Source[]; clips: Clip[]; status: { processing: string | null; posting: boolean }; uploadPostConfigured: boolean; inboxPath: string }

const TABS = [
  ["review", "To review", ["review", "rendering", "failed"]],
  ["queue", "Scheduled", ["scheduled", "due", "posting"]],
  ["posted", "Posted", ["posted"]],
  ["rejected", "Rejected", ["rejected"]],
] as const;

const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const fmtWhen = (iso: string | null) => iso ? new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

async function api(path: string, init?: RequestInit) {
  const res = await fetch(`/api/v1/shorts${path}`, init);
  if (res.status === 401 && typeof window !== "undefined") { window.location.href = "/login"; }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.detail ?? `Request failed (${res.status})`);
  return json;
}

export default function ShortsPage() {
  const [data, setData] = useState<Overview | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("review");
  const [uploads, setUploads] = useState<{ name: string; pct: number; error?: string }[]>([]);
  const [error, setError] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try { setData(await api("")); setError(""); } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { refresh(); const t = setInterval(refresh, 4000); return () => clearInterval(t); }, [refresh]);

  function upload(files: FileList | File[]) {
    for (const file of Array.from(files)) {
      setUploads((u) => [...u, { name: file.name, pct: 0 }]);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/v1/shorts/sources");
      xhr.setRequestHeader("x-filename", encodeURIComponent(file.name));
      xhr.upload.onprogress = (e) => e.lengthComputable && setUploads((u) => u.map((x) => x.name === file.name ? { ...x, pct: Math.round((e.loaded / e.total) * 100) } : x));
      xhr.onload = () => {
        if (xhr.status >= 300) {
          let msg = "Upload failed"; try { msg = JSON.parse(xhr.responseText).detail ?? msg; } catch { /* keep default */ }
          setUploads((u) => u.map((x) => x.name === file.name ? { ...x, error: msg } : x));
        } else setUploads((u) => u.filter((x) => x.name !== file.name));
        refresh();
      };
      xhr.onerror = () => setUploads((u) => u.map((x) => x.name === file.name ? { ...x, error: "Network error" } : x));
      xhr.send(file);
    }
  }

  async function act(id: string, body: Record<string, unknown>) {
    try { await api(`/clips/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); await refresh(); }
    catch (e) { setError((e as Error).message); }
  }

  async function sourceAction(id: string, action: "retry" | "delete") {
    try { await api(`/sources/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) }); await refresh(); }
    catch (e) { setError((e as Error).message); }
  }

  if (!data) return <div className="text-sm text-neutral-500">{error || "Loading Shorts Machine…"}</div>;

  const s = data.settings;
  const count = (sts: readonly string[]) => data.clips.filter((c) => sts.includes(c.status)).length;
  const active = TABS.find((t) => t[0] === tab)!;
  const shown = data.clips
    .filter((c) => (active[2] as readonly string[]).includes(c.status))
    .sort((a, b) => tab === "queue" ? (a.scheduledFor ?? "").localeCompare(b.scheduledFor ?? "") : 0);
  const due = data.clips.filter((c) => c.status === "due");
  const working = data.sources.filter((x) => x.status !== "done" || Date.now() - new Date(x.createdAt).getTime() < 3600_000);
  const reviewable = data.clips.filter((c) => c.status === "review");

  return (
    <div className="max-w-6xl">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Shorts Machine</h1>
          <p className="mt-1 text-sm text-neutral-500">
            Drop in {s.gameName} gameplay. It finds the best moments, cuts 9:16 shorts with hooks and captions, and posts them on schedule.
          </p>
        </div>
        <button onClick={() => setShowSettings((v) => !v)} className="rounded border px-3 py-2 text-sm hover:bg-neutral-50">
          {showSettings ? "Close settings" : "Settings"}
        </button>
      </div>

      {error && <p className="mb-4 rounded bg-red-50 p-3 text-sm text-red-700">{error}</p>}
      {showSettings && <SettingsPanel settings={s} uploadPostConfigured={data.uploadPostConfigured} onSaved={() => { setShowSettings(false); refresh(); }} />}

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Processing" value={data.sources.filter((x) => x.status !== "done" && x.status !== "failed").length} />
        <Stat label="To review" value={reviewable.length} />
        <Stat label="Scheduled" value={count(["scheduled", "due", "posting"])} hint={nextPostHint(data.clips)} />
        <Stat label="Posted" value={count(["posted"])} />
      </div>

      <div
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); upload(e.dataTransfer.files); }}
        onClick={() => fileInput.current?.click()}
        className={`mb-6 cursor-pointer rounded-lg border-2 border-dashed p-8 text-center transition ${dragOver ? "border-black bg-neutral-50" : "border-neutral-300 hover:border-neutral-500"}`}
      >
        <input ref={fileInput} type="file" accept="video/*" multiple className="hidden" onChange={(e) => e.target.files && upload(e.target.files)} />
        <p className="font-medium">Drop gameplay videos here or click to choose</p>
        <p className="mt-1 text-xs text-neutral-500">
          MP4, MOV, MKV, WebM. Long recordings are fine.{s.processInbox && <> You can also copy files into <code className="rounded bg-neutral-100 px-1">{data.inboxPath}</code> and they will be picked up automatically.</>}
        </p>
      </div>

      {(uploads.length > 0 || working.length > 0) && (
        <div className="mb-6 space-y-2">
          {uploads.map((u) => (
            <Row key={u.name} title={u.name} right={u.error ? <span className="text-red-600">{u.error}</span> : `Uploading ${u.pct}%`} pct={u.error ? undefined : u.pct} />
          ))}
          {working.map((src) => (
            <Row key={src.id} title={src.name}
              sub={src.duration ? `${fmtTime(src.duration)} long` : undefined}
              right={src.status === "failed" ? <span className="text-red-600" title={src.error ?? ""}>Failed: {src.error?.split("\n")[0].slice(0, 80)}
                  <button onClick={() => sourceAction(src.id, "retry")} className="ml-3 rounded border border-red-300 px-2 py-0.5 text-xs">Retry</button>
                  <button onClick={() => sourceAction(src.id, "delete")} className="ml-1 rounded border px-2 py-0.5 text-xs text-neutral-600">Remove</button></span>
                : src.status === "done" ? <span className="text-green-700">{src.progress}</span>
                : <span className="text-neutral-600">{src.status === "queued" ? "Waiting in queue" : src.progress || src.status}…</span>} />
          ))}
        </div>
      )}

      {due.length > 0 && (
        <div className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm">
          <b>{due.length} short{due.length > 1 ? "s are" : " is"} due to post.</b> Download the video and copy the caption from the card, then mark it posted.
          Add an Upload-Post key in Settings and it will post automatically.
        </div>
      )}

      <div className="mb-4 flex items-center gap-1 border-b">
        {TABS.map(([key, label, sts]) => (
          <button key={key} onClick={() => setTab(key)}
            className={`-mb-px border-b-2 px-4 py-2 text-sm ${tab === key ? "border-black font-semibold" : "border-transparent text-neutral-500 hover:text-black"}`}>
            {label} <span className="ml-1 rounded-full bg-neutral-100 px-2 text-xs">{count(sts)}</span>
          </button>
        ))}
        {tab === "review" && reviewable.length > 1 && (
          <button onClick={async () => { for (const c of reviewable) await act(c.id, { action: "approve" }); }}
            className="ml-auto rounded bg-black px-3 py-1.5 text-sm text-white">
            Approve all {reviewable.length}
          </button>
        )}
      </div>

      {shown.length === 0 ? (
        <p className="py-12 text-center text-sm text-neutral-500">
          {tab === "review" ? "Nothing to review. Upload a gameplay video to get started." : "Nothing here yet."}
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
          {shown.map((c) => <ClipCard key={c.id} clip={c} onAct={(b) => act(c.id, b)} />)}
        </div>
      )}
    </div>
  );
}

function nextPostHint(clips: Clip[]): string | undefined {
  const next = clips.filter((c) => c.status === "scheduled" && c.scheduledFor).sort((a, b) => a.scheduledFor!.localeCompare(b.scheduledFor!))[0];
  return next ? `next: ${fmtWhen(next.scheduledFor)}` : undefined;
}

function Stat({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className="rounded-lg border bg-white p-4">
      <div className="text-xs uppercase tracking-wide text-neutral-500">{label}</div>
      <div className="text-2xl font-bold">{value}</div>
      {hint && <div className="mt-1 text-xs text-neutral-500">{hint}</div>}
    </div>
  );
}

function Row({ title, sub, right, pct }: { title: string; sub?: string; right: React.ReactNode; pct?: number }) {
  return (
    <div className="rounded border bg-white px-4 py-3 text-sm">
      <div className="flex items-center justify-between gap-4">
        <div className="truncate"><span className="font-medium">{title}</span>{sub && <span className="ml-2 text-neutral-500">{sub}</span>}</div>
        <div className="shrink-0 text-right">{right}</div>
      </div>
      {pct !== undefined && <div className="mt-2 h-1 rounded bg-neutral-100"><div className="h-1 rounded bg-black" style={{ width: `${pct}%` }} /></div>}
    </div>
  );
}

const STATUS_STYLE: Record<string, string> = {
  review: "bg-blue-50 text-blue-700", rendering: "bg-neutral-100 text-neutral-600", failed: "bg-red-50 text-red-700",
  scheduled: "bg-violet-50 text-violet-700", due: "bg-amber-100 text-amber-800", posting: "bg-neutral-100 text-neutral-600",
  posted: "bg-green-50 text-green-700", rejected: "bg-neutral-100 text-neutral-500",
};

function ClipCard({ clip: c, onAct }: { clip: Clip; onAct: (b: Record<string, unknown>) => Promise<void> }) {
  const [hook, setHook] = useState(c.hook);
  const [caption, setCaption] = useState(c.caption);
  const [tags, setTags] = useState(c.hashtags.join(" "));
  const [title, setTitle] = useState(c.title);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => { setHook(c.hook); setCaption(c.caption); setTags(c.hashtags.join(" ")); setTitle(c.title); }, [c.hook, c.caption, c.hashtags, c.title]);
  useEffect(() => { if (c.status !== "rendering") setVersion((v) => v + 1); }, [c.status]);

  const dirty = hook !== c.hook || caption !== c.caption || tags !== c.hashtags.join(" ") || title !== c.title;
  const editable = ["review", "scheduled", "due", "failed"].includes(c.status);
  const run = async (b: Record<string, unknown>) => { setBusy(true); try { await onAct(b); } finally { setBusy(false); } };
  const save = () => run({ action: "update", hook, caption, title, hashtags: tags.split(/[\s,]+/).filter(Boolean).map((t) => t.startsWith("#") ? t : `#${t}`) });

  return (
    <div className="overflow-hidden rounded-lg border bg-white">
      <div className="relative bg-black">
        {c.hasVideo && c.status !== "rendering" ? (
          <video key={version} src={`/api/v1/shorts/clips/${c.id}/video?v=${version}`} poster={c.hasThumb ? `/api/v1/shorts/clips/${c.id}/thumb?v=${version}` : undefined}
            controls preload="none" className="mx-auto aspect-[9/16] max-h-[420px]" />
        ) : (
          <div className="mx-auto flex aspect-[9/16] max-h-[420px] items-center justify-center text-sm text-neutral-400">
            {c.status === "failed" ? "Render failed" : "Rendering…"}
          </div>
        )}
        <span className={`absolute left-2 top-2 rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[c.status] ?? ""}`}>{c.status}</span>
        <span className="absolute right-2 top-2 rounded-full bg-white/90 px-2 py-0.5 text-xs font-medium" title="Action score from motion + audio peaks">
          🔥 {Math.round(c.score * 100)}
        </span>
      </div>
      <div className="space-y-2 p-3 text-sm">
        <div className="text-xs text-neutral-500">From {fmtTime(c.start)} to {fmtTime(c.end)} ({Math.round(c.end - c.start)}s)</div>
        <label className="block text-xs font-medium text-neutral-600">On-screen hook
          <input disabled={!editable} value={hook} onChange={(e) => setHook(e.target.value)} maxLength={80} className="mt-0.5 w-full rounded border p-1.5 text-sm font-semibold" />
        </label>
        <label className="block text-xs font-medium text-neutral-600">Caption
          <textarea disabled={!editable} value={caption} onChange={(e) => setCaption(e.target.value)} rows={3} className="mt-0.5 w-full rounded border p-1.5 text-sm" />
        </label>
        <label className="block text-xs font-medium text-neutral-600">Hashtags
          <input disabled={!editable} value={tags} onChange={(e) => setTags(e.target.value)} className="mt-0.5 w-full rounded border p-1.5 text-sm" />
        </label>
        <label className="block text-xs font-medium text-neutral-600">YouTube title
          <input disabled={!editable} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} className="mt-0.5 w-full rounded border p-1.5 text-sm" />
        </label>
        {dirty && (
          <button disabled={busy} onClick={save} className="w-full rounded border border-black px-3 py-1.5 text-sm font-medium">
            {hook !== c.hook ? "Save and re-render" : "Save changes"}
          </button>
        )}
        {c.error && <p className="rounded bg-red-50 p-2 text-xs text-red-700">{c.error.slice(0, 300)}</p>}
        {c.scheduledFor && ["scheduled", "due", "posting"].includes(c.status) && (
          <p className="text-xs text-violet-700">{c.status === "due" ? "Was due" : "Posts"} {fmtWhen(c.scheduledFor)}</p>
        )}
        {c.status === "posted" && (
          <p className="text-xs text-green-700">
            Posted {fmtWhen(c.postedAt)}{" "}
            {Object.entries(c.results).map(([p, r]) => r?.ok && r.url ? <a key={p} href={r.url} target="_blank" rel="noreferrer" className="ml-1 underline">{p}</a> : null)}
          </p>
        )}

        {c.note && <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">{c.note}</p>}
        {c.status === "posting" && <p className="text-xs text-neutral-600">Sent. Waiting for each platform to confirm…</p>}
        {c.status !== "posted" && Object.entries(c.results).some(([, r]) => r?.ok) && (
          <p className="text-xs text-green-700">
            Already live, won&apos;t be posted again:{" "}
            {Object.entries(c.results).filter(([, r]) => r?.ok).map(([p, r]) => r?.url
              ? <a key={p} href={r.url} target="_blank" rel="noreferrer" className="mr-2 underline">{p}</a>
              : <span key={p} className="mr-2">{p}</span>)}
          </p>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          {c.status === "review" && <>
            <Btn primary disabled={busy || dirty} onClick={() => run({ action: "approve" })}>Approve & schedule</Btn>
            <Btn disabled={busy || dirty} onClick={() => run({ action: "post_now" })}>Post now</Btn>
            <Btn disabled={busy} onClick={() => run({ action: "reject" })}>Reject</Btn>
          </>}
          {c.status === "scheduled" && <>
            <Btn disabled={busy} onClick={() => run({ action: "post_now" })}>Post now</Btn>
            <Btn disabled={busy} onClick={() => run({ action: "unschedule" })}>Unschedule</Btn>
          </>}
          {c.status === "due" && <Btn primary disabled={busy} onClick={() => run({ action: "mark_posted" })}>Mark posted</Btn>}
          {c.status === "failed" && <Btn primary disabled={busy} onClick={() => run({ action: "retry" })}>{Object.values(c.results).some((r) => r?.ok) ? "Retry failed only" : "Retry"}</Btn>}
          {c.status === "failed" && c.hasVideo && <Btn disabled={busy} onClick={() => run({ action: "mark_posted" })}>Mark posted</Btn>}
          {c.status === "rejected" && <Btn disabled={busy} onClick={() => run({ action: "unschedule" })}>Restore</Btn>}
          {c.hasVideo && c.status !== "rendering" && <a href={`/api/v1/shorts/clips/${c.id}/video?download=1`} className="rounded border px-3 py-1.5 text-sm hover:bg-neutral-50">Download</a>}
          <Btn onClick={async () => { await navigator.clipboard.writeText(c.fullCaption); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
            {copied ? "Copied" : "Copy caption"}
          </Btn>
        </div>
      </div>
    </div>
  );
}

function Btn({ children, primary, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button {...p} className={`rounded px-3 py-1.5 text-sm disabled:opacity-50 ${primary ? "bg-black text-white" : "border hover:bg-neutral-50"}`}>{children}</button>;
}

function SettingsPanel({ settings, uploadPostConfigured, onSaved }: { settings: Settings; uploadPostConfigured: boolean; onSaved: () => void }) {
  const [s, setS] = useState(settings);
  const [tags, setTags] = useState(settings.hashtags.join(" "));
  const [times, setTimes] = useState(settings.postTimes.join(", "));
  const [err, setErr] = useState("");
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((x) => ({ ...x, [k]: v }));

  async function save() {
    setErr("");
    try {
      await api("/settings", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...s,
          hashtags: tags.split(/[\s,]+/).filter(Boolean).map((t) => t.startsWith("#") ? t : `#${t}`),
          postTimes: times.split(/[\s,]+/).filter(Boolean),
        }),
      });
      onSaved();
    } catch (e) { setErr((e as Error).message); }
  }

  const field = "mt-1 w-full rounded border p-2 text-sm";
  return (
    <div className="mb-6 rounded-lg border bg-white p-5">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-3">
          <h3 className="font-semibold">Game & branding</h3>
          <label className="block text-sm">Game name<input className={field} value={s.gameName} onChange={(e) => set("gameName", e.target.value)} /></label>
          <label className="block text-sm">What the game is (gives the AI context for hooks)
            <textarea className={field} rows={3} value={s.gameDescription} onChange={(e) => set("gameDescription", e.target.value)} /></label>
          <label className="block text-sm">End-card call to action (shown in the last 3 seconds)<input className={field} value={s.cta} maxLength={80} onChange={(e) => set("cta", e.target.value)} /></label>
          <label className="block text-sm">Download link (added to captions)<input className={field} value={s.link} placeholder="https://…" onChange={(e) => set("link", e.target.value)} /></label>
          <label className="block text-sm">Brand hashtags<input className={field} value={tags} onChange={(e) => setTags(e.target.value)} /></label>
          <p className="text-xs text-neutral-500">Put a transparent <code>logo.png</code> in <code>.shorts/brand/</code> to watermark every clip.</p>
        </div>
        <div className="space-y-3">
          <h3 className="font-semibold">Cutting</h3>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm">Clip length (seconds)<input type="number" min={6} max={90} className={field} value={s.clipSeconds} onChange={(e) => set("clipSeconds", Number(e.target.value))} /></label>
            <label className="block text-sm">Clips per video<input type="number" min={1} max={20} className={field} value={s.clipsPerVideo} onChange={(e) => set("clipsPerVideo", Number(e.target.value))} /></label>
          </div>
          <label className="block text-sm">Vertical framing
            <select className={field} value={s.layout} onChange={(e) => set("layout", e.target.value as Settings["layout"])}>
              <option value="auto">Auto (fill vertical footage, zoom into landscape)</option>
              <option value="zoom">Zoomed center with blurred background</option>
              <option value="blur">Whole frame with blurred background</option>
              <option value="crop">Crop to fill the screen</option>
            </select>
          </label>
          <h3 className="pt-2 font-semibold">Autopilot & posting</h3>
          <Check label="Pick up videos dropped into the inbox folder" checked={s.processInbox} onChange={(v) => set("processInbox", v)} />
          <Check label="Auto-approve: schedule new clips without my review" checked={s.autoApprove} onChange={(v) => set("autoApprove", v)} />
          <label className="block text-sm">Daily posting times (one short per slot, local time)<input className={field} value={times} onChange={(e) => setTimes(e.target.value)} placeholder="12:30, 19:00" /></label>
          <div className="flex gap-4 text-sm">
            {(["tiktok", "instagram", "youtube"] as Platform[]).map((p) => (
              <Check key={p} label={p} checked={s.platforms.includes(p)} onChange={(v) => set("platforms", v ? [...s.platforms, p] : s.platforms.filter((x) => x !== p))} />
            ))}
          </div>
          <label className="block text-sm">When a slot comes up
            <select className={field} value={s.publisher} onChange={(e) => set("publisher", e.target.value as Settings["publisher"])}>
              <option value="manual">Remind me (I download and post it myself)</option>
              <option value="uploadpost">Post automatically through Upload-Post</option>
            </select>
          </label>
          {s.publisher === "uploadpost" && (
            <div className="rounded bg-neutral-50 p-3 text-xs text-neutral-600">
              {uploadPostConfigured ? "API key found." : <>Add <code>UPLOAD_POST_API_KEY=…</code> to <code>.env.local</code> and restart the server.</>}{" "}
              Connect TikTok, Instagram and YouTube in the Upload-Post dashboard under one profile, then enter that profile name:
              <input className={field} value={s.uploadPostUser} onChange={(e) => set("uploadPostUser", e.target.value)} placeholder="pitchpin" />
            </div>
          )}
        </div>
      </div>
      {err && <p className="mt-3 text-sm text-red-600">{err}</p>}
      <button onClick={save} className="mt-4 rounded bg-black px-4 py-2 text-sm text-white">Save settings</button>
    </div>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {label}
    </label>
  );
}
