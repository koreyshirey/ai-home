// Composer dictation, browser side: record with MediaRecorder, decode and
// resample to 16 kHz mono s16le with Web Audio, POST the PCM to /api/stt
// (the hub hands it to its Wyoming speech-to-text server). Decoding here means the
// hub needs no ffmpeg for Safari's mp4/aac or Chrome's webm/opus.

export const dictationSupported = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";

export interface Recording {
  /** Stop and resolve with the transcript. */
  stop: () => Promise<string>;
  /** Stop and throw the audio away. */
  cancel: () => void;
}

/** End of speech: this long under the speech level, after some speech. */
export const SILENCE_MS = 1500;
/** Nothing said this long after the mic opens: give up. */
const NO_SPEECH_MS = 10_000;

export interface RecordOptions {
  /** Fired once when the speaker has gone quiet (`heard` false = never spoke). */
  onSilence?: (heard: boolean) => void;
}

function newAudioContext() {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  return new Ctx();
}

export async function startRecording(opts: RecordOptions = {}): Promise<Recording> {
  // Made before the await so it is still inside the tap's user gesture (iOS).
  const meterCtx = newAudioContext();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    void meterCtx.close();
    throw e;
  }
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise<void>((r) => (rec.onstop = () => r()));
  rec.start(250);
  let heard = false;

  // Voice-activity meter: RMS against an adaptive noise floor, polled on a
  // timer (rAF stops when the page is hidden). Runs only in the browser.
  void meterCtx.resume();
  const analyser = meterCtx.createAnalyser();
  analyser.fftSize = 1024;
  meterCtx.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let floor = 0.01;
  const t0 = Date.now();
  let lastVoice = 0;
  const meter = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const s of samples) sum += s * s;
    const rms = Math.sqrt(sum / samples.length);
    // The floor follows quiet quickly and loud slowly, so speech never becomes the floor.
    floor = rms < floor ? floor * 0.8 + rms * 0.2 : floor * 0.995 + rms * 0.005;
    const now = Date.now();
    if (rms > Math.max(0.012, floor * 3)) {
      heard = true;
      lastVoice = now;
    }
    if (heard ? now - lastVoice > SILENCE_MS : now - t0 > NO_SPEECH_MS) {
      clearInterval(meter);
      opts.onSilence?.(heard);
    }
  }, 50);

  const release = () => {
    clearInterval(meter);
    void meterCtx.close().catch(() => {});
    stream.getTracks().forEach((t) => t.stop());
  };
  return {
    cancel() {
      if (rec.state !== "inactive") rec.stop();
      release();
    },
    async stop() {
      if (rec.state !== "inactive") rec.stop();
      await stopped;
      release();
      // Never spoke (meter never crossed the speech level): skip whisper, which
      // invents "Thank you." from silence.
      if (!heard) return "";
      const blob = new Blob(chunks, { type: rec.mimeType || chunks[0]?.type || "audio/webm" });
      const pcm = await toPcm16k(await blob.arrayBuffer());
      if (pcm.byteLength < 16_000 * 2 * 0.3) return ""; // under ~0.3 s: nothing said
      const r = await fetch("/api/stt", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: pcm });
      const j = (await r.json().catch(() => ({}))) as { text?: string; error?: string };
      if (!r.ok) throw new Error(j.error || `speech-to-text failed (${r.status})`);
      return j.text ?? "";
    },
  };
}

// Phrases whisper invents from noise or breath (its YouTube-caption training).
const HALLUCINATIONS = [
  /^(thank you|thanks)( (so|very) much)?( for watching| for listening)?[.!]*$/,
  /^(you|bye|um+|uh+|hmm+)[.!?]*$/, // short replies ("Yes.", "Continue.") are real prompts
  /please subscribe|like and subscribe|thanks for watching|subtitles by|transcribed by|amara\.org/,
  /^[\s.,!?♪*-]*$/,
];

/** Why a transcript should not send itself, or null if it reads like a prompt. */
export function junkTranscript(text: string): string | null {
  const t = text.trim().toLowerCase();
  if (HALLUCINATIONS.some((re) => re.test(t))) return "that sounds like background noise";
  const words = t.split(/\s+/).filter(Boolean);
  // The same short phrase over and over is whisper looping, not speech.
  for (let n = 1; n <= 4; n++) {
    if (words.length < n * 3) break;
    const unit = words.slice(0, n).join(" ");
    let reps = 0;
    for (let i = 0; i + n <= words.length; i += n) if (words.slice(i, i + n).join(" ") === unit) reps++;
    if (reps >= 3 && reps * n >= words.length * 0.8) return "it repeats itself";
  }
  return null;
}

async function toPcm16k(encoded: ArrayBuffer): Promise<ArrayBuffer> {
  const ctx = newAudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(encoded);
  } finally {
    void ctx.close();
  }
  const frames = Math.max(1, Math.ceil(decoded.duration * 16_000));
  const off = new OfflineAudioContext(1, frames, 16_000);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const mono = (await off.startRendering()).getChannelData(0);
  const out = new Int16Array(mono.length);
  for (let i = 0; i < mono.length; i++) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out.buffer;
}
