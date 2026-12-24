// Dictation UI shared by the session composer and the New session sheet:
// a hook that runs idle → recording (tap to stop, or 1.5 s of quiet) →
// transcribing, and the mic button that drives it. What happens to the words
// is the caller's: `onText` gets each transcript.
import { useEffect, useRef, useState } from "react";
import { dictationSupported, startRecording, type Recording } from "./dictation";

export type MicState = "idle" | "recording" | "transcribing";

export interface Dictation {
  mic: MicState;
  secs: number;
  /** Start recording, or stop and transcribe. Call straight from the tap (iOS needs the gesture). */
  toggle: () => Promise<void>;
  /** Drop the audio and free the mic. */
  cancel: () => void;
}

export function useDictation(onText: (said: string) => void, onErr: (msg: string) => void): Dictation {
  const [mic, setMic] = useState<MicState>("idle");
  const [secs, setSecs] = useState(0);
  const recRef = useRef<Recording | null>(null);
  // Latest callbacks, so the silence timer inside dictation.ts sees current state.
  const cb = useRef({ onText, onErr });
  cb.current = { onText, onErr };

  useEffect(() => {
    if (mic !== "recording") return;
    setSecs(0);
    const t0 = Date.now();
    const iv = setInterval(() => setSecs(Math.floor((Date.now() - t0) / 1000)), 500);
    return () => clearInterval(iv);
  }, [mic]);

  // Unmount (sheet closed, page left) mid-recording frees the mic.
  useEffect(
    () => () => {
      recRef.current?.cancel();
      recRef.current = null;
    },
    [],
  );

  async function finish() {
    const rec = recRef.current;
    recRef.current = null;
    if (!rec) return; // already finishing (tap and silence raced)
    setMic("transcribing");
    try {
      const said = await rec.stop();
      if (said) cb.current.onText(said);
    } catch (e) {
      cb.current.onErr((e as Error).message);
    } finally {
      setMic("idle");
    }
  }
  const finishRef = useRef<() => void>(() => {});
  finishRef.current = () => void finish();

  async function toggle() {
    if (mic === "transcribing") return;
    if (mic === "idle") {
      try {
        recRef.current = await startRecording({ onSilence: () => finishRef.current() });
        setMic("recording");
      } catch (e) {
        const n = (e as Error).name;
        cb.current.onErr(n === "NotAllowedError" ? "microphone access is blocked for this site" : `microphone: ${(e as Error).message}`);
      }
      return;
    }
    await finish();
  }

  function cancel() {
    recRef.current?.cancel();
    recRef.current = null;
    setMic("idle");
  }

  return { mic, secs, toggle, cancel };
}

/** Put `said` at the textarea's caret (or append), with a space against neighbouring text. */
export function insertAtCaret(el: HTMLTextAreaElement | null, cur: string, said: string): string {
  const at = el && document.activeElement === el ? el.selectionStart : cur.length;
  const before = cur.slice(0, at);
  const after = cur.slice(at);
  const pad = before && !/\s$/.test(before) ? " " : "";
  return before + pad + said + (after && !/^\s/.test(after) ? " " : "") + after;
}

export function MicButton({ dict, onClick, disabled, idleTitle, stopTitle, className = "" }: { dict: Dictation; onClick: () => void; disabled?: boolean; idleTitle: string; stopTitle: string; className?: string }) {
  if (!dictationSupported) return null;
  const { mic, secs } = dict;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || mic === "transcribing"}
      className={`btn !px-2.5 !py-2 shrink-0 tabular-nums ${mic === "recording" ? "border-red-700/70 bg-red-950/50 text-red-200 animate-pulse" : "text-zinc-300"} ${className}`}
      title={mic === "recording" ? stopTitle : mic === "transcribing" ? "Transcribing…" : idleTitle}
      aria-label={mic === "recording" ? "Stop dictation" : "Dictate"}
    >
      {mic === "recording" ? `■ ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : mic === "transcribing" ? "…" : (
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </svg>
      )}
    </button>
  );
}
