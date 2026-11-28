import { normalizeSpeech } from './gain';

export interface SpeechSegment {
  startMs: number;
  endMs: number;
  samples: Float32Array;
}

export interface SegmenterOptions {
  sampleRate?: number;
  frameMs?: number;
  /** Segments with less voiced audio than this are dropped as clicks and coughs. */
  minSpeechMs?: number;
  /** A pause this long closes the segment, once it is at least `minChunkMs` long. */
  silenceCloseMs?: number;
  /**
   * Shorter pieces keep their pauses and grow further. Whisper is trained on 30 s
   * windows and makes more mistakes on 2–3 s phrases without context.
   */
  minChunkMs?: number;
  /** A pause this long always closes the segment, so long silence never reaches Whisper. */
  longSilenceMs?: number;
  /** After this length a short pause closes the segment. */
  softMaxMs?: number;
  /** Hard limit: Whisper works best on pieces up to 30 s. */
  maxMs?: number;
  /** Audio kept before the first voiced frame so word onsets are not cut. */
  prerollMs?: number;
  /** A frame is voiced when it is this many dB above the background level. */
  marginDb?: number;
  /** The background level is the quietest moment of this window. */
  floorWindowMs?: number;
  /** Amplify quiet pieces before they are emitted. */
  normalize?: boolean;
}

/** Second-order filter section, coefficients from the RBJ audio EQ cookbook. */
class Biquad {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;

