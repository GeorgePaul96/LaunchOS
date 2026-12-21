import { createWriteStream, unlinkSync } from "node:fs";
import { join, basename, extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { requireContext, ok } from "@/lib/request";
import { ApiError, toProblemResponse } from "@/lib/errors";
import { DIRS, ensureDirs, newId, saveSettings } from "@/lib/shorts/store";
import { ingestFile, tick, VIDEO_EXT } from "@/lib/shorts/engine";

export const dynamic = "force-dynamic";

// Upload one gameplay video as the raw request body (streamed to disk — files can be GBs).
// Send the original file name in `x-filename`. (Excluded from middleware so the body isn't buffered.)
export async function POST(req: Request) {
  let tmp: string | null = null;
  try {
    const ctx = await requireContext();
    const name = basename(decodeURIComponent(req.headers.get("x-filename") ?? "gameplay.mp4")).slice(0, 150);
    if (!VIDEO_EXT.has(extname(name).toLowerCase())) throw new ApiError(400, "invalid_request", `Unsupported file type: ${name}`);
    if (!req.body) throw new ApiError(400, "invalid_request", "Empty body");
    ensureDirs();
    tmp = join(DIRS.root, `${newId("up")}.part`);
    await pipeline(Readable.fromWeb(req.body as any), createWriteStream(tmp));
    const src = ingestFile(tmp, name, true);
    tmp = null;
    saveSettings({ orgId: ctx.orgId });
    await tick();
    return ok({ source: { id: src.id, name: src.name, status: src.status } }, 202);
  } catch (e) {
    if (tmp) { try { unlinkSync(tmp); } catch { /* ignore */ } }
    return toProblemResponse(e);
  }
}
