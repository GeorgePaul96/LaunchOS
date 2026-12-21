// The Shorts Machine pipeline: inbox → analyze → pick highlights → AI copy → render → review /
// auto-approve → schedule → post. Runs inside the Next server process (request handlers and
// the /shorts/tick cron), one heavy job at a time.
import { copyFileSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { extname, join } from "node:path";
import { withOrg } from "@/db/client";
import { log } from "@/lib/log";
import { extractSignals, pickHighlights, scoreSeconds } from "./analyze";
import { templateCopy, writeCopy } from "./copy";
import { probe } from "./ffmpeg";
import { postViaUploadPost } from "./publisher";
import { renderClip } from "./render";
import { nextFreeSlot } from "./schedule";
import {
  DIRS, clipDir, createSource, ensureDirs, getClip, getSettings, getSource, listClips, listSources,
  newId, saveClip, sourceDir, updateClip, updateSource, type ClipRecord,
} from "./store";

export const VIDEO_EXT = new Set([".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"]);

type Busy = { processing: string | null; posting: boolean };
const g = globalThis as unknown as { __shortsBusy?: Busy };
const busy: Busy = (g.__shortsBusy ??= { processing: null, posting: false });

export function status() {
  return { processing: busy.processing, posting: busy.posting };
}

// ---- ingest
export function ingestFile(path: string, originalName: string, move: boolean) {
  ensureDirs();
  const id = newId("src");
  const ext = (extname(originalName) || ".mp4").toLowerCase();
  const dest = join(sourceDir(id), `original${ext}`);
  createSource({ id, name: originalName, file: dest });
  if (move) {
    try { renameSync(path, dest); } catch { copyFileSync(path, dest); unlinkSync(path); }
  } else copyFileSync(path, dest);
  return getSource(id)!;
}

export function scanInbox(): number {
  ensureDirs();
  let n = 0;
  for (const f of readdirSync(DIRS.inbox)) {
    const full = join(DIRS.inbox, f);
    if (!VIDEO_EXT.has(extname(f).toLowerCase())) continue;
    const st = statSync(full);
    if (!st.isFile() || Date.now() - st.mtimeMs < 15_000) continue; // still being copied in
    ingestFile(full, f, true);
    n++;
  }
  return n;
}

// ---- process one source
export async function processSource(sourceId: string, orgId: string | null): Promise<void> {
  const s = getSettings();
  const src = getSource(sourceId);
  if (!src) return;
  try {
    updateSource(sourceId, { status: "analyzing", progress: "Reading video", error: null });
    const info = await probe(src.file);
    updateSource(sourceId, { duration: info.duration, info: { width: info.width, height: info.height, hasAudio: info.hasAudio }, progress: "Finding the best moments" });
    const signals = await extractSignals(src.file, info.duration, info.hasAudio);
    const highlights = pickHighlights(scoreSeconds(signals), info.duration, { clipSeconds: s.clipSeconds, count: s.clipsPerVideo });

    updateSource(sourceId, { progress: "Writing hooks & captions" });
    const offset = listClips().length;
    const copies = orgId
      ? await withOrg(orgId, (db) => writeCopy(db, orgId, s, highlights, offset))
      : highlights.map((_, i) => templateCopy(s, offset + i));

    updateSource(sourceId, { status: "rendering" });
    const clipIds: string[] = [];
    for (let i = 0; i < highlights.length; i++) {
      const h = highlights[i];
      const id = newId("clip");
      clipIds.push(id);
      saveClip({
        id, sourceId, index: i, start: h.start, end: h.end, score: h.score, peakAt: h.peakAt,
        ...copies[i], status: "rendering", scheduledFor: null, file: null, thumb: null,
        results: {}, error: null, createdAt: new Date().toISOString(), postedAt: null,
      });
      updateSource(sourceId, { clipIds, progress: `Rendering clip ${i + 1} of ${highlights.length}` });
      await renderOne(id);
      if (s.autoApprove && getClip(id)?.status === "review") approveClip(id);
    }
    updateSource(sourceId, { status: "done", progress: `${highlights.length} clips ready` });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.error("shorts_process_failed", { sourceId, error: msg });
    updateSource(sourceId, { status: "failed", error: msg.slice(0, 1000), progress: "" });
  }
}

export async function renderOne(clipId: string): Promise<ClipRecord> {
  const clip = getClip(clipId);
  if (!clip) throw new Error("clip not found");
  const src = getSource(clip.sourceId);
  if (!src?.info) throw new Error("source info missing");
  const s = getSettings();
  const dir = clipDir(clipId);
  const output = join(dir, "short.mp4");
  const thumb = join(dir, "thumb.jpg");
  try {
    await renderClip({
      input: src.file, output, thumb, start: clip.start, duration: clip.end - clip.start, peakAt: clip.peakAt,
      hook: clip.hook, cta: s.cta, layout: s.layout, srcW: src.info.width, srcH: src.info.height,
      hasAudio: src.info.hasAudio, workDir: dir,
    });
    return updateClip(clipId, { status: clip.status === "rendering" ? "review" : clip.status, file: output, thumb, error: null });
  } catch (e) {
    return updateClip(clipId, { status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 1000) });
  }
}

