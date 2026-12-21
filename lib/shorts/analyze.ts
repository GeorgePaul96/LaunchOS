// Highlight detection for gameplay footage. Gameplay usually has no commentary, so instead of
// transcripts we score every second on (a) visual action — ffmpeg scene-change score, i.e. how
// much the picture moves — and (b) audio energy + sudden loudness spikes (hits, goals, combos).
// The clip window is placed so the peak lands ~2s in: the first seconds decide retention.
import { runFfmpeg } from "./ffmpeg";

export interface Signals { motion: number[]; loudness: number[] } // per second; loudness in dBFS

export async function extractSignals(file: string, duration: number, hasAudio: boolean): Promise<Signals> {
  const secs = Math.max(1, Math.ceil(duration));
  const motionP = runFfmpeg([
    "-i", file, "-an",
    "-vf", "fps=4,scale=256:-2,select='gte(scene,0)',metadata=print:key=lavfi.scene_score:file=-",
    "-f", "null", "-",
  ]);
  const audioP = hasAudio
    ? runFfmpeg([
        "-i", file, "-vn",
        "-af", "aresample=16000,asetnsamples=n=8000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
        "-f", "null", "-",
      ])
    : Promise.resolve(null);
  const [m, a] = await Promise.all([motionP, audioP]);
  const motion = bucket(parseMetadata(m.stdout, "lavfi.scene_score"), secs, "mean", 0);
  const loudness = a
    ? bucket(parseMetadata(a.stdout, "lavfi.astats.Overall.RMS_level"), secs, "mean", -90)
    : new Array(secs).fill(-90);
  return { motion, loudness };
}

// Parses `metadata=print` output: "frame:N pts:N pts_time:T" followed by "key=value".
export function parseMetadata(out: string, key: string): { t: number; v: number }[] {
  const res: { t: number; v: number }[] = [];
  let t = 0;
  for (const line of out.split(/\r?\n/)) {
    const pt = /pts_time:(-?[\d.]+)/.exec(line);
    if (pt) { t = Number(pt[1]); continue; }
    if (line.startsWith(key + "=")) {
      const raw = line.slice(key.length + 1).trim();
      const v = raw === "-inf" ? -90 : Number(raw);
      if (Number.isFinite(v)) res.push({ t, v });
    }
  }
  return res;
}

function bucket(points: { t: number; v: number }[], secs: number, _agg: "mean", empty: number): number[] {
  const sum = new Array(secs).fill(0);
  const n = new Array(secs).fill(0);
  for (const p of points) {
    const i = Math.min(secs - 1, Math.max(0, Math.floor(p.t)));
    sum[i] += p.v; n[i] += 1;
  }
  return sum.map((s, i) => (n[i] ? s / n[i] : empty));
}

// Rank-normalize to 0..1 (robust to outliers and to differing loudness between recordings).
export function rankNormalize(xs: number[]): number[] {
  if (xs.length === 0) return [];
  const sorted = [...xs].sort((a, b) => a - b);
  const max = sorted.length - 1 || 1;
  if (sorted[0] === sorted[sorted.length - 1]) return xs.map(() => 0);
  return xs.map((x) => {
    let lo = 0, hi = sorted.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < x) lo = mid + 1; else hi = mid; }
    return lo / max;
  });
}

function smooth(xs: number[], radius: number): number[] {
  return xs.map((_, i) => {
    let s = 0, n = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(xs.length - 1, i + radius); j++) { s += xs[j]; n++; }
    return s / n;
  });
}

export function scoreSeconds(sig: Signals): number[] {
  const motion = rankNormalize(sig.motion);
  const hasAudio = sig.loudness.some((v) => v > -89);
  const loud = hasAudio ? rankNormalize(sig.loudness) : sig.loudness.map(() => 0);
  // spike = jump vs the previous 3 seconds (an impact, a goal sound, a combo)
  const spikeRaw = sig.loudness.map((v, i) => {
    const prev = sig.loudness.slice(Math.max(0, i - 3), i);
    if (!prev.length) return 0;
    return Math.max(0, v - prev.reduce((a, b) => a + b, 0) / prev.length);
  });
  const spike = hasAudio ? rankNormalize(spikeRaw) : spikeRaw.map(() => 0);
  const w = hasAudio ? { m: 0.45, l: 0.3, s: 0.25 } : { m: 1, l: 0, s: 0 };
  return smooth(motion.map((m, i) => w.m * m + w.l * loud[i] + w.s * spike[i]), 1);
}

export interface Highlight { start: number; end: number; score: number; peakAt: number }

export function pickHighlights(
  scores: number[],
  duration: number,
  opts: { clipSeconds: number; count: number; hookLead?: number; minGap?: number },
): Highlight[] {
  const len = Math.min(opts.clipSeconds, duration);
  const lead = opts.hookLead ?? 2;
  const gap = opts.minGap ?? 2;
  if (duration <= opts.clipSeconds + 1) {
    const peak = scores.indexOf(Math.max(...scores, 0));
    return [{ start: 0, end: duration, score: mean(scores), peakAt: Math.max(0, peak) }];
  }
  const order = scores.map((s, i) => [s, i] as const).sort((a, b) => b[0] - a[0]);
  const chosen: Highlight[] = [];
  for (const [peakScore, p] of order) {
    if (chosen.length >= opts.count) break;
    const start = Math.max(0, Math.min(duration - len, p - lead));
    const end = start + len;
    if (chosen.some((c) => start < c.end + gap && end > c.start - gap)) continue;
    const win = scores.slice(Math.floor(start), Math.ceil(end));
    const score = 0.6 * mean(win) + 0.4 * peakScore;
    // drop dead footage (menus, loading screens) once we have at least one good clip
    if (chosen.length > 0 && score < 0.3) continue;
    chosen.push({ start: round(start), end: round(end), score: round(score), peakAt: round(p - start) });
  }
  return chosen.sort((a, b) => b.score - a.score);
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const round = (x: number) => Math.round(x * 100) / 100;
