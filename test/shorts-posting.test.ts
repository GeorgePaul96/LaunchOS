import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Store = typeof import("@/lib/shorts/store");
type Posting = typeof import("@/lib/shorts/posting");
let store: Store, posting: Posting, dir: string;

const NOW = new Date(2026, 11, 22, 12, 30, 30).getTime();
const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();

// Fake Upload-Post: records uploads and answers with whatever each test sets.
let uploads: { platforms: string[]; id: string; key: string; form: FormData }[];
let onUpload: () => Response | Promise<Response>;
let onStatus: () => Response | Promise<Response>;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const accepted = () => json({ success: true, message: "Upload initiated successfully in background." });
const api = (async (url: string, init: RequestInit) => {
  if (String(url).includes("/uploadposts/status")) return onStatus();
  const form = init.body as FormData;
  uploads.push({ platforms: form.getAll("platform[]") as string[], id: String(form.get("request_id")), key: (init.headers as any)["Idempotency-Key"], form });
  return onUpload();
}) as typeof fetch;

let n = 0;
function clip(patch: Record<string, unknown> = {}) {
  const id = `clip_${(++n).toString(16).padStart(4, "0")}`;
  const file = join(dir, `${id}.mp4`);
  writeFileSync(file, "fake");
  return store.saveClip({
    id, sourceId: "src_1", index: 0, start: 0, end: 20, score: 1, peakAt: 2, hook: "h", title: "T", caption: "Cap", hashtags: ["#kicks"],
    status: "scheduled", scheduledFor: iso(NOW - 30_000), file, thumb: null, results: {}, error: null, createdAt: iso(NOW), postedAt: null, ...patch,
  } as any).id;
}
const get = (id: string) => store.getClip(id)!;
const attempt = (patch = {}) => ({ requestId: "r1", platforms: ["tiktok", "youtube"], startedAt: iso(NOW), checkedAt: null, resend: false, unconfirmed: false, ...patch });
const run = (t = NOW) => posting.postDue(t, api);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "shorts-post-"));
  process.env.SHORTS_DIR = dir;
  process.env.UPLOAD_POST_API_KEY = "k";
  vi.resetModules();
  store = await import("@/lib/shorts/store");
  posting = await import("@/lib/shorts/posting");
  store.saveSettings({ publisher: "uploadpost", uploadPostUser: "me", platforms: ["tiktok", "youtube"], postTimes: ["12:30", "19:00"] });
  uploads = []; onUpload = accepted; onStatus = () => json({ status: "in_progress", total: 2, results: [] });
});
afterEach(() => { delete process.env.SHORTS_DIR; delete process.env.UPLOAD_POST_API_KEY; rmSync(dir, { recursive: true, force: true }); });

describe("shorts posting: duplicates", () => {
  it("retry sends only the platform that failed, then the clip is posted", async () => {
    const id = clip();
    onUpload = () => json({ success: true, results: { tiktok: { success: true, url: "https://t/1" }, youtube: { success: false, error: "quota" } } });
    await run();
    expect(get(id)).toMatchObject({ status: "failed", error: "youtube: quota", attempt: null });
    posting.retryPost(id);
    onUpload = () => json({ success: true, results: { youtube: { success: true, url: "https://y/1" } } });
    await run(Date.now() + 1000);
    expect(uploads.map((u) => u.platforms)).toEqual([["tiktok", "youtube"], ["youtube"]]);
    expect(uploads[1].key).not.toBe(uploads[0].key);
    expect(get(id).status).toBe("posted");
    expect(get(id).results).toMatchObject({ tiktok: { ok: true, url: "https://t/1" }, youtube: { ok: true, url: "https://y/1" } });
  });

  it("a second tick while an upload is running does not post twice", async () => {
    clip();
    let release!: () => void;
    onUpload = () => new Promise((r) => { release = () => r(accepted()); });
    const first = run();
    await vi.waitFor(() => expect(uploads.length).toBe(1));
    await run();
    release(); await first;
    expect(uploads.length).toBe(1);
  });
});

describe("shorts posting: only confirmed posts count", () => {
  it("background upload stays 'posting' until the status endpoint confirms", async () => {
    const id = clip();
    await run();
    expect(uploads[0].key).toBe(uploads[0].id);
    expect(uploads[0].form.get("async_upload")).toBe("true");
    expect(get(id).status).toBe("posting");
    await run(NOW + MIN);
    expect(get(id).status).toBe("posting");
    onStatus = () => json({ status: "completed", total: 2, results: [
      { platform: "tiktok", success: true, post_url: null }, { platform: "youtube", success: true, post_url: "https://y/2" }] });
    await run(NOW + 2 * MIN);
    expect(get(id)).toMatchObject({ status: "posted", attempt: null, results: { youtube: { ok: true, url: "https://y/2" } } });
    expect(uploads.length).toBe(1);
  });

  it("a finished upload with a missing platform is not called posted", async () => {
    const id = clip({ status: "posting", attempt: attempt() });
    onStatus = () => json({ status: "completed", total: 2, results: [{ platform: "tiktok", success: true }] });
    await run();
    expect(get(id).status).toBe("failed");
    expect(get(id).error).toMatch(/^youtube: .*no result/);
  });

  it("a clear rejection fails right away and can be retried", async () => {
    const id = clip();
    onUpload = () => json({ success: false, message: "Plan does not include TikTok" }, 403);
    await run();
    expect(get(id)).toMatchObject({ status: "failed", attempt: null });
    expect(get(id).error).toContain("Plan does not include TikTok");
  });
});

