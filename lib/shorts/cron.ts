// A once-a-minute heartbeat that calls POST /api/v1/shorts/tick on this same server, so the
// inbox gets processed and scheduled clips get posted even when no browser tab is open.
// It calls over HTTP (instead of importing the engine) so all DB access stays in the request
// module graph — PGlite allows only one instance per data dir.
import { createHmac, timingSafeEqual } from "node:crypto";
import { sessionSecret } from "@/lib/auth";

export function tickToken(): string {
  return createHmac("sha256", sessionSecret()).update("shorts-tick").digest("hex");
}

export function verifyTickToken(t: string | null): boolean {
  if (!t) return false;
  const a = Buffer.from(t), b = Buffer.from(tickToken());
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startShortsCron(): void {
  const g = globalThis as unknown as { __shortsCron?: NodeJS.Timeout };
  if (g.__shortsCron || process.env.SHORTS_CRON === "off") return;
  const base = process.env.SHORTS_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`;
  const ping = () => {
    fetch(`${base}/api/v1/shorts/tick`, { method: "POST", headers: { "x-shorts-token": tickToken() } }).catch(() => {});
  };
  setTimeout(ping, 20_000);
  g.__shortsCron = setInterval(ping, 60_000);
}
