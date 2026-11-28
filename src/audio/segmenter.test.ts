import { describe, expect, it } from 'vitest';
import { MAX_GAIN_DB, TARGET_DB, normalizeSpeech } from './gain';
import { Resampler } from './resample';
import { Segmenter, type SpeechSegment } from './segmenter';
import { encodeWav } from './wav';

const SR = 16000;

/**
 * Noise with tone bursts, a stand-in for speech with pauses. The tone swells and fades
 * 4 times a second like syllables, because a steady sound counts as background. `noise` is the width of
 * steady white noise; `murmur` adds noise whose loudness drifts every 150 ms, like
 * people talking quietly in a hall.
 */
function signal(parts: { ms: number; amp: number; noise?: number; murmur?: number }[]): Float32Array {
  const total = parts.reduce((n, p) => n + Math.round((p.ms / 1000) * SR), 0);
  const out = new Float32Array(total);
  let off = 0;
  let seed = 1;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647 - 0.5;
  };
  let swell = 1;
  for (const p of parts) {
    const len = Math.round((p.ms / 1000) * SR);
    for (let i = 0; i < len; i++) {
      if ((off + i) % 2400 === 0) swell = 0.4 + 1.2 * (rnd() + 0.5);
      let v = rnd() * (p.noise ?? 0.002);
      if (p.murmur) v += rnd() * 2 * p.murmur * swell;
      const syllable = 0.55 + 0.45 * Math.sin((2 * Math.PI * 4 * i) / SR);
      out[off + i] = v + (p.amp ? p.amp * syllable * Math.sin((2 * Math.PI * 220 * i) / SR) : 0);
    }
    off += len;
  }
  return out;
}

function run(samples: Float32Array, block = 2048): SpeechSegment[] {
  const found: SpeechSegment[] = [];
  const s = new Segmenter((x) => found.push(x));
  for (let i = 0; i < samples.length; i += block) s.push(samples.subarray(i, i + block));
  s.flush();
  return found;
}

describe('Segmenter', () => {
  it('keeps short pauses inside one piece and skips long silence', () => {
    const segs = run(
      signal([
        { ms: 1000, amp: 0 },
        { ms: 2000, amp: 0.3 },
        { ms: 1500, amp: 0 },
        { ms: 1000, amp: 0.3 },
        { ms: 3000, amp: 0 },
        { ms: 1500, amp: 0.3 },
        { ms: 3000, amp: 0 },
      ]),
    );
    // 1.5 s pause stays inside the piece; 3 s pauses split it.
    expect(segs).toHaveLength(2);
    expect(segs[0].startMs).toBeGreaterThan(600);
    expect(segs[0].startMs).toBeLessThan(1050);
    expect(segs[0].endMs - segs[0].startMs).toBeGreaterThan(4400);
    expect(segs[0].endMs - segs[0].startMs).toBeLessThan(5300);
    expect(segs[1].startMs).toBeGreaterThan(8100);
    expect(segs[1].startMs).toBeLessThan(8550);
  });

  it('builds pieces of 10 s or more from phrases with short pauses', () => {
    const parts = [{ ms: 500, amp: 0 }];
    for (let i = 0; i < 20; i++) parts.push({ ms: 2500, amp: 0.3 }, { ms: 900, amp: 0 });
    const segs = run(signal(parts));
    expect(segs.length).toBeGreaterThanOrEqual(3);
    for (const s of segs.slice(0, -1)) {
      expect(s.endMs - s.startMs).toBeGreaterThanOrEqual(9000);
      expect(s.endMs - s.startMs).toBeLessThanOrEqual(30000);
    }
  });

  it('splits long continuous speech into pieces under 30 seconds', () => {
    const segs = run(signal([{ ms: 500, amp: 0 }, { ms: 70000, amp: 0.3 }, { ms: 1000, amp: 0 }]));
    expect(segs.length).toBeGreaterThanOrEqual(3);
    expect(segs.length).toBeLessThanOrEqual(4);
    for (const s of segs) expect(s.endMs - s.startMs).toBeLessThanOrEqual(30000);
    // Pieces follow each other without gaps or repeated audio.
    for (let i = 1; i < segs.length; i++) expect(Math.abs(segs[i].startMs - segs[i - 1].endMs)).toBeLessThan(1);
    const covered = segs.reduce((n, s) => n + (s.endMs - s.startMs), 0);
    expect(covered).toBeGreaterThan(69000);
  });

  it('cuts speech without pauses at its quietest moment', () => {
    const segs = run(signal([{ ms: 500, amp: 0 }, { ms: 23500, amp: 0.3 }, { ms: 200, amp: 0.03 }, { ms: 15000, amp: 0.3 }]));
    // The quiet 200 ms sit at 24.0–24.2 s.
    expect(segs[0].endMs).toBeGreaterThan(23950);
    expect(segs[0].endMs).toBeLessThan(24250);
  });

  it('hears a distant voice at -60 dBFS', () => {
    const parts = [{ ms: 1000, amp: 0, noise: 0.0002 }];
    for (let i = 0; i < 6; i++) parts.push({ ms: 3000, amp: 0.0014, noise: 0.0002 }, { ms: 700, amp: 0, noise: 0.0002 });
    const segs = run(signal(parts));
    const covered = segs.reduce((n, s) => n + (s.endMs - s.startMs), 0);
    expect(covered).toBeGreaterThan(18000 * 0.95);
    // The piece is amplified on the way out.
    const peak = segs[0].samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.05);
  });

  it('follows a voice under audience murmur', () => {
    const parts = [{ ms: 2000, amp: 0, murmur: 0.02 }];
    for (let i = 0; i < 6; i++) parts.push({ ms: 3000, amp: 0.02, murmur: 0.02 }, { ms: 1200, amp: 0, murmur: 0.02 });
    const segs = run(signal(parts));
    const voice: [number, number][] = [];
    let t = 2000;
    for (let i = 0; i < 6; i++, t += 4200) voice.push([t, t + 3000]);
    let heard = 0;
    for (const [a, b] of voice) for (const s of segs) heard += Math.max(0, Math.min(b, s.endMs) - Math.max(a, s.startMs));
    expect(heard).toBeGreaterThan(18000 * 0.95);
  });

  it('skips steady fan noise', () => {
    expect(run(signal([{ ms: 20000, amp: 0, noise: 0.05 }]))).toHaveLength(0);
  });

  it('drops short clicks', () => {
    const segs = run(signal([{ ms: 1000, amp: 0 }, { ms: 120, amp: 0.5 }, { ms: 2000, amp: 0 }]));
    expect(segs).toHaveLength(0);
  });

  it('closes an open segment on flush', () => {
    const segs = run(signal([{ ms: 600, amp: 0 }, { ms: 1500, amp: 0.3 }]));
    expect(segs).toHaveLength(1);
  });

  it('keeps sample counts consistent with timings', () => {
    const segs = run(signal([{ ms: 800, amp: 0 }, { ms: 3000, amp: 0.2 }, { ms: 1200, amp: 0 }]));
    for (const s of segs) expect(Math.abs((s.samples.length / SR) * 1000 - (s.endMs - s.startMs))).toBeLessThan(1);
  });
});

