// Upload-Post API client (https://docs.upload-post.com). One call posts a clip to TikTok /
// Instagram Reels / YouTube Shorts. Uploads are always async: we choose the request_id, then
// poll GET /uploadposts/status for what really happened on each platform. Never report a
// platform as ok unless Upload-Post said so explicitly. State handling lives in posting.ts.
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import { PLATFORMS, type ClipRecord, type Platform, type PlatformResult, type PostAttempt, type ShortsSettings } from "./store";

const API = "https://api.upload-post.com/api";
export type Results = Partial<Record<Platform, PlatformResult>>;

export function fullCaption(c: Pick<ClipRecord, "caption" | "hashtags">): string {
  return [c.caption.trim(), c.hashtags.join(" ")].filter(Boolean).join("\n\n");
}

// Client-facing view of a clip: never expose local file paths.
export function publicClip(c: ClipRecord) {
  const { file, thumb, attempt, ...rest } = c;
  return { ...rest, unconfirmed: !!attempt?.unconfirmed, hasVideo: !!file, hasThumb: !!thumb, fullCaption: fullCaption(c) };
}

export function uploadPostConfigured(): boolean {
  return !!process.env.UPLOAD_POST_API_KEY;
}

export type SubmitOutcome =
  | { kind: "results"; results: Results }   // finished already
  | { kind: "accepted"; requestId?: string } // processing in the background: poll it
  | { kind: "rejected"; error: string }      // definitely not posted: safe to send again
  | { kind: "unknown"; error: string };      // may or may not have gone through: poll it, don't resend

const parse = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };

function toResult(r: any): PlatformResult {
  if (r?.success === true) return { ok: true, url: r.post_url ?? r.url ?? undefined };
  return { ok: false, error: String(r?.error ?? r?.error_message ?? r?.message ?? "failed").slice(0, 300) };
}

// Handles both shapes: an object keyed by platform (upload) and an array (status endpoint).
export function parseResults(raw: unknown): Results {
  const out: Results = {};
  if (Array.isArray(raw)) {
    for (const r of raw) if (PLATFORMS.includes(r?.platform)) out[r.platform as Platform] = toResult(r);
  } else if (raw && typeof raw === "object") {
    for (const p of PLATFORMS) if (p in raw) out[p] = toResult((raw as Record<string, unknown>)[p]);
  }
  return out;
}

export async function submitUpload(
  clip: ClipRecord, attempt: PostAttempt, s: ShortsSettings, fetchImpl: typeof fetch = fetch,
): Promise<SubmitOutcome> {
  const key = process.env.UPLOAD_POST_API_KEY;
  if (!key) return { kind: "rejected", error: "UPLOAD_POST_API_KEY is not set" };
  if (!s.uploadPostUser) return { kind: "rejected", error: "Set your Upload-Post profile name in Shorts settings" };
  if (!clip.file) return { kind: "rejected", error: "Clip has no rendered file" };
  const caption = fullCaption(clip);
  const form = new FormData();
  try {
    form.append("video", await openAsBlob(clip.file, { type: "video/mp4" }), basename(clip.file));
  } catch { return { kind: "rejected", error: "The rendered video file is missing" }; }
  form.append("user", s.uploadPostUser);
  for (const p of attempt.platforms) form.append("platform[]", p);
  form.append("request_id", attempt.requestId);
  form.append("external_id", clip.id);
  form.append("async_upload", "true");
  form.append("title", caption.slice(0, 2000));           // TikTok / Instagram caption
  form.append("description", caption);
  form.append("youtube_title", clip.title.slice(0, 100));
  form.append("youtube_description", caption);
  form.append("privacyStatus", "public");
  form.append("media_type", "REELS");
  form.append("cover_timestamp", String(Math.round(clip.peakAt * 1000)));

  let res: Response, text: string;
  try {
    res = await fetchImpl(`${API}/upload`, {
      method: "POST", body: form,
      headers: { Authorization: `Apikey ${key}`, "Idempotency-Key": attempt.requestId },
    });
    text = await res.text();
  } catch (e) {
    return { kind: "unknown", error: `Connection lost during upload (${e instanceof Error ? e.message : String(e)})` };
  }
  const json = parse(text);
  const results = parseResults(json?.results);
  if (Object.keys(results).length > 0) return { kind: "results", results };
  if (res.ok && json?.success === true) return { kind: "accepted", requestId: json.request_id };
  const error = `Upload-Post ${res.status}: ${String(json?.message ?? json?.error ?? text).slice(0, 300)}`;
  // 409 = this same request is still being processed. 408/5xx = it may have been taken before the error.
  if (res.status === 409) return { kind: "accepted" };
  if (res.status === 408 || res.status >= 500 || (res.ok && json?.success !== false)) return { kind: "unknown", error };
  return { kind: "rejected", error };
}

export type StatusOutcome =
  | { kind: "known"; completed: boolean; results: Results }
  | { kind: "not_found" }
  | { kind: "unreachable" };

export async function fetchStatus(requestId: string, fetchImpl: typeof fetch = fetch): Promise<StatusOutcome> {
  try {
    const res = await fetchImpl(`${API}/uploadposts/status?request_id=${encodeURIComponent(requestId)}`, {
      headers: { Authorization: `Apikey ${process.env.UPLOAD_POST_API_KEY ?? ""}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 404) return { kind: "not_found" };
    const json = parse(await res.text());
    if (!res.ok || !json) return { kind: "unreachable" };
    const results = parseResults(json.results);
    const started = json.status === "in_progress" || json.status === "completed" || json.total > 0 || Object.keys(results).length > 0;
    return started ? { kind: "known", completed: json.status === "completed", results } : { kind: "not_found" };
  } catch { return { kind: "unreachable" }; }
}
