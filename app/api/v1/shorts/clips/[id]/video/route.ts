import { createReadStream, existsSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { requireContext } from "@/lib/request";
import { ApiError, toProblemResponse } from "@/lib/errors";
import { getClip } from "@/lib/shorts/store";

export const dynamic = "force-dynamic";

// Streams the rendered short with HTTP Range support (so <video> can seek). ?download=1 → attachment.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireContext();
    const { id } = await params;
    const clip = getClip(id);
    if (!clip?.file || !existsSync(clip.file)) throw new ApiError(404, "not_found", "Video not rendered");
    const size = statSync(clip.file).size;
    const headers: Record<string, string> = { "content-type": "video/mp4", "accept-ranges": "bytes", "cache-control": "no-store" };
    if (new URL(req.url).searchParams.get("download")) {
      const safe = clip.hook.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 40) || id;
      headers["content-disposition"] = `attachment; filename="${safe}.mp4"`;
    }
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get("range") ?? "");
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
      return new Response(Readable.toWeb(createReadStream(clip.file, { start, end })) as ReadableStream, {
        status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
      });
    }
    return new Response(Readable.toWeb(createReadStream(clip.file)) as ReadableStream, {
      status: 200, headers: { ...headers, "content-length": String(size) },
    });
  } catch (e) { return toProblemResponse(e); }
}
