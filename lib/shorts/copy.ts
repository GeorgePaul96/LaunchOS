// Hooks, titles and captions for each clip. Goes through the AI gateway (cost ledger + budget);
// with no ANTHROPIC_API_KEY the mock provider answers "mock", so we fall back to a rotation of
// proven short-form hook patterns — the machine still produces postable output offline.
import type { DB } from "@/db/client";
import { run as runAI } from "@/lib/ai/gateway";
import type { AIProvider } from "@/lib/ai/provider";
import type { Highlight } from "./analyze";
import type { ShortsSettings } from "./store";

export interface ClipCopy { hook: string; title: string; caption: string; hashtags: string[] }

const HOOKS = [
  "Wait for the last shot",
  "This shouldn't have worked",
  "Rate this run 1-10",
  "You can't beat this. Prove me wrong",
  "POV: the timing finally clicks",
  "Watch till the end",
  "The most satisfying {game} moment",
  "I wasn't ready for this",
  "How is this even possible?",
  "Only 1% get this far",
];
const CAPTIONS = [
  "Could you pull this off? Drop your best score below.",
  "This is why I can't stop playing {game}.",
  "Tag someone who'd miss this.",
  "Timing is everything. How far would you get?",
  "Clean. Way too clean.",
];

export function templateCopy(s: ShortsSettings, i: number): ClipCopy {
  const fill = (t: string) => t.replaceAll("{game}", s.gameName);
  const hook = fill(HOOKS[i % HOOKS.length]);
  return {
    hook,
    title: `${hook} #shorts`.slice(0, 95),
    caption: fill(CAPTIONS[i % CAPTIONS.length]) + (s.link ? `\nPlay ${s.gameName}: ${s.link}` : ""),
    hashtags: s.hashtags,
  };
}

const SCHEMA = {
  type: "object",
  properties: {
    clips: {
      type: "array",
      items: {
        type: "object",
        properties: {
          hook: { type: "string" },
          title: { type: "string" },
          caption: { type: "string" },
          hashtags: { type: "array", items: { type: "string" } },
        },
        required: ["hook", "title", "caption", "hashtags"],
        additionalProperties: false,
      },
    },
  },
  required: ["clips"],
  additionalProperties: false,
};

export async function writeCopy(
  db: DB, orgId: string, s: ShortsSettings, highlights: Highlight[], offset: number, provider?: AIProvider,
): Promise<ClipCopy[]> {
  const fallback = highlights.map((_, i) => templateCopy(s, offset + i));
  try {
    const clipLines = highlights.map((h, i) =>
      `Clip ${i + 1}: ${Math.round(h.end - h.start)}s long, action intensity ${Math.round(h.score * 100)}/100, biggest moment at ${Math.round(h.peakAt)}s.`,
    ).join("\n");
    const res = await runAI(db, {
      orgId, feature: "shorts_copy", task: "generate", provider, maxTokens: 2000,
      system:
        `You write copy for vertical short-form gameplay videos (TikTok, Reels, YouTube Shorts) that promote a game. ` +
        `Goal: stop the scroll in the first second, maximize watch-through and comments, and drive installs. ` +
        `Rules: hook = on-screen text, max 7 words, no emoji, creates curiosity or a challenge (never generic like "Check this out"). ` +
        `Every clip must use a DIFFERENT angle (challenge, wait-for-it, satisfaction, fail/clutch, rate-this, POV, skill flex, question). ` +
        `title = YouTube Shorts title under 80 chars. caption = 1-2 short lines that invite a comment; mention the game naturally` +
        `${s.link ? ` and end with "Play ${s.gameName}: ${s.link}"` : ""}. hashtags = 4-6 tags starting with #, always include the brand tags given.`,
      messages: [{
        role: "user",
        content: `Game: ${s.gameName}\nAbout the game: ${s.gameDescription}\nBrand hashtags: ${s.hashtags.join(" ")}\n` +
          `Write copy for these ${highlights.length} clips, in order:\n${clipLines}`,
      }],
      jsonSchema: SCHEMA,
    });
    const clips = (res.json as { clips?: Partial<ClipCopy>[] } | undefined)?.clips ?? [];
    return fallback.map((fb, i) => {
      const c = clips[i];
      const usable = c && typeof c.hook === "string" && c.hook.length > 3 && c.hook !== "mock";
      if (!usable) return fb;
      const tags = Array.isArray(c.hashtags) ? c.hashtags.filter((t) => typeof t === "string" && t.startsWith("#") && t.length > 2) : [];
      return {
        hook: c.hook!.slice(0, 60),
        title: (c.title && c.title !== "mock" ? c.title : fb.title).slice(0, 95),
        caption: c.caption && c.caption !== "mock" ? c.caption : fb.caption,
        hashtags: tags.length ? Array.from(new Set([...s.hashtags.slice(0, 2), ...tags])).slice(0, 8) : fb.hashtags,
      };
    });
  } catch {
    return fallback; // budget exceeded / provider down: still ship clips
  }
}
