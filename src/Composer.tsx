import { useEffect, useMemo, useRef, useState } from "react";
import { isSendKey } from "./sendKey";
import { junkTranscript } from "./dictation";
import { MicButton, insertAtCaret, useDictation } from "./mic";
import { AttachButtons, AttachmentChips, useAttachments, type Attachment } from "./attachments";
import { cfg } from "./config";

export type { Attachment };

interface Props {
  disabled?: boolean;
  placeholder: string;
  /** What sending will do here (resume, continue on a machine, fork), shown above the field. */
  hint?: string | null;
  running: boolean;
  slash: string[];
  onSend: (text: string, attachments: Attachment[]) => Promise<void> | void;
  /** Unsent text is kept under this key (the session id), so switching sessions never loses a draft. */
  draftKey?: string;
  onStop: () => void;
}

const drafts = new Map<string, string>();
function loadDraft(key?: string) {
  if (!key) return "";
  const m = drafts.get(key);
  if (m != null) return m;
  try {
    return localStorage.getItem(`aihome.draft.${key}`) ?? "";
  } catch {
    return "";
  }
}
function saveDraft(key: string | undefined, text: string) {
  if (!key) return;
  drafts.set(key, text);
  try {
    if (text) localStorage.setItem(`aihome.draft.${key}`, text);
    else localStorage.removeItem(`aihome.draft.${key}`);
  } catch {
    /* storage may be unavailable */
  }
}