describe("shorts posting: interruptions", () => {
  it.each([["connection lost", () => Promise.reject(new Error("reset"))], ["server error", () => new Response("oops", { status: 502 })]])(
    "%s: looks the post up instead of resending", async (_n, reply) => {
      const id = clip();
      onUpload = reply as () => Promise<Response>;
      await run();
      expect(get(id).status).toBe("posting");
      onStatus = () => json({ status: "completed", results: [{ platform: "tiktok", success: true }, { platform: "youtube", success: true }] });
      await run(NOW + MIN);
      expect(get(id).status).toBe("posted");
      expect(uploads.length).toBe(1);
    });

  it("picks up a clip left on 'posting' by a restart", async () => {
    const id = clip({ status: "posting", attempt: attempt({ startedAt: iso(NOW - 600 * MIN) }) });
    onStatus = () => json({ status: "completed", results: [{ platform: "tiktok", success: true }, { platform: "youtube", success: true }] });
    await run();
    expect(get(id).status).toBe("posted");
  });

  it("never confirmed: asks the user, and Retry reuses the same key", async () => {
    const id = clip({ status: "posting", attempt: attempt({ startedAt: iso(NOW - 31 * MIN) }) });
    onStatus = () => json({ error: "nope" }, 404);
    await run();
    expect(get(id)).toMatchObject({ status: "failed", attempt: { unconfirmed: true } });
    expect(get(id).error).toContain("Mark posted");
    posting.retryPost(id);
    await run(Date.now());
    expect(uploads).toMatchObject([{ id: "r1", key: "r1" }]);
    expect(get(id).status).toBe("posting");
  });

  it("Retry on an unconfirmed post that did go live does not upload again", async () => {
    const id = clip({ status: "failed", attempt: attempt({ unconfirmed: true }) });
    posting.retryPost(id);
    onStatus = () => json({ status: "completed", results: [{ platform: "tiktok", success: true }, { platform: "youtube", success: true }] });
    await run(Date.now());
    expect(uploads.length).toBe(0);
    expect(get(id).status).toBe("posted");
  });

  it("being offline is not treated as a failed post", async () => {
    const id = clip({ status: "posting", attempt: attempt({ startedAt: iso(NOW - 120 * MIN) }) });
    onStatus = () => Promise.reject(new Error("offline"));
    await run();
    expect(get(id).status).toBe("posting");
  });

  it("a 'posting' clip saved by the old version is released", async () => {
    const id = clip({ status: "posting" });
    await run();
    expect(get(id).status).toBe("failed");
    expect(uploads.length).toBe(0);
  });
});

describe("shorts posting: missed slots", () => {
  it("posts the on-time clip and spreads missed ones over the next free slots", async () => {
    const old1 = clip({ scheduledFor: iso(new Date(2026, 11, 21, 12, 30).getTime()) });
    const old2 = clip({ scheduledFor: iso(new Date(2026, 11, 21, 19, 0).getTime()) });
    const onTime = clip({ scheduledFor: iso(new Date(2026, 11, 22, 12, 30).getTime()) });
    await run();
    expect(uploads.length).toBe(1);
    expect(get(onTime).status).toBe("posting");
    expect(get(old1)).toMatchObject({ status: "scheduled", scheduledFor: iso(new Date(2026, 11, 22, 19, 0).getTime()) });
    expect(get(old2)).toMatchObject({ status: "scheduled", scheduledFor: iso(new Date(2026, 11, 23, 12, 30).getTime()) });
    expect(get(old1).note).toMatch(/closed/);
  });

  it("keeps missed clips apart even with no posting times set", async () => {
    store.saveSettings({ postTimes: [] });
    const ids = [1, 2, 3].map(() => clip({ scheduledFor: iso(NOW - 600 * MIN) }));
    await run();
    const t = ids.map((id) => new Date(get(id).scheduledFor!).getTime()).sort((a, b) => a - b);
    expect(uploads.length).toBe(0);
    expect(t[1] - t[0]).toBeGreaterThanOrEqual(60 * MIN);
    expect(t[2] - t[1]).toBeGreaterThanOrEqual(60 * MIN);
  });

  it("manual mode still just marks clips due", async () => {
    store.saveSettings({ publisher: "manual" });
    const id = clip({ scheduledFor: iso(NOW - 600 * MIN) });
    await run();
    expect(get(id).status).toBe("due");
    expect(uploads.length).toBe(0);
  });
});
