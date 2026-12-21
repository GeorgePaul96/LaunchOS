// Renders one 1080x1920 short: vertical framing, burned-in hook text, end-card CTA, optional
// logo watermark (.shorts/brand/logo.png), loudness normalized for social (-14 LUFS).
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { filterPath, runOrThrow } from "./ffmpeg";
import { DIRS, type Layout } from "./store";

const W = 1080, H = 1920;

export function fontFile(): string {
  const candidates = [process.env.SHORTS_FONT, "C:/Windows/Fonts/impact.ttf", "C:/Windows/Fonts/arialbd.ttf",
    "/System/Library/Fonts/Supplemental/Impact.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error("No font found for captions; set SHORTS_FONT to a .ttf file");
}

// drawtext can't render emoji or wrap lines: strip non-BMP symbols and hard-wrap.
export function wrapText(text: string, maxChars: number): string {
  const clean = text.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "").replace(/\s+/g, " ").trim();
  const lines: string[] = [];
  let cur = "";
  for (const word of clean.split(" ")) {
    if (cur && (cur + " " + word).length > maxChars) { lines.push(cur); cur = word; }
    else cur = cur ? cur + " " + word : word;
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 4).join("\n");
}

export function resolveLayout(layout: Layout, srcW: number, srcH: number): Exclude<Layout, "auto"> {
  if (layout !== "auto") return layout;
  return srcW / srcH <= 0.7 ? "crop" : "zoom"; // vertical phone footage → fill; landscape → zoomed center + blur
}

export interface RenderSpec {
  input: string;
  output: string;
  thumb: string;
  start: number;
  duration: number;
  peakAt: number;
  hook: string;
  cta: string;
  layout: Layout;
  srcW: number;
  srcH: number;
  hasAudio: boolean;
  workDir: string;
}

export function buildFilter(spec: RenderSpec, font: string, logo: string | null): string {
  const layout = resolveLayout(spec.layout, spec.srcW, spec.srcH);
  const parts: string[] = [];
  if (layout === "crop") {
    parts.push(`[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1[base]`);
  } else {
    // Blurred, darkened copy fills the frame; the sharp gameplay sits in the middle.
    const fg = layout === "zoom"
      ? `scale=-2:${Math.round(H * 0.62)},crop='min(iw,${W})':ih`
      : `scale=${W}:${H}:force_original_aspect_ratio=decrease`;
    parts.push(`[0:v]split=2[bgsrc][fgsrc]`);
    parts.push(`[bgsrc]scale=${W / 4}:${H / 4}:force_original_aspect_ratio=increase,crop=${W / 4}:${H / 4},boxblur=12:2,eq=brightness=-0.12,scale=${W}:${H},setsar=1[bg]`);
    parts.push(`[fgsrc]${fg},setsar=1[fg]`);
    parts.push(`[bg][fg]overlay=(W-w)/2:(H-h)/2[base]`);
  }
  let last = "base";
  if (logo) {
    parts.push(`movie='${filterPath(logo)}',scale=180:-1,format=rgba,colorchannelmixer=aa=0.85[logo]`);
    parts.push(`[${last}][logo]overlay=W-w-40:H*0.86[wm]`);
    last = "wm";
  }
  const f = filterPath(font);
  const ctaFrom = Math.max(0, spec.duration - 3).toFixed(2);
  // One drawtext per line so every line is centered on its own (works on any ffmpeg version).
  // Text goes through files, never inline, so quotes/colons in a hook can't break the filtergraph.
  const lines = (name: string, text: string, maxChars: number, fontsize: number, y0: number, style: string, extra = "") =>
    wrapText(text, maxChars).split("\n").map((line, i) => {
      const file = join(spec.workDir, `${name}${i}.txt`);
      writeFileSync(file, line);
      return `drawtext=fontfile='${f}':expansion=none:textfile='${filterPath(file)}':fontsize=${fontsize}:${style}:` +
        `x=(w-text_w)/2:y=${y0}+${i}*${Math.round(fontsize * 1.25)}${extra}`;
    });
  const draws = [
    ...lines("hook", spec.hook.toUpperCase(), 18, 84, Math.round(H * 0.1), "fontcolor=white:borderw=6:bordercolor=black"),
    ...lines("cta", spec.cta, 24, 64, Math.round(H * 0.74), "fontcolor=black:box=1:boxcolor=0xFFD400@0.95:boxborderw=22", `:enable='gte(t,${ctaFrom})'`),
    `fade=t=out:st=${Math.max(0, spec.duration - 0.4).toFixed(2)}:d=0.4`,
    "format=yuv420p",
  ];
  parts.push(`[${last}]${draws.join(",")}[v]`);
  return parts.join(";");
}

export async function renderClip(spec: RenderSpec): Promise<void> {
  const logoPath = join(DIRS.brand, "logo.png");
  const filter = buildFilter(spec, fontFile(), existsSync(logoPath) ? logoPath : null);
  const args = [
    "-y", "-ss", spec.start.toFixed(2), "-t", spec.duration.toFixed(2), "-i", spec.input,
    "-filter_complex", filter, "-map", "[v]",
  ];
  if (spec.hasAudio) {
    args.push("-map", "0:a:0", "-af",
      `loudnorm=I=-14:TP=-1.5:LRA=11,afade=t=out:st=${Math.max(0, spec.duration - 0.4).toFixed(2)}:d=0.4`,
      "-c:a", "aac", "-b:a", "160k", "-ar", "48000");
  }
  args.push("-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-profile:v", "high",
    "-movflags", "+faststart", "-shortest", spec.output);
  await runOrThrow(args);
  // Thumbnail = the peak moment (what the algorithm/cover picker should show).
  await runOrThrow(["-y", "-ss", Math.min(spec.peakAt, spec.duration - 0.1).toFixed(2), "-i", spec.output,
    "-frames:v", "1", "-vf", "scale=360:-2", spec.thumb]);
}
