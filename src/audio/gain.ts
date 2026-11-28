/**
 * Brings a speech piece to a steady loudness before recognition. A lecturer 10 m from
 * the phone arrives 25–35 dB quieter than a voice next to it. Whisper and its voice
 * detector lose words on such quiet input, so quiet pieces are amplified.
 */

/** Level of loud speech frames after amplification, in dBFS. */
export const TARGET_DB = -20;
/** Upper limit, so a piece with only faint room noise is not blown up. */
export const MAX_GAIN_DB = 40;
/** Peaks above this are rounded off instead of clipped. */
const KNEE = 0.9;

/** Value below which `q` of the absolute sample values fall, from a 2000-bin histogram. */
function absPercentile(x: Float32Array, q: number): number {
  const bins = new Uint32Array(2000);
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    bins[a >= 1 ? 1999 : Math.floor(a * 2000)]++;
  }
  const need = q * x.length;
  let n = 0;
  for (let b = 0; b < bins.length; b++) {
    n += bins[b];
    if (n >= need) return (b + 1) / 2000;
  }
  return 1;
}

/**
 * Amplifies `samples` in place so that `speechDb`, the level of loud speech frames,
 * reaches TARGET_DB. Never attenuates. Returns the gain applied, in dB.
 */
export function normalizeSpeech(samples: Float32Array, speechDb: number): number {
  if (samples.length === 0 || !Number.isFinite(speechDb)) return 0;
  let gainDb = Math.min(MAX_GAIN_DB, Math.max(0, TARGET_DB - speechDb));
  // Leave headroom for consonants and claps: at most 1 sample in 2000 reaches the knee.
  const peak = absPercentile(samples, 0.9995);
  if (peak > 0) gainDb = Math.min(gainDb, Math.max(0, 20 * Math.log10(KNEE / peak)));
  if (gainDb < 0.5) return 0;
  const g = 10 ** (gainDb / 20);
  const room = 1 - KNEE;
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i] * g;
    const a = Math.abs(v);
    if (a > KNEE) v = Math.sign(v) * (KNEE + room * Math.tanh((a - KNEE) / room));
    samples[i] = v;
  }
  return gainDb;
}
