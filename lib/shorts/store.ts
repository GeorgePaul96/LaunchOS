// File-backed state for the Shorts Machine. Videos are big local files, so clips/sources live
// next to them on disk (one JSON per record) instead of in Postgres. All writes are synchronous
// read-modify-write so concurrent requests in one Node process can't interleave a record.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export const ROOT = resolve(process.env.SHORTS_DIR ?? ".shorts");
export const DIRS = {
  root: ROOT,
  inbox: join(ROOT, "inbox"),
  sources: join(ROOT, "sources"),
  clips: join(ROOT, "clips"),
  brand: join(ROOT, "brand"),
};

export function ensureDirs(): void {
  for (const d of Object.values(DIRS)) if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

export type Layout = "auto" | "blur" | "zoom" | "crop";
export type PublisherMode = "manual" | "uploadpost";
export const PLATFORMS = ["tiktok", "instagram", "youtube"] as const;
export type Platform = typeof PLATFORMS[number];

export interface ShortsSettings {
  orgId: string | null;
  gameName: string;
  gameDescription: string;
  cta: string;              // burned into the last seconds of every clip
  link: string;             // goes in captions
  hashtags: string[];
  clipSeconds: number;      // target clip length
  clipsPerVideo: number;
  layout: Layout;
  processInbox: boolean;    // autopilot: pick up files dropped in .shorts/inbox
  autoApprove: boolean;     // autopilot: schedule clips without review
  postTimes: string[];      // local "HH:MM" slots, one clip per slot
  platforms: Platform[];
  publisher: PublisherMode;
  uploadPostUser: string;   // Upload-Post profile name (API key comes from env)
}

export const DEFAULT_SETTINGS: ShortsSettings = {
  orgId: null,
  gameName: "Pitchpin",
  gameDescription: "A fast, skill-based mobile game.",
  cta: "Play Pitchpin free - link in bio",
  link: "",
  hashtags: ["#pitchpin", "#mobilegame", "#gaming", "#indiegame", "#satisfying"],
  clipSeconds: 20,
  clipsPerVideo: 5,
  layout: "auto",
  processInbox: true,
  autoApprove: false,
  postTimes: ["12:30", "19:00"],
  platforms: ["tiktok", "instagram", "youtube"],
  publisher: "manual",
  uploadPostUser: "",
};

export type SourceStatus = "queued" | "analyzing" | "rendering" | "done" | "failed";
export interface SourceRecord {
  id: string;
  name: string;
  file: string;
  duration: number | null;
  info: { width: number; height: number; hasAudio: boolean } | null;
  status: SourceStatus;
  progress: string;
  error: string | null;
  clipIds: string[];
  createdAt: string;
}

export type ClipStatus = "rendering" | "review" | "scheduled" | "due" | "posting" | "posted" | "failed" | "rejected";
export interface PlatformResult { ok: boolean; url?: string; error?: string }
// One upload to Upload-Post. Saved before sending so it can be looked up after a crash.
export interface PostAttempt {
  requestId: string;        // also the Idempotency-Key
  platforms: Platform[];
  startedAt: string;
  checkedAt: string | null;
  resend: boolean;          // user asked to retry: resend if Upload-Post doesn't know this request
  unconfirmed: boolean;     // gave up waiting; the post may or may not be live
}
export interface ClipRecord {
  id: string;
  sourceId: string;
  index: number;
  start: number;
  end: number;
  score: number;
  peakAt: number;           // seconds into the clip where the action peaks
  hook: string;             // on-screen text
  title: string;            // YouTube title
  caption: string;          // post body (without hashtags)
  hashtags: string[];
  status: ClipStatus;
  scheduledFor: string | null;
  file: string | null;
  thumb: string | null;
  results: Partial<Record<Platform, PlatformResult>>;
  error: string | null;
  note?: string | null;     // e.g. why the slot changed
  attempt?: PostAttempt | null;
  createdAt: string;
  postedAt: string | null;
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; }
}
function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, file);
}

// ---- settings
const settingsFile = () => join(ROOT, "settings.json");
export function getSettings(): ShortsSettings {
  ensureDirs();
  return { ...DEFAULT_SETTINGS, ...(readJson<Partial<ShortsSettings>>(settingsFile()) ?? {}) };
}
export function saveSettings(patch: Partial<ShortsSettings>): ShortsSettings {
  const next = { ...getSettings(), ...patch };
  writeJson(settingsFile(), next);
  return next;
}

// ---- sources
const sourceFile = (id: string) => join(DIRS.sources, id, "source.json");
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}
export function sourceDir(id: string): string { return join(DIRS.sources, id); }
export function createSource(rec: Omit<SourceRecord, "createdAt" | "status" | "progress" | "error" | "clipIds" | "duration" | "info">): SourceRecord {
  const full: SourceRecord = { ...rec, duration: null, info: null, status: "queued", progress: "", error: null, clipIds: [], createdAt: new Date().toISOString() };
  mkdirSync(sourceDir(rec.id), { recursive: true });
  writeJson(sourceFile(rec.id), full);
  return full;
}
export function getSource(id: string): SourceRecord | null { return readJson<SourceRecord>(sourceFile(id)); }
export function updateSource(id: string, patch: Partial<SourceRecord>): SourceRecord {
  const cur = getSource(id);
  if (!cur) throw new Error(`source ${id} not found`);
  const next = { ...cur, ...patch };
  writeJson(sourceFile(id), next);
  return next;
}
export function listSources(): SourceRecord[] {
  ensureDirs();
  return readdirSync(DIRS.sources)
    .map((d) => getSource(d))
    .filter((s): s is SourceRecord => !!s)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// ---- clips
const clipFile = (id: string) => join(DIRS.clips, id, "clip.json");
export function clipDir(id: string): string { return join(DIRS.clips, id); }
export function saveClip(rec: ClipRecord): ClipRecord {
  mkdirSync(clipDir(rec.id), { recursive: true });
  writeJson(clipFile(rec.id), rec);
  return rec;
}
export function getClip(id: string): ClipRecord | null {
  if (!/^[a-z]+_[a-f0-9]+$/.test(id)) return null; // ids are used in paths: never trust raw input
  return readJson<ClipRecord>(clipFile(id));
}
export function updateClip(id: string, patch: Partial<ClipRecord>): ClipRecord {
  const cur = getClip(id);
  if (!cur) throw new Error(`clip ${id} not found`);
  return saveClip({ ...cur, ...patch });
}
export function listClips(): ClipRecord[] {
  ensureDirs();
  return readdirSync(DIRS.clips)
    .map((d) => getClip(d))
    .filter((c): c is ClipRecord => !!c)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.index - b.index);
}
export function deleteClipFiles(id: string): void {
  if (getClip(id)) rmSync(clipDir(id), { recursive: true, force: true });
}
