import { z } from "zod";
import { requireContext, ok } from "@/lib/request";
import { ApiError, toProblemResponse } from "@/lib/errors";
import { getSettings, saveSettings, PLATFORMS } from "@/lib/shorts/store";

const Body = z.object({
  gameName: z.string().min(1).max(80),
  gameDescription: z.string().max(1000),
  cta: z.string().max(80),
  link: z.string().max(300),
  hashtags: z.array(z.string().regex(/^#\S+$/)).max(15),
  clipSeconds: z.number().int().min(6).max(90),
  clipsPerVideo: z.number().int().min(1).max(20),
  layout: z.enum(["auto", "blur", "zoom", "crop"]),
  processInbox: z.boolean(),
  autoApprove: z.boolean(),
  postTimes: z.array(z.string().regex(/^\d{1,2}:\d{2}$/)).max(12),
  platforms: z.array(z.enum(PLATFORMS)).min(1),
  publisher: z.enum(["manual", "uploadpost"]),
  uploadPostUser: z.string().max(100),
}).partial();

export async function GET() {
  try {
    await requireContext();
    return ok({ settings: getSettings() });
  } catch (e) { return toProblemResponse(e); }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requireContext();
    const parsed = Body.safeParse(await req.json());
    if (!parsed.success) throw new ApiError(400, "invalid_request", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return ok({ settings: saveSettings({ ...parsed.data, orgId: ctx.orgId }) });
  } catch (e) { return toProblemResponse(e); }
}
