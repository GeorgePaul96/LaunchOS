import { z } from "zod";
import { requireContext, ok } from "@/lib/request";
import { ApiError, toProblemResponse } from "@/lib/errors";
import { getClip, updateClip } from "@/lib/shorts/store";
import { rerender, tick } from "@/lib/shorts/engine";
import { approveClip, retryPost } from "@/lib/shorts/posting";
import { publicClip } from "@/lib/shorts/publisher";

const Body = z.object({
  action: z.enum(["update", "approve", "unschedule", "reject", "post_now", "mark_posted", "retry"]),
  hook: z.string().min(1).max(80).optional(),
  title: z.string().max(100).optional(),
  caption: z.string().max(2000).optional(),
  hashtags: z.array(z.string()).max(15).optional(),
  scheduledFor: z.string().datetime().optional(),
});

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireContext();
    const { id } = await params;
    const clip = getClip(id);
    if (!clip) throw new ApiError(404, "not_found", "Clip not found");
    const parsed = Body.safeParse(await req.json());
    if (!parsed.success) throw new ApiError(400, "invalid_request", parsed.error.issues.map((i) => i.message).join("; "));
    const b = parsed.data;
    if (clip.status === "rendering" || clip.status === "posting") throw new ApiError(409, "busy", `Clip is ${clip.status}`);

    switch (b.action) {
      case "update": {
        const hookChanged = b.hook !== undefined && b.hook !== clip.hook;
        updateClip(id, {
          ...(b.hook !== undefined && { hook: b.hook }),
          ...(b.title !== undefined && { title: b.title }),
          ...(b.caption !== undefined && { caption: b.caption }),
          ...(b.hashtags !== undefined && { hashtags: b.hashtags.filter((t) => t.startsWith("#")) }),
        });
        if (hookChanged) rerender(id); // the hook is burned into the video
        break;
      }
      case "approve": approveClip(id, b.scheduledFor ? new Date(b.scheduledFor) : undefined); break;
      case "unschedule": updateClip(id, { status: "review", scheduledFor: null, note: null }); break;
      case "reject": updateClip(id, { status: "rejected", scheduledFor: null }); break;
      case "post_now": approveClip(id, new Date()); await tick(); break;
      case "mark_posted": updateClip(id, { status: "posted", postedAt: new Date().toISOString(), error: null, note: null, attempt: null }); break;
      case "retry":
        if (!clip.file) rerender(id);
        else { retryPost(id); await tick(); }
        break;
    }
    return ok({ clip: publicClip(getClip(id)!) });
  } catch (e) { return toProblemResponse(e); }
}
