import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestDb, seedOrg, type TestDB } from "./helpers";
import { parseMetadata, pickHighlights, rankNormalize, scoreSeconds, extractSignals } from "@/lib/shorts/analyze";
import { nextFreeSlot } from "@/lib/shorts/schedule";
import { wrapText, resolveLayout, renderClip } from "@/lib/shorts/render";
import { parseProbe, probe, runOrThrow } from "@/lib/shorts/ffmpeg";
import { templateCopy, writeCopy } from "@/lib/shorts/copy";
import { postViaUploadPost, fullCaption } from "@/lib/shorts/publisher";
import { DEFAULT_SETTINGS, type ClipRecord } from "@/lib/shorts/store";
import { MockAIProvider } from "@/lib/ai/mock";
import type { AIProvider } from "@/lib/ai/provider";

describe("shorts: highlight detection", () => {
  it("parses ffmpeg metadata=print output", () => {
    const out = "frame:0    pts:0       pts_time:0\nlavfi.scene_score=0.010000\nframe:1    pts:1       pts_time:0.25\nlavfi.scene_score=0.5\n" +
      "frame:2 pts:2 pts_time:0.5\nlavfi.astats.Overall.RMS_level=-inf\n";
    expect(parseMetadata(out, "lavfi.scene_score")).toEqual([{ t: 0, v: 0.01 }, { t: 0.25, v: 0.5 }]);
    expect(parseMetadata(out, "lavfi.astats.Overall.RMS_level")).toEqual([{ t: 0.5, v: -90 }]);
  });

  it("rank-normalizes to 0..1 and handles flat input", () => {
    expect(rankNormalize([10, 30, 20])).toEqual([0, 1, 0.5]);
    expect(rankNormalize([5, 5, 5])).toEqual([0, 0, 0]);
  });

  it("puts the peak ~2s into each clip and never overlaps clips", () => {
    const scores = new Array(120).fill(0.1);
    scores[30] = 1; scores[31] = 0.9; scores[80] = 0.95; scores[33] = 0.8;
    const hs = pickHighlights(scores, 120, { clipSeconds: 15, count: 3 });
    expect(hs.length).toBeGreaterThanOrEqual(2);
    const first = hs.find((h) => h.start === 28)!;
    expect(first.end).toBe(43);
    expect(first.peakAt).toBe(2);
    expect(hs.some((h) => h.start === 78)).toBe(true);
    for (const a of hs) for (const b of hs) if (a !== b) expect(a.end <= b.start || b.end <= a.start).toBe(true);
  });

  it("returns the whole video when it is shorter than a clip", () => {
    const hs = pickHighlights([0.1, 0.9, 0.2], 3, { clipSeconds: 20, count: 5 });
    expect(hs).toEqual([{ start: 0, end: 3, score: expect.any(Number), peakAt: 1 }]);
  });

  it("ignores audio weights when the video is silent", () => {
    const s = scoreSeconds({ motion: [0, 0, 0, 1, 1, 1, 0, 0, 0], loudness: new Array(9).fill(-90) });
    expect(s[4]).toBeGreaterThan(0.7);
    expect(s[0]).toBe(0);
  });
});

describe("shorts: scheduling", () => {
  it("fills the next free daily slot, one clip per slot", () => {
    const now = new Date(2026, 11, 21, 13, 0);
    const a = nextFreeSlot(["12:30", "19:00"], [], now);
    expect([a.getDate(), a.getHours(), a.getMinutes()]).toEqual([21, 19, 0]);
    const b = nextFreeSlot(["12:30", "19:00"], [a.toISOString()], now);
    expect([b.getDate(), b.getHours(), b.getMinutes()]).toEqual([22, 12, 30]);
  });
  it("falls back to 'soon' with no valid slots", () => {
    const now = new Date();
    expect(nextFreeSlot(["bogus"], [], now).getTime()).toBeGreaterThan(now.getTime());
  });
});

describe("shorts: render helpers", () => {
  it("wraps hook text and strips emoji drawtext can't render", () => {
    expect(wrapText("Wait for the last shot 👀 it is insane", 12)).toBe("Wait for the\nlast shot it\nis insane");
  });
  it("auto layout: fill vertical footage, zoom landscape", () => {
    expect(resolveLayout("auto", 1080, 1920)).toBe("crop");
    expect(resolveLayout("auto", 1920, 1080)).toBe("zoom");
    expect(resolveLayout("blur", 1920, 1080)).toBe("blur");
  });
  it("parses ffmpeg -i banner incl. rotated phone video", () => {
    const banner = "  Duration: 00:01:02.50, start: 0\n  Stream #0:0: Video: h264, yuv420p, 1920x1080, 60 fps\n    rotate          : 90\n  Stream #0:1: Audio: aac\n";
    expect(parseProbe(banner)).toEqual({ duration: 62.5, width: 1080, height: 1920, hasAudio: true, fps: 60 });
  });
});

