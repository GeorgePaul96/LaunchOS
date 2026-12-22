// Picks the next free posting slot. Slots are local "HH:MM" times; each holds one clip, so a
// backlog of approved clips drips out at a steady, algorithm-friendly cadence.
export function nextFreeSlot(times: string[], taken: string[], now: Date = new Date(), minLeadMs = 2 * 60_000): Date {
  const parsed = times
    .map((t) => /^(\d{1,2}):(\d{2})$/.exec(t.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => [Number(m[1]), Number(m[2])] as const)
    .filter(([h, m]) => h < 24 && m < 60)
    .sort((a, b) => a[0] * 60 + a[1] - (b[0] * 60 + b[1]));
  if (parsed.length === 0) {
    // No posting times set: go out soon, but keep clips an hour apart.
    let t = now.getTime() + minLeadMs;
    for (const x of taken.map((v) => new Date(v).getTime()).sort((a, b) => a - b)) if (Math.abs(t - x) < 3600_000) t = x + 3600_000;
    return new Date(t);
  }
  const takenSet = new Set(taken.map((t) => new Date(t).getTime()));
  for (let day = 0; day < 365; day++) {
    for (const [h, m] of parsed) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, h, m, 0, 0);
      if (d.getTime() < now.getTime() + minLeadMs) continue;
      if (!takenSet.has(d.getTime())) return d;
    }
  }
  return new Date(now.getTime() + minLeadMs);
}