// Re-render with an edited hook. Runs in the background so the UI stays responsive.
export function rerender(clipId: string): void {
  const prev = getClip(clipId)?.status;
  updateClip(clipId, { status: "rendering" });
  void renderOne(clipId).then((c) => {
    if (c.status !== "failed") updateClip(clipId, { status: prev && prev !== "rendering" && prev !== "failed" ? prev : "review" });
  });
}

// ---- scheduling
export function approveClip(clipId: string, at?: Date): ClipRecord {
  const s = getSettings();
  const taken = listClips().filter((c) => c.scheduledFor && ["scheduled", "due", "posting"].includes(c.status)).map((c) => c.scheduledFor!);
  const when = at ?? nextFreeSlot(s.postTimes, taken);
  return updateClip(clipId, { status: "scheduled", scheduledFor: when.toISOString(), error: null });
}

async function postDue(): Promise<void> {
  if (busy.posting) return;
  busy.posting = true;
  try {
    const s = getSettings();
    const now = Date.now();
    const due = listClips().filter((c) => c.status === "scheduled" && c.scheduledFor && new Date(c.scheduledFor).getTime() <= now);
    for (const c of due) {
      if (s.publisher !== "uploadpost") { updateClip(c.id, { status: "due" }); continue; }
      updateClip(c.id, { status: "posting" });
      try {
        const results = await postViaUploadPost(c, s);
        const allOk = Object.values(results).every((r) => r?.ok);
        updateClip(c.id, {
          status: allOk ? "posted" : "failed", results, postedAt: allOk ? new Date().toISOString() : null,
          error: allOk ? null : Object.entries(results).filter(([, r]) => !r?.ok).map(([p, r]) => `${p}: ${r?.error}`).join("; "),
        });
      } catch (e) {
        updateClip(c.id, { status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
      }
    }
  } finally { busy.posting = false; }
}

// ---- the heartbeat (called by the cron pinger every minute and whenever the dashboard polls)
export async function tick(): Promise<void> {
  const s = getSettings();
  if (s.processInbox) scanInbox();
  if (!busy.processing) {
    // anything left mid-flight by a server restart goes back in the queue
    for (const src of listSources()) {
      if (src.status === "analyzing" || src.status === "rendering") updateSource(src.id, { status: "queued", progress: "" });
    }
    for (const c of listClips()) if (c.status === "rendering" && !c.file) updateClip(c.id, { status: "failed", error: "Interrupted; re-render it" });
    const next = listSources().reverse().find((x) => x.status === "queued");
    if (next) {
      busy.processing = next.id;
      void processSource(next.id, s.orgId).finally(() => { busy.processing = null; });
    }
  }
  void postDue();
}
