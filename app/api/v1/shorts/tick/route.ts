import { ok } from "@/lib/request";
import { ApiError, toProblemResponse } from "@/lib/errors";
import { verifyTickToken } from "@/lib/shorts/cron";
import { tick } from "@/lib/shorts/engine";

export const dynamic = "force-dynamic";

// Internal heartbeat (called by lib/shorts/cron.ts). Auth: HMAC of SESSION_SECRET in x-shorts-token.
export async function POST(req: Request) {
  try {
    if (!verifyTickToken(req.headers.get("x-shorts-token"))) throw new ApiError(401, "unauthorized", "Bad tick token");
    await tick();
    return ok({ ok: true });
  } catch (e) { return toProblemResponse(e); }
}