describe("shorts: copy", () => {
  let db: TestDB;
  beforeEach(async () => { db = await makeTestDb(); });
  const hl = [{ start: 0, end: 20, score: 0.8, peakAt: 2 }, { start: 30, end: 50, score: 0.6, peakAt: 2 }];

  it("falls back to varied template hooks when the mock provider answers", async () => {
    const { orgId } = await seedOrg(db);
    const out = await writeCopy(db as any, orgId, DEFAULT_SETTINGS, hl, 0, new MockAIProvider());
    expect(out).toEqual([templateCopy(DEFAULT_SETTINGS, 0), templateCopy(DEFAULT_SETTINGS, 1)]);
    expect(out[0].hook).not.toBe(out[1].hook);
  });

  it("uses model output and keeps brand hashtags first", async () => {
    const { orgId } = await seedOrg(db);
    const fake: AIProvider = {
      name: "fake",
      complete: async (req) => ({
        model: req.model, usage: { inputTokens: 10, outputTokens: 10 },
        text: JSON.stringify({ clips: [
          { hook: "Nobody lands this pin", title: "Impossible pin", caption: "Could you?", hashtags: ["#fyp", "bad"] },
          { hook: "mock", title: "mock", caption: "mock", hashtags: [] },
        ] }),
      }),
    };
    const out = await writeCopy(db as any, orgId, DEFAULT_SETTINGS, hl, 0, fake);
    expect(out[0].hook).toBe("Nobody lands this pin");
    expect(out[0].hashtags).toEqual(["#pitchpin", "#mobilegame", "#fyp"]);
    expect(out[1]).toEqual(templateCopy(DEFAULT_SETTINGS, 1));
  });

  it("never blocks clip production when the AI call fails", async () => {
    const { orgId } = await seedOrg(db);
    const broken: AIProvider = { name: "x", complete: async () => { throw new Error("down"); } };
    const out = await writeCopy(db as any, orgId, DEFAULT_SETTINGS, hl, 3, broken);
    expect(out[0]).toEqual(templateCopy(DEFAULT_SETTINGS, 3));
  });
});

describe("shorts: Upload-Post publisher", () => {
  it("sends one multipart request for all platforms and maps per-platform results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shorts-"));
    const file = join(dir, "a.mp4");
    writeFileSync(file, "fake");
    const clip = {
      id: "clip_1", file, peakAt: 2, title: "T", caption: "Cap", hashtags: ["#pitchpin"],
    } as unknown as ClipRecord;
    let sent: FormData | null = null;
    let auth = "";
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      sent = init.body as FormData;
      auth = (init.headers as Record<string, string>).Authorization;
      return new Response(JSON.stringify({ success: false, results: { tiktok: { success: true, url: "https://tiktok/x" }, youtube: { success: false, error: "quota" } } }), { status: 200 });
    }) as typeof fetch;
    process.env.UPLOAD_POST_API_KEY = "k";
    try {
      const res = await postViaUploadPost(clip, { ...DEFAULT_SETTINGS, uploadPostUser: "pp", platforms: ["tiktok", "youtube"] }, fakeFetch);
      expect(auth).toBe("Apikey k");
      expect(sent!.getAll("platform[]")).toEqual(["tiktok", "youtube"]);
      expect(sent!.get("user")).toBe("pp");
      expect(sent!.get("title")).toBe(fullCaption(clip));
      expect(res.tiktok).toEqual({ ok: true, url: "https://tiktok/x", error: undefined });
      expect(res.youtube?.ok).toBe(false);
      expect(res.youtube?.error).toBe("quota");
    } finally { delete process.env.UPLOAD_POST_API_KEY; }
  });
});

describe("shorts: end-to-end ffmpeg", () => {
  it("finds the action burst in synthetic gameplay and renders a 1080x1920 short", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shorts-e2e-"));
    const src = join(dir, "gameplay.mp4");
    // 30s landscape video: static for 15s, then a moving test pattern + loud tone (the "highlight").
    await runOrThrow([
      "-y", "-f", "lavfi", "-i", "color=c=0x224466:s=640x360:r=30:d=15",
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=15",
      "-f", "lavfi", "-i", "sine=f=220:d=15,volume=0.02",
      "-f", "lavfi", "-i", "sine=f=880:d=15,volume=0.9",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a][3:a]concat=n=2:v=0:a=1[a]",
      "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", src,
    ]);
    const info = await probe(src);
    expect(Math.round(info.duration)).toBe(30);
    const sig = await extractSignals(src, info.duration, info.hasAudio);
    const [best] = pickHighlights(scoreSeconds(sig), info.duration, { clipSeconds: 8, count: 2 });
    expect(best.start).toBeGreaterThanOrEqual(10); // lands in the action half, not the static half

    const out = join(dir, "short.mp4");
    await renderClip({
      input: src, output: out, thumb: join(dir, "t.jpg"), start: best.start, duration: best.end - best.start, peakAt: best.peakAt,
      hook: "Only 1% hit this: wait for it", cta: "Play Pitchpin free", layout: "auto", srcW: info.width, srcH: info.height,
      hasAudio: true, workDir: dir,
    });
    const rendered = await probe(out);
    expect([rendered.width, rendered.height]).toEqual([1080, 1920]);
    expect(Math.round(rendered.duration)).toBe(8);
    expect(existsSync(join(dir, "t.jpg"))).toBe(true);
  }, 120_000);
});
