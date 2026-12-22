// Scheduling + posting state machine. The rules that keep posts honest and never doubled:
//  - a platform that already succeeded is never sent again;
//  - the attempt (with its request id) is on disk before anything is sent, so after a crash we
//    ask Upload-Post what happened instead of guessing or resending;
//  - a clip is "posted" only once every platform is confirmed;
//  - clips whose slot passed while the app was closed move to the next free slots.
import { randomUUID } from "node:crypto";
import { log } from "@/lib/log";
import { fetchStatus, submitUpload, type Results } from "./publisher";
import { nextFreeSlot } from "./schedule";
import { getClip, getSettings, listClips, updateClip, type ClipRecord, type Platform, type PostAttempt, type ShortsSettings } from "./store";

const MISSED_AFTER_MS = 15 * 60_000;  // later than this = the app was closed at posting time
const GIVE_UP_AFTER_MS = 30 * 60_000; // no final answer from Upload-Post by then → ask the user
const UNREACHABLE_GIVE_UP_MS = 24 * 3600_000; // being offline tells us nothing about the post: wait longer
const POLL_EVERY_MS = 15_000;

const g = globalThis as unknown as { __shortsPosting?: { on: boolean } };
const lock = (g.__shortsPosting ??= { on: false });
export function isPosting(): boolean { return lock.on; }

function takenSlots(exceptId?: string): string[] {
  return listClips()
    .filter((c) => c.id !== exceptId && c.scheduledFor && ["scheduled", "due", "posting"].includes(c.status))
    .map((c) => c.scheduledFor!);
}

export function approveClip(clipId: string, at?: Date): ClipRecord {
  const when = at ?? nextFreeSlot(getSettings().postTimes, takenSlots(clipId));
  return updateClip(clipId, { status: "scheduled", scheduledFor: when.toISOString(), error: null, note: null });
}

export function remainingPlatforms(clip: Pick<ClipRecord, "results">, s: Pick<ShortsSettings, "platforms">): Platform[] {
  return s.platforms.filter((p) => !clip.results[p]?.ok);
}

// Retry a clip that failed to post: only the platforms that failed. If the last attempt was never
// confirmed, look it up again first (see checkAttempt) rather than starting a new upload.
export function retryPost(clipId: string): ClipRecord {
  const clip = getClip(clipId);
  if (!clip) throw new Error(`clip ${clipId} not found`);
  if (clip.attempt?.unconfirmed) {
    return updateClip(clipId, {
      status: "posting", error: null,
      attempt: { ...clip.attempt, unconfirmed: false, resend: true, startedAt: new Date().toISOString(), checkedAt: null },
    });
  }
  return approveClip(clipId, new Date());
}

function finish(clipId: string, attempt: PostAttempt, incoming: Results): void {
  const clip = getClip(clipId);
  if (!clip) return;
  const results: Results = { ...clip.results };
  for (const p of attempt.platforms) {
    results[p] = incoming[p] ?? results[p] ?? { ok: false, error: "Upload-Post finished but reported no result. Check the account before retrying" };
  }
  const failed = attempt.platforms.filter((p) => !results[p]?.ok);
  updateClip(clipId, {
    results, attempt: null,
    status: failed.length ? "failed" : "posted",
    postedAt: failed.length ? null : new Date().toISOString(),
    error: failed.length ? failed.map((p) => `${p}: ${results[p]?.error}`).join("; ") : null,
  });
}

async function submit(clipId: string, attempt: PostAttempt, s: ShortsSettings, fetchImpl: typeof fetch): Promise<void> {
  const clip = updateClip(clipId, { status: "posting", attempt, error: null, note: null }); // on disk before sending
  const out = await submitUpload(clip, attempt, s, fetchImpl);
  if (!getClip(clipId)) return;
  if (out.kind === "results") finish(clipId, attempt, out.results);
  else if (out.kind === "rejected") updateClip(clipId, { status: "failed", attempt: null, error: out.error });
  else if (out.kind === "accepted") {
    updateClip(clipId, { attempt: { ...attempt, requestId: out.requestId ?? attempt.requestId } });
  } else log.warn("shorts_post_unknown", { clipId, error: out.error }); // stays "posting"; polling settles it
}

