import { z } from "zod";
import { rmSync } from "node:fs";
import { requireContext, ok } from "@/lib/request";
import { ApiError, toProblemResponse } from "@/lib/errors";
import { deleteClipFiles, getClip, getSource, sourceDir, updateSource } from "@/lib/shorts/store";
import { status, tick } from "@/lib/shorts/engine";

const Body = z.object({ action: z.enum(["retry", "delete"]) });

// Retry a failed video, or delete a video together with its clips.
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireContext();
    const { id } = await params;
    if (!/^src_[a-f0-9]+$/.test(id)) throw new ApiError(404, "not_found", "Video not found");
    const src = getSource(id);
    if (!src) throw new ApiError(404, "not_found", "Video not found");
    const parsed = Body.safeParse(await req.json());
    if (!parsed.success) throw new ApiError(400, "invalid_request", "action must be retry or delete");
    if (status().processing === id) throw new ApiError(409, "busy", "This video is being processed right now");
    if (src.clipIds.some((c) => getClip(c)?.status === "posting")) throw new ApiError(409, "busy", "A clip from this video is being posted right now");
    if (parsed.data.action === "retry") {
      for (const c of src.clipIds) deleteClipFiles(c);
      updateSource(id, { status: "queued", error: null, progress: "", clipIds: [] });
      await tick();
      return ok({ source: { id, status: "queued" } });
    }
    for (const c of src.clipIds) deleteClipFiles(c);
    rmSync(sourceDir(id), { recursive: true, force: true });
    return ok({ deleted: true });
  } catch (e) { return toProblemResponse(e); }
}
