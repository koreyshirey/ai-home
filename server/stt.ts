// Composer dictation: speech-to-text through a Wyoming server (config stt.host;
// e.g. wyoming-faster-whisper).
//
// The browser records, decodes and resamples to 16 kHz mono s16le PCM itself
// (src/dictation.ts), so the hub needs no ffmpeg: it frames the PCM as
// Wyoming events (transcribe, audio-start, audio-chunk…, audio-stop) and
// reads events back until a `transcript`. Audio goes only to that server.
import { connect } from "node:net";
import config from "./config";

const RATE = 16_000;
const WIDTH = 2;
const CHANNELS = 1;
const CHUNK = RATE * WIDTH; // one second per audio-chunk
export const MAX_PCM_BYTES = RATE * WIDTH * 180; // three minutes

function event(type: string, data: Record<string, unknown>, payload?: Uint8Array): Buffer {
  const body = Buffer.from(JSON.stringify(data));
  const header: Record<string, unknown> = { type, version: "1.0.0", data_length: body.length };
  if (payload) header.payload_length = payload.length;
  return Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), body, payload ? Buffer.from(payload) : Buffer.alloc(0)]);
}

/** Transcribe 16 kHz mono s16le PCM. Rejects on connect failure or timeout. */
export function transcribe(pcm: Uint8Array, timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: config.sttHost, port: config.sttPort });
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (err: Error | null, text?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(text ?? "");
    };
    const timer = setTimeout(() => finish(new Error("speech-to-text timed out")), timeoutMs);
    sock.on("error", (e) => finish(new Error(`speech-to-text unavailable: ${e.message}`)));
    sock.on("close", () => finish(new Error("speech-to-text closed without a transcript")));
    sock.on("connect", () => {
      const fmt = { rate: RATE, width: WIDTH, channels: CHANNELS };
      const parts = [event("transcribe", { language: "en" }), event("audio-start", { ...fmt, timestamp: 0 })];
      for (let off = 0; off < pcm.length; off += CHUNK) parts.push(event("audio-chunk", { ...fmt, timestamp: Math.round((off / CHUNK) * 1000) }, pcm.subarray(off, off + CHUNK)));
      parts.push(event("audio-stop", { timestamp: Math.round((pcm.length / CHUNK) * 1000) }));
      sock.write(Buffer.concat(parts));
    });
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      // Each event: JSON header line, then data_length bytes of JSON, then payload_length bytes.
      for (;;) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        let header: { type?: string; data?: Record<string, unknown>; data_length?: number; payload_length?: number };
        try {
          header = JSON.parse(buf.subarray(0, nl).toString());
        } catch {
          return finish(new Error("speech-to-text sent a malformed event"));
        }
        const dl = header.data_length ?? 0;
        const pl = header.payload_length ?? 0;
        if (buf.length < nl + 1 + dl + pl) return;
        let data = header.data ?? {};
        if (dl) data = { ...data, ...JSON.parse(buf.subarray(nl + 1, nl + 1 + dl).toString()) };
        buf = buf.subarray(nl + 1 + dl + pl);
        if (header.type === "transcript") return finish(null, String(data.text ?? "").trim());
        if (header.type === "error") return finish(new Error(`speech-to-text: ${String(data.text ?? "error")}`));
      }
    });
  });
}