async function checkAttempt(clip: ClipRecord, s: ShortsSettings, now: number, fetchImpl: typeof fetch): Promise<void> {
  const a = clip.attempt;
  if (!a) { // "posting" with no saved attempt: written by an older version that was interrupted
    updateClip(clip.id, { status: "failed", error: "Posting was interrupted. Check your accounts before retrying: it may already be live" });
    return;
  }
  if (a.checkedAt && now - new Date(a.checkedAt).getTime() < POLL_EVERY_MS) return;
  const st = await fetchStatus(a.requestId, fetchImpl);
  if (!getClip(clip.id)) return;
  if (st.kind === "known" && st.completed) { finish(clip.id, a, st.results); return; }
  if (st.kind === "not_found" && a.resend) {
    // Upload-Post never saw it. Same Idempotency-Key, so even if it did, this can't start a second post.
    await submit(clip.id, { ...a, resend: false, startedAt: new Date(now).toISOString(), checkedAt: null }, s, fetchImpl);
    return;
  }
  const results = { ...clip.results, ...(st.kind === "known" ? st.results : {}) };
  if (now - new Date(a.startedAt).getTime() > (st.kind === "unreachable" ? UNREACHABLE_GIVE_UP_MS : GIVE_UP_AFTER_MS)) {
    updateClip(clip.id, {
      status: "failed", results, attempt: { ...a, unconfirmed: true },
      error: "Upload-Post never confirmed this post. Check your accounts: if it is live, click Mark posted. Otherwise Retry",
    });
    return;
  }
  updateClip(clip.id, { results, attempt: { ...a, checkedAt: new Date(now).toISOString() } });
}

export async function postDue(now: number = Date.now(), fetchImpl: typeof fetch = fetch): Promise<void> {
  if (lock.on) return;
  lock.on = true;
  try {
    const s = getSettings();
    for (const c of listClips().filter((x) => x.status === "posting")) await checkAttempt(c, s, now, fetchImpl);

    const due = listClips()
      .filter((c) => c.status === "scheduled" && c.scheduledFor && new Date(c.scheduledFor).getTime() <= now)
      .sort((a, b) => a.scheduledFor!.localeCompare(b.scheduledFor!));
    if (s.publisher !== "uploadpost") {
      for (const c of due) updateClip(c.id, { status: "due" });
      return;
    }
    // Move every missed clip first, so a slow upload below can't make an on-time clip look missed.
    const onTime = due.filter((c) => now - new Date(c.scheduledFor!).getTime() <= MISSED_AFTER_MS);
    for (const c of due.filter((x) => !onTime.includes(x))) {
      const at = nextFreeSlot(s.postTimes, takenSlots(c.id), new Date(now));
      updateClip(c.id, { scheduledFor: at.toISOString(), note: "Its slot passed while LaunchOS was closed, so it moved to the next free one" });
    }
    for (const { id } of onTime) {
      const c = getClip(id); // may have been changed while an earlier clip was uploading
      if (!c || c.status !== "scheduled" || new Date(c.scheduledFor!).getTime() > now) continue;
      const platforms = remainingPlatforms(c, s);
      if (platforms.length === 0) { updateClip(id, { status: "posted", postedAt: new Date(now).toISOString(), attempt: null }); continue; }
      // An unconfirmed earlier attempt is settled first; never start a second upload next to it.
      if (c.attempt) { retryPost(id); continue; }
      await submit(id, { requestId: randomUUID(), platforms, startedAt: new Date(now).toISOString(), checkedAt: null, resend: false, unconfirmed: false }, s, fetchImpl);
    }
  } catch (e) {
    log.error("shorts_post_failed", { error: e instanceof Error ? e.message : String(e) });
  } finally { lock.on = false; }
}
