import { useEffect, useRef, useState } from "react";
import { isSendKey } from "./sendKey";
import { api, ApiError } from "./api";
import type { Machine } from "./types";
import { Sheet } from "./ui";
import { AttachButtons, AttachmentChips, useAttachments } from "./attachments";
import { MicButton, insertAtCaret, useDictation } from "./mic";
import { cfg } from "./config";

export function NewSession({ machines, initial, onClose, onCreated }: { machines: Machine[]; initial: string; onClose: () => void; onCreated: (id: string) => void }) {
  const hosts = machines.filter((m) => m.online && m.hosts);
  const [machine, setMachine] = useState(initial);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [mode, setMode] = useState("default");
  // The default harness (Settings → Accounts), when this machine can run it; "" = Claude's default.
  const defaultModel = (id: string) => {
    const p = cfg.defaultProvider;
    return p && p !== "claude" && machines.find((m) => m.id === id)?.providers?.includes(p) ? `${p}:default` : "";
  };
  const [model, setModel] = useState(() => defaultModel(initial));
  useEffect(() => setModel(defaultModel(machine)), [machine]); // eslint-disable-line react-hooks/exhaustive-deps
  const { files, add: addFiles, err: fileErr, remove: removeFile } = useAttachments();
  const [drag, setDrag] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [useWs, setUseWs] = useState(false);
  const [wsTitle, setWsTitle] = useState("");
  const wsOk = cfg.features.workspaces && !!machines.find((m) => m.id === machine)?.ws;
  const ref = useRef<HTMLTextAreaElement>(null);
  // Dictation fills the first message; it does not start the session, since
  // machine, mode and model are still being picked here.
  const dict = useDictation((said) => setText((cur) => insertAtCaret(ref.current, cur, said)), setErr);

  async function create() {
    if ((!text.trim() && !files.length) || !machine || busy) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.newSession({ machine, text: text.trim(), name: name.trim() || undefined, mode, model: model || undefined, workspace: useWs && wsOk ? { title: wsTitle.trim() || undefined } : undefined, attachments: files.length ? files.map((a) => ({ name: a.name, mime: a.mime, data: a.data })) : undefined });
      onCreated(r.id);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "failed");
      setBusy(false);
    }
  }

  return (
    <Sheet title="New session" onClose={onClose}>
        <div className="flex flex-wrap gap-2 text-ui">
          <label className="flex items-center gap-1.5">
            <span className="text-zinc-500">on</span>
            <select className="inp !py-1 !w-auto" value={machine} onChange={(e) => setMachine(e.target.value)}>
              {hosts.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            <span className="text-zinc-500">mode</span>
            <select className="inp !py-1 !w-auto" value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="default">Normal · asks</option>
              <option value="acceptEdits">Accept edits</option>
              <option value="plan">Plan · read-only</option>
              <option value="auto">Auto · approves</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            <span className="text-zinc-500">model</span>
            {/* A real select (a datalist shows nothing on a phone until you type), grouped by
                provider from the agent's "models" report; values carry the provider prefix
                ("codex:gpt-6-luna"), Claude's stay bare. An older agent: Claude aliases plus
                "<id>:default" for each other provider it announced. */}
            <select className="inp !py-1 !w-auto max-w-[13rem]" value={model} onChange={(e) => setModel(e.target.value)}>
              <option value="">Claude · default</option>
              {(() => {
                const mm = machines.find((m) => m.id === machine);
                const groups = mm?.models?.length
                  ? mm.models
                  : [
                      { provider: "claude", label: "Claude", models: ["opus", "sonnet", "haiku", "fable", "opus[1m]"].map((v) => ({ value: v, name: v, resolved: null })) },
                      ...(mm?.providers ?? []).map((p) => ({ provider: p, label: p, models: [] })),
                    ];
                return groups.map((g) => (
                  <optgroup key={g.provider} label={g.label}>
                    {g.provider !== "claude" && <option value={`${g.provider}:default`}>{g.label} · default</option>}
                    {(g.models ?? []).map((x) => (
                      <option key={x.value} value={x.value}>
                        {g.provider === "claude" ? `Claude · ${x.name}` : `${g.label} · ${x.name}`}
                      </option>
                    ))}
                  </optgroup>
                ));
              })()}
            </select>
          </label>
        </div>
        <input className="inp" placeholder="name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        {cfg.features.workspaces && <label className={`flex items-center gap-2 text-ui ${wsOk ? "" : "opacity-50"}`} title={wsOk ? `Its own git worktrees under ~/${cfg.projectsDir}/.ws, branch ws/<id>; land with ws land. No other session can touch its files.` : "this machine's agent has no workspace support yet"}>
          <input type="checkbox" disabled={!wsOk} checked={useWs && wsOk} onChange={(e) => setUseWs(e.target.checked)} />
          <span>own workspace</span>
          {useWs && wsOk && <input className="inp !py-0.5 flex-1 min-w-0" placeholder="workspace title (defaults to the session name)" value={wsTitle} onChange={(e) => setWsTitle(e.target.value)} />}
        </label>}
        <div
          className={`rounded-md ${drag ? "ring-1 ring-amber-500/60" : ""}`}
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
          <AttachmentChips files={files} onRemove={removeFile} />
          <textarea
            ref={ref}
            autoFocus
            className="inp resize-none w-full"
            rows={4}
            placeholder={`First message… (runs from ~/${cfg.projectsDir}, so start with the project)`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (isSendKey(e)) { e.preventDefault(); create(); } }}
            onPaste={(e) => {
              const pasted = Array.from(e.clipboardData.files ?? []);
              if (pasted.length) {
                e.preventDefault();
                void addFiles(pasted);
              }
            }}
          />
        </div>
        {(err || fileErr) && <div className="text-ui text-red-400">{err || fileErr}</div>}
        <div className="flex items-center gap-2">
          <AttachButtons onFiles={addFiles} disabled={busy} />
          {cfg.features.stt && (
            <MicButton
              dict={dict}
              onClick={() => {
                setErr("");
                void dict.toggle();
              }}
              disabled={busy}
              idleTitle="Dictate the first message (stops after 1.5 s of quiet; transcribed on the hub)"
              stopTitle="Stop and transcribe now"
            />
          )}
          <span className="flex-1" />
          <button type="button" className="tap btn text-body" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="tap btn-primary text-body" disabled={busy || (!text.trim() && !files.length) || !machine} onClick={create} title="Shift or ⌘/Ctrl+Enter">
            {busy ? "Starting…" : `Start on ${machine}`}
          </button>
        </div>
    </Sheet>
  );
}
