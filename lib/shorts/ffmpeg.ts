import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";

// FFMPEG_PATH wins; otherwise the binary bundled by the `ffmpeg-static` npm package.
export function ffmpegPath(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  // Bundlers rewrite the package's own path, so also look in node_modules directly.
  const local = join(process.cwd(), "node_modules", "ffmpeg-static", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  if (existsSync(local)) return local;
  try {
    const p = createRequire(import.meta.url)("ffmpeg-static") as string | null;
    if (p && existsSync(p)) return p;
  } catch { /* fall through */ }
  throw new Error("ffmpeg not found: run `npm install` or set FFMPEG_PATH");
}

export interface RunResult { code: number; stdout: string; stderr: string }

export function runFfmpeg(args: string[], opts: { onStderr?: (chunk: string) => void } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), ["-hide_banner", "-nostdin", ...args], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => {
      const s = d.toString();
      stderr += s;
      if (stderr.length > 2_000_000) stderr = stderr.slice(-200_000); // keep memory bounded
      opts.onStderr?.(s);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export async function runOrThrow(args: string[]): Promise<RunResult> {
  const r = await runFfmpeg(args);
  if (r.code !== 0) throw new Error(`ffmpeg failed (${r.code}): ${r.stderr.split("\n").slice(-8).join("\n")}`);
  return r;
}

export interface ProbeInfo { duration: number; width: number; height: number; hasAudio: boolean; fps: number }

// Parses `ffmpeg -i` banner output (avoids needing a separate ffprobe binary).
export function parseProbe(stderr: string): ProbeInfo {
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  const videoLine = stderr.split("\n").find((l) => /Stream #.*Video:/.test(l)) ?? "";
  const wh = /\b(\d{2,5})x(\d{2,5})\b/.exec(videoLine);
  const fpsM = /(\d+(?:\.\d+)?) fps/.exec(videoLine);
  let width = wh ? Number(wh[1]) : 0;
  let height = wh ? Number(wh[2]) : 0;
  // Phone recordings often store landscape pixels + a 90° rotation tag.
  if (/rotation of -?90|rotate\s*:\s*-?90|rotate\s*:\s*270/.test(stderr)) [width, height] = [height, width];
  return { duration, width, height, hasAudio: /Stream #.*Audio:/.test(stderr), fps: fpsM ? Number(fpsM[1]) : 30 };
}

export async function probe(file: string): Promise<ProbeInfo> {
  const r = await runFfmpeg(["-i", file]); // exits 1 (no output) — that's expected
  const info = parseProbe(r.stderr);
  if (!info.duration || !info.width) throw new Error("Could not read video (is it a valid video file?)");
  return info;
}

// Escapes a Windows path for use inside an ffmpeg filtergraph option value.
export function filterPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}