  constructor(kind: 'highpass' | 'lowpass', sampleRate: number, hz: number) {
    const w = (2 * Math.PI * hz) / sampleRate;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const edge = kind === 'highpass' ? (1 + cos) / 2 : (1 - cos) / 2;
    this.b0 = edge / a0;
    this.b1 = ((kind === 'highpass' ? -2 : 2) * edge) / a0;
    this.b2 = edge / a0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

/** Frames below this level are digital silence whatever the background is. */
const ABS_MIN_DB = -85;

const toDb = (power: number) => 10 * Math.log10(power + 1e-12);

/**
 * Voice activity detector for near and distant speech. It cuts a mono PCM stream into
 * pieces of 10–30 s at natural pauses, and amplifies quiet pieces.
 *
 * Loudness is measured in the 150–4000 Hz speech band, so hum and rumble do not hide a
 * distant voice. The background level is the quietest moment of the last 8 s; a frame
 * 6 dB above it counts as sound. Speech rises and falls with every syllable, while a
 * fan stays level, so a fan never counts as sound. In a noisy hall the murmur keeps pieces open and the
 * whole lecture goes to Whisper. In a quiet room pauses longer than 2.5 s are skipped,
 * because Whisper invents phrases like "Продолжение следует" on silence.
 */
export class Segmenter {
  private readonly sr: number;
  private readonly frameLen: number;
  private readonly frameMs: number;
  private readonly o: Required<Omit<SegmenterOptions, 'sampleRate' | 'frameMs'>>;
  private readonly prerollFrames: number;
  private readonly hp: Biquad;
  private readonly lp: Biquad;

  private partial: Float32Array;
  private partialN = 0;
  private pos = 0; // samples consumed, i.e. the timeline
  private framesSeen = 0;

  /** Band power of the last 3 frames, for a 90 ms smoothed level. */
  private recent = [0, 0, 0];
  /** Smoothed levels of the last `floorWindowMs`, for the background level. */
  private ring: Float64Array;
  private ringN = 0;
  private ringPos = 0;

  private preroll: { frame: Float32Array; db: number }[] = [];
  private inSeg = false;
  private segFrames: Float32Array[] = [];
  private segDb: number[] = [];
  private segVoiced: boolean[] = [];
  private segStart = 0;
  private voicedFrames = 0;
  private silentRun = 0;

  constructor(
    private readonly emit: (s: SpeechSegment) => void,
    opts: SegmenterOptions = {},
  ) {
    this.sr = opts.sampleRate ?? 16000;
    this.frameMs = opts.frameMs ?? 30;
    this.frameLen = Math.round((this.sr * this.frameMs) / 1000);
    this.partial = new Float32Array(this.frameLen);
    this.o = {
      minSpeechMs: opts.minSpeechMs ?? 400,
      silenceCloseMs: opts.silenceCloseMs ?? 800,
      minChunkMs: opts.minChunkMs ?? 10000,
      longSilenceMs: opts.longSilenceMs ?? 2500,
      softMaxMs: opts.softMaxMs ?? 24000,
      maxMs: opts.maxMs ?? 29500,
      prerollMs: opts.prerollMs ?? 300,
      marginDb: opts.marginDb ?? 6,
      floorWindowMs: opts.floorWindowMs ?? 8000,
      normalize: opts.normalize ?? true,
    };
    this.prerollFrames = Math.ceil(this.o.prerollMs / this.frameMs);
    this.ring = new Float64Array(Math.max(1, Math.round(this.o.floorWindowMs / this.frameMs)));
    this.hp = new Biquad('highpass', this.sr, 150);
    this.lp = new Biquad('lowpass', this.sr, Math.min(4000, this.sr * 0.45));
  }

  /** Current position on the timeline, in ms. */
  get positionMs(): number {
    return ((this.pos + this.partialN) / this.sr) * 1000;
  }

  push(samples: Float32Array): void {
    let i = 0;
    while (i < samples.length) {
      const take = Math.min(this.frameLen - this.partialN, samples.length - i);
      this.partial.set(samples.subarray(i, i + take), this.partialN);
      this.partialN += take;
      i += take;
      if (this.partialN === this.frameLen) {
        const frame = this.partial;
        this.partial = new Float32Array(this.frameLen);
        this.partialN = 0;
        this.onFrame(frame);
      }
    }
  }

  /** Closes the open segment, if any. Call once when the stream ends. */
  flush(): void {
    if (this.partialN > 0 && this.inSeg) {
      this.segFrames.push(this.partial.slice(0, this.partialN));
      this.segDb.push(-120);
      this.segVoiced.push(false);
      if (this.silentRun > 0) this.silentRun++;
      this.pos += this.partialN;
      this.partialN = 0;
    }
    if (this.inSeg) this.close();
  }

  private onFrame(frame: Float32Array): void {
    const frameStart = this.pos;
    this.pos += frame.length;

    let sum = 0;
    for (let k = 0; k < frame.length; k++) {
      const b = this.lp.run(this.hp.run(frame[k]));
      sum += b * b;
    }
    const power = sum / frame.length;
    const db = toDb(power);
    this.recent[this.framesSeen % 3] = power;
    this.framesSeen++;
    const smooth = toDb((this.recent[0] + this.recent[1] + this.recent[2]) / Math.min(3, this.framesSeen));

    this.ring[this.ringPos] = smooth;
    this.ringPos = (this.ringPos + 1) % this.ring.length;
    if (this.ringN < this.ring.length) this.ringN++;
    let floor = Infinity;
    for (let k = 0; k < this.ringN; k++) if (this.ring[k] < floor) floor = this.ring[k];

    const voiced = this.framesSeen > 3 && smooth > floor + this.o.marginDb && smooth > ABS_MIN_DB;

    if (!this.inSeg) {
      if (voiced) {
        this.inSeg = true;
        this.segFrames = [...this.preroll.map((p) => p.frame), frame];
        this.segDb = [...this.preroll.map((p) => p.db), db];
        this.segVoiced = [...this.preroll.map(() => false), true];
        this.segStart = frameStart - this.preroll.reduce((n, p) => n + p.frame.length, 0);
        this.preroll = [];
        this.voicedFrames = 1;
        this.silentRun = 0;
      } else {
        this.preroll.push({ frame, db });
        if (this.preroll.length > this.prerollFrames) this.preroll.shift();
      }
      return;
    }

    this.segFrames.push(frame);
    this.segDb.push(db);
    this.segVoiced.push(voiced);
    if (voiced) {
      this.voicedFrames++;
      this.silentRun = 0;
    } else {
      this.silentRun++;
    }

    const lenMs = ((this.pos - this.segStart) / this.sr) * 1000;
    const silentMs = this.silentRun * this.frameMs;
    if (
      (silentMs >= this.o.silenceCloseMs && lenMs >= this.o.minChunkMs) ||
      silentMs >= this.o.longSilenceMs ||
      (lenMs >= this.o.softMaxMs && silentMs >= 150)
    ) {
      this.close();
    } else if (lenMs >= this.o.maxMs) {
      this.cutAtQuietest();
    }
  }

  /** Emits frames [from, to) of the open segment if they hold enough speech. */
  private emitFrames(from: number, to: number): void {
    const voicedDb: number[] = [];
    for (let k = from; k < to; k++) if (this.segVoiced[k]) voicedDb.push(this.segDb[k]);
    if (voicedDb.length * this.frameMs < this.o.minSpeechMs || to <= from) return;

    let offset = 0;
    for (let k = 0; k < from; k++) offset += this.segFrames[k].length;
    let total = 0;
    for (let k = from; k < to; k++) total += this.segFrames[k].length;
    const samples = new Float32Array(total);
    let off = 0;
    for (let k = from; k < to; k++) {
      samples.set(this.segFrames[k], off);
      off += this.segFrames[k].length;
    }
    if (this.o.normalize) {
      // Loud speech level: the 90th percentile of voiced frames.
      voicedDb.sort((a, b) => a - b);
      normalizeSpeech(samples, voicedDb[Math.floor(voicedDb.length * 0.9)]);
    }
    const startMs = Math.max(0, ((this.segStart + offset) / this.sr) * 1000);
    this.emit({ startMs, endMs: startMs + (total / this.sr) * 1000, samples });
  }

  private close(): void {
    // Keep at most `prerollMs` of trailing silence.
    const drop = Math.max(0, this.silentRun - this.prerollFrames);
    const keep = this.segFrames.length - drop;
    this.emitFrames(0, keep);
    // Trailing silence that was not sent becomes preroll for the next segment.
    const start = Math.max(keep, this.segFrames.length - this.prerollFrames);
    this.preroll = [];
    for (let k = start; k < this.segFrames.length; k++) this.preroll.push({ frame: this.segFrames[k], db: this.segDb[k] });
    this.inSeg = false;
    this.segFrames = [];
    this.segDb = [];
    this.segVoiced = [];
    this.voicedFrames = 0;
    this.silentRun = 0;
  }

  /**
   * Speech ran for `maxMs` without a pause. Cuts at the quietest 300 ms of the last 10 s,
   * usually a gap between words, and keeps the rest as the start of the next piece.
   */
  private cutAtQuietest(): void {
    const n = this.segFrames.length;
    const w = Math.max(1, Math.round(300 / this.frameMs));
    const from = Math.max(1, n - Math.round(10000 / this.frameMs));
    const pw = this.segDb.map((d) => 10 ** (d / 10));
    let acc = 0;
    for (let k = from; k < from + w && k < n; k++) acc += pw[k];
    let best = from;
    let bestAcc = acc;
    for (let k = from + 1; k + w <= n; k++) {
      acc += pw[k + w - 1] - pw[k - 1];
      if (acc <= bestAcc) {
        bestAcc = acc;
        best = k;
      }
    }
    const cut = Math.min(n - 1, best + Math.floor(w / 2));
    this.emitFrames(0, cut);

    for (let k = 0; k < cut; k++) this.segStart += this.segFrames[k].length;
    this.segFrames = this.segFrames.slice(cut);
    this.segDb = this.segDb.slice(cut);
    this.segVoiced = this.segVoiced.slice(cut);
    this.voicedFrames = this.segVoiced.filter(Boolean).length;
    this.silentRun = 0;
    for (let k = this.segVoiced.length - 1; k >= 0 && !this.segVoiced[k]; k--) this.silentRun++;
  }
}