export function Composer({ disabled, placeholder, hint, running, slash, onSend, onStop, draftKey }: Props) {
  const [text, setTextState] = useState(() => loadDraft(draftKey));
  const { files, setFiles, add: addFiles, err, setErr, remove: removeFile } = useAttachments();
  const keyRef = useRef(draftKey);
  // Same component, different session: swap the draft in (never save the old text under the new key).
  useEffect(() => {
    if (keyRef.current === draftKey) return;
    keyRef.current = draftKey;
    setTextState(loadDraft(draftKey));
    setFiles([]);
  }, [draftKey]);
  const setText = (v: string) => {
    setTextState(v);
    saveDraft(draftKey, v);
  };
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState(0);
  const [drag, setDrag] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  // Spoken text sends itself after a short countdown; tapping or typing in the
  // box (or the countdown bar) stops it so the words can be fixed first.
  const SEND_DELAY_S = 2;
  const [countdown, setCountdown] = useState(0); // seconds left; 0 = none
  const countTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const sendLatest = useRef<() => void>(() => {});
  sendLatest.current = () => void submit(undefined, false); // no focus: a spoken send should not pop the iOS keyboard
  function cancelCountdown() {
    if (countTimer.current) clearInterval(countTimer.current);
    countTimer.current = null;
    setCountdown(0);
  }
  function startCountdown() {
    cancelCountdown();
    const deadline = Date.now() + SEND_DELAY_S * 1000;
    setCountdown(SEND_DELAY_S);
    countTimer.current = setInterval(() => {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      if (left > 0) return setCountdown(left);
      cancelCountdown();
      sendLatest.current();
    }, 200);
  }
  // Dictation: the words land at the caret and send after the countdown,
  // unless the transcript looks like whisper junk.
  const dict = useDictation((said) => {
    setText(insertAtCaret(ref.current, ref.current?.value ?? text, said));
    const junk = junkTranscript(said);
    if (junk) setErr(`Not sent: ${junk}. Check it, then press Send.`);
    else startCountdown();
  }, setErr);

  // Leaving the session (or the page) mid-recording drops the audio and frees the mic.
  useEffect(
    () => () => {
      dict.cancel();
      cancelCountdown();
    },
    [draftKey],
  );

  // Autosize up to ~8 lines.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.min(el.scrollHeight, 192) + "px";
  }, [text]);

  const slashMatches = useMemo(() => {
    const m = text.match(/^\/([\w:-]*)$/);
    if (!m) return [];
    const q = m[1].toLowerCase();
    return slash.filter((s) => s.toLowerCase().startsWith(q)).slice(0, 8);
  }, [text, slash]);

  useEffect(() => setPick(0), [slashMatches.length]);

  /** `override`: text to send now (dictation), before the state update lands. */
  async function submit(override?: string, refocus = true) {
    cancelCountdown();
    const t = (override ?? text).trim();
    if ((!t && !files.length) || busy || disabled) return;
    setBusy(true);
    try {
      await onSend(t, files);
      setText("");
      setFiles([]);
      setErr("");
    } finally {
      setBusy(false);
      if (refocus) ref.current?.focus();
    }
  }

  function onKey(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (slashMatches.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setPick((p) => (p + 1) % slashMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setPick((p) => (p - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      // Tab or plain Return picks the highlighted command; Shift+Return falls through and sends.
      if (e.key === "Tab" || (e.key === "Enter" && !isSendKey(e) && text !== "/" + slashMatches[pick])) {
        e.preventDefault();
        setText("/" + slashMatches[pick] + " ");
        return;
      }
    }
    // Enter is a newline (the Send button sends); Shift or Cmd/Ctrl+Enter sends from a hardware keyboard (isSendKey).
    if (isSendKey(e)) {
      e.preventDefault();
      void submit();
    }
  }

  function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData.files ?? []);
    if (items.length) {
      e.preventDefault();
      void addFiles(items);
    }
  }

  return (
    <div
      className={`kb-inset border-t bg-surface px-3 sm:px-4 pt-2 pb-2 ${drag ? "border-amber-500/60" : "border-zinc-800/80"}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        void addFiles(e.dataTransfer.files);
      }}
    >
      <div className="max-w-3xl mx-auto relative">
        {slashMatches.length > 0 && (
          <div className="absolute bottom-full mb-1 left-0 rounded-md border border-zinc-700 bg-zinc-900 shadow-lg text-ui overflow-hidden">
            {slashMatches.map((s, i) => (
              <button key={s} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setText("/" + s + " ")} className={`block w-full text-left px-3 py-1 font-mono ${i === pick ? "bg-zinc-800 text-zinc-100" : "text-zinc-300"}`}>
                /{s}
              </button>
            ))}
          </div>
        )}
        <AttachmentChips files={files} onRemove={removeFile} />
        {err && <div className="text-small text-red-300 mb-1">{err}</div>}
        {countdown > 0 && (
          <button type="button" onClick={() => { cancelCountdown(); ref.current?.focus(); }} className="block w-full text-left text-small text-amber-300 mb-1">
            Sending in {countdown} s · tap to edit
          </button>
        )}
        {hint && <div className="text-small text-zinc-500 mb-1.5 truncate" title={hint}>{hint}</div>}
        <div className="flex items-end gap-2">
          <AttachButtons onFiles={addFiles} disabled={disabled} />
          <textarea
            ref={ref}
            rows={1}
            value={text}
            disabled={disabled}
            placeholder={placeholder}
            onChange={(e) => {
              cancelCountdown();
              setText(e.target.value);
            }}
            onPointerDown={cancelCountdown}
            onKeyDown={onKey}
            onPaste={onPaste}
            className="inp resize-none leading-6 !py-2 flex-1 disabled:opacity-50"
            enterKeyHint="enter"
          />
          {cfg.features.stt && (
            <MicButton
              dict={dict}
              onClick={() => {
                setErr("");
                cancelCountdown();
                void dict.toggle();
              }}
              disabled={disabled}
              idleTitle="Dictate: sends after 1.5 s of quiet (transcribed on the hub)"
              stopTitle="Stop and send now"
            />
          )}
          {/* While a turn runs, Send still works: the message joins the session's
              input queue and Claude reads it as soon as it can, without
              stopping. Stop is separate, for when you do want to interrupt. */}
          {running && (
            <button type="button" onClick={onStop} className="btn !px-2.5 !py-2 border-red-900/60 text-red-200 hover:bg-red-950/40 shrink-0" title="Interrupt the current turn" aria-label="Stop">
              ■
            </button>
          )}
          <button
            type="button"
            onClick={() => void submit()}
            disabled={disabled || busy || (!text.trim() && !files.length)}
            className="btn-primary !px-3 !py-2 shrink-0"
            title={running ? "Add to the conversation now; Claude reads it as soon as it can, without stopping (Shift or ⌘/Ctrl+Enter)" : "Send (Shift or ⌘/Ctrl+Enter)"}
          >
            Send
          </button>
        </div>
        <div className="text-meta text-zinc-600 mt-1 hidden sm:block">Shift+Enter or ⌘/Ctrl+Enter sends · / for commands · paste or drop files to attach</div>
      </div>
    </div>
  );
}
