// Who holds the floor in a double drop, two bars at a time.
//
// `Analysis.barBass` can't say: it is measured on the whole record, so a bar
// with a kick and no bassline reads 1.0 (a real pair answered a full drop with
// a bare kick, 30 dB down). The music and drum stems can.

/** Bars per slot, and slots in the 16 bars after the shared drop. */
export const SLOT_BARS = 2;
export const SLOTS = 8;

/**
 * "in": the incoming's kit and bassline (as the drop lands). "bass": its drop
 * has no bassline here, the outgoing's plays under it. "thin": nor a kit, so
 * the outgoing's plays too. "answer": the outgoing's bassline and lead alone,
 * over the incoming's kit.
 */
export type Floor = "in" | "bass" | "thin" | "answer";

export interface Weight {
  bass: number;
  top: number;
  drums: number;
}

const db = (e: number, n: number) => 10 * Math.log10(e / Math.max(1, n) + 1e-12);

/** Bass (under ~110 Hz) and top of a stretch of the music stem, and its drums, in dB. */
export function weigh(music: Float32Array, drums: Float32Array, sampleRate: number, gainDb = 0): Weight {
  const k = 1 - Math.exp((-2 * Math.PI * 110) / sampleRate);
  let [l1, l2, b, t, d] = [0, 0, 0, 0, 0];
  for (const v of music) {
    l1 += k * (v - l1);
    l2 += k * (l1 - l2);
    b += l2 * l2;
    t += (v - l1) * (v - l1);
  }
  for (const v of drums) d += v * v;
  return { bass: db(b, music.length) + gainDb, top: db(t, music.length) + gainDb, drums: db(d, drums.length) + gainDb };
}

/** Clearly missing something the other one has. */
const LACKS_DB = 9;

export function floorPlan(out: readonly Weight[], inn: readonly Weight[], answers = true): Floor[] {
  const n = Math.min(SLOTS, out.length, inn.length);
  // What counts as a full bassline in this pair (real ones sit at -9 to -20 dB).
  const full = Math.max(-30, ...out.slice(0, n).map((w) => w.bass), ...inn.slice(0, n).map((w) => w.bass));
  const plan = Array.from({ length: SLOTS }, (_, i): Floor => {
    // The last two bars are the outgoing's fade.
    if (i >= n || i === SLOTS - 1) return "in";
    const [a, b] = [out[i]!, inn[i]!];
    if (a.bass < b.bass + LACKS_DB || a.bass < full - 9) return "in";
    return a.drums >= b.drums + LACKS_DB ? "thin" : "bass";
  });
  if (!answers) return plan;
  // Two answers at most, never next to each other or to bars it already carries, the later pair first (the first bars are the shared drop's).
  const lent = (i: number) => plan[i] === "bass" || plan[i] === "thin";
  const fits = (i: number) => plan[i] === "in" && !lent(i - 1) && !lent(i + 1) && i < n && out[i]!.bass >= full - 6 && out[i]!.top >= inn[i]!.top - 4 && inn[i]!.drums >= out[i]!.drums - LACKS_DB;
  const pair = [[4, 6], [3, 6], [2, 6], [3, 5], [2, 5], [2, 4]].find((p) => p.every(fits)) ?? [6, 5, 4, 3, 2].filter(fits).slice(0, 1);
  for (const i of pair) plan[i] = "answer";
  return plan;
}
