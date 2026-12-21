import { requireContext, ok } from "@/lib/request";
import { toProblemResponse } from "@/lib/errors";
import { DIRS, getSettings, listClips, listSources, saveSettings } from "@/lib/shorts/store";
import { status, tick } from "@/lib/shorts/engine";
import { publicClip, uploadPostConfigured } from "@/lib/shorts/publisher";

export const dynamic = "force-dynamic";

// Overview for the dashboard. Polling it also drives the machine (inbox scan, processing, posting).
export async function GET() {
  try {
    const ctx = await requireContext();
    if (getSettings().orgId !== ctx.orgId) saveSettings({ orgId: ctx.orgId }); // the cron acts for this org
    await tick();
    return ok({
      settings: getSettings(),
      sources: listSources().map(({ file, ...s }) => s),
      clips: listClips().map(publicClip),
      status: status(),
      uploadPostConfigured: uploadPostConfigured(),
      inboxPath: DIRS.inbox,
    });
  } catch (e) { return toProblemResponse(e); }
}
