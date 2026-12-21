// Posting. "manual": the clip becomes "due" at its slot and you post it from the dashboard
// (download + copy caption). "uploadpost": Upload-Post's API posts the video to TikTok /
// Instagram Reels / YouTube Shorts in one call (connect accounts at app.upload-post.com).
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import type { ClipRecord, Platform, PlatformResult, ShortsSettings } from "./store";

export function fullCaption(c: Pick<ClipRecord, "caption" | "hashtags">): string {
  return [c.caption.trim(), c.hashtags.join(" ")].filter(Boolean).join("\n\n");
}

// Client-facing view of a clip: never expose local file paths.
export function publicClip(c: ClipRecord) {
  const { file, thumb, ...rest } = c;
  return { ...rest, hasVideo: !!file, hasThumb: !!thumb, fullCaption: fullCaption(c) };
}

export function uploadPostConfigured(): boolean {
  return !!process.env.UPLOAD_POST_API_KEY;
}

export async function postViaUploadPost(
  clip: ClipRecord, s: ShortsSettings, fetchImpl: typeof fetch = fetch,
): Promise<Partial<Record<Platform, PlatformResult>>> {
  const key = process.env.UPLOAD_POST_API_KEY;
  if (!key) throw new Error("UPLOAD_POST_API_KEY is not set");
  if (!s.uploadPostUser) throw new Error("Set your Upload-Post profile name in Shorts settings");
  if (!clip.file) throw new Error("Clip has no rendered file");
  const caption = fullCaption(clip);
  const form = new FormData();
  form.append("user", s.uploadPostUser);
  for (const p of s.platforms) form.append("platform[]", p);
  form.append("video", await openAsBlob(clip.file, { type: "video/mp4" }), basename(clip.file));
  form.append("title", caption.slice(0, 2000));           // TikTok / Instagram caption
  form.append("description", caption);
  form.append("youtube_title", clip.title.slice(0, 100));
  form.append("youtube_description", caption);
  form.append("privacyStatus", "public");
  form.append("media_type", "REELS");
  form.append("cover_timestamp", String(Math.round(clip.peakAt * 1000)));

  const res = await fetchImpl("https://api.upload-post.com/api/upload", {
    method: "POST", headers: { Authorization: `Apikey ${key}` }, body: form,
  });
  const text = await res.text();
  let json: any = {};
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  if (!res.ok && !json.results) {
    throw new Error(`Upload-Post ${res.status}: ${(json.message ?? json.error ?? text).toString().slice(0, 300)}`);
  }
  const out: Partial<Record<Platform, PlatformResult>> = {};
  for (const p of s.platforms) {
    const r = json.results?.[p];
    if (!r) { out[p] = { ok: json.success === true, error: json.success ? undefined : "No result returned" }; continue; }
    out[p] = {
      ok: r.success !== false,
      url: r.url ?? r.post_url ?? r.permalink ?? r.video_url ?? undefined,
      error: r.success === false ? String(r.error ?? r.message ?? r.error_code ?? "failed").slice(0, 300) : undefined,
    };
  }
  return out;
}
