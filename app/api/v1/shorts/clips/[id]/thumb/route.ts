import { existsSync, readFileSync } from "node:fs";
import { requireContext } from "@/lib/request";
import { ApiError, toProblemResponse } from "@/lib/errors";
import { getClip } from "@/lib/shorts/store";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireContext();
    const { id } = await params;
    const clip = getClip(id);
    if (!clip?.thumb || !existsSync(clip.thumb)) throw new ApiError(404, "not_found", "No thumbnail");
    return new Response(readFileSync(clip.thumb), { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
  } catch (e) { return toProblemResponse(e); }
}