function tone(rate: number, hz: number, seconds: number): Float32Array {
  const x = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * hz * i) / rate);
  return x;
}

/** Gain in dB of a pure tone through the resampler, measured away from the edges. */
function gainDb(rate: number, hz: number): number {
  const r = new Resampler(rate, 16000);
  const input = tone(rate, hz, 1);
  const parts: Float32Array[] = [];
  for (let i = 0; i < input.length; i += 2048) parts.push(r.process(input.subarray(i, i + 2048)));
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  const mid = out.subarray(1000, out.length - 1000);
  const rms = Math.sqrt(mid.reduce((n, v) => n + v * v, 0) / mid.length);
  return 20 * Math.log10(rms / Math.SQRT1_2 + 1e-12);
}

describe('Resampler', () => {
  it('turns 48 kHz into 16 kHz across blocks and keeps the level', () => {
    const r = new Resampler(48000, 16000);
    const input = new Float32Array(48000).fill(0.5);
    let total = 0;
    let last = 0;
    for (let i = 0; i < input.length; i += 1000) {
      const out = r.process(input.subarray(i, i + 1000));
      total += out.length;
      if (out.length) last = out[out.length - 1];
    }
    expect(Math.abs(total - 16000)).toBeLessThanOrEqual(81);
    expect(last).toBeCloseTo(0.5, 4);
  });

  it('handles 44.1 kHz', () => {
    const r = new Resampler(44100, 16000);
    const out = r.process(new Float32Array(44100));
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(81);
  });

  for (const rate of [48000, 44100]) {
    it(`keeps speech flat at ${rate} Hz`, () => {
      for (const hz of [300, 1000, 3000, 5000]) expect(Math.abs(gainDb(rate, hz))).toBeLessThan(0.1);
      expect(gainDb(rate, 6000)).toBeGreaterThan(-1);
    });

    it(`suppresses everything above 8.8 kHz by more than 60 dB at ${rate} Hz`, () => {
      // Each of these would fold back into the 0–8 kHz speech band.
      for (const hz of [9000, 10000, 12000, 14000, 16000, 20000]) expect(gainDb(rate, hz)).toBeLessThan(-60);
    });
  }
});

describe('encodeWav', () => {
  it('writes a 44-byte header and 2 bytes per sample', () => {
    const blob = encodeWav(new Float32Array(1600));
    expect(blob.size).toBe(44 + 3200);
    expect(blob.type).toBe('audio/wav');
  });
});

describe('normalizeSpeech', () => {
  const sine = (amp: number, n = 16000) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * i) / SR));
  const levelDb = (x: Float32Array) => 10 * Math.log10(x.reduce((n, v) => n + v * v, 0) / x.length);

  it('brings a quiet voice to the target level', () => {
    const x = sine(0.002);
    const gain = normalizeSpeech(x, levelDb(x));
    expect(gain).toBeGreaterThan(30);
    expect(Math.abs(levelDb(x) - TARGET_DB)).toBeLessThan(0.5);
  });

  it('leaves loud speech alone', () => {
    const x = sine(0.3);
    const before = x.slice();
    expect(normalizeSpeech(x, levelDb(x))).toBe(0);
    expect(x).toEqual(before);
  });

  it('caps the gain and never clips', () => {
    const x = sine(0.00001);
    expect(normalizeSpeech(x, levelDb(x))).toBeCloseTo(MAX_GAIN_DB, 5);
    const y = sine(0.002);
    y[100] = 0.5; // a clap
    normalizeSpeech(y, levelDb(y));
    expect(y.every((v) => Math.abs(v) <= 1)).toBe(true);
  });
});
