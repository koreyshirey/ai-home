import { color } from "./tokens";
import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { live } from "./live";
import { tildify } from "./config";

/**
 * A shell on `machine` through its agent. One PTY at a time per mounted
 * component. The hub kills a browser's PTYs when its socket drops, so when
 * the socket comes back the pane opens a fresh shell by itself (unless the
 * shell had exited on its own).
 */
export function Terminal({ machine, cwd }: { machine: string; cwd?: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"connecting" | "open" | "closed">("connecting");
  const [exitMsg, setExitMsg] = useState("");

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let termId = crypto.randomUUID();
    // False once the shell exits by itself: then only ↻ starts a new one.
    let wanted = true;
    const term = new XTerm({
      cursorBlink: true,
      fontSize: 12.5,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      theme: { background: color.surface, foreground: "#e4e4e7", cursor: "#f59e0b", selectionBackground: "#3f3f46" },
      scrollback: 5000,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();

    const enc = (s: string) => btoa(unescape(encodeURIComponent(s)));
    const dec = (b: string) => decodeURIComponent(escape(atob(b)));

    const note = (s: string) => term.write(`\r\n\x1b[90m[${s}]\x1b[0m\r\n`);
    const openPty = () => {
      termId = crypto.randomUUID();
      const ok = live.send({ t: "term.open", termId, machine, cols: term.cols, rows: term.rows, cwd: cwd ?? undefined });
      if (ok) {
        setStatus("connecting");
        setExitMsg("");
      } else {
        setStatus("closed");
        setExitMsg("not connected to the hub · reopens when it is back");
      }
      return ok;
    };

    live.start();
    const offStatus = live.onStatus((st) => {
      if (st === "down" && wanted) {
        setStatus("closed");
        setExitMsg("hub connection lost · reopens when it is back");
        note("connection to the hub lost");
      } else if (st === "open" && wanted) {
        if (openPty()) note("reconnected · new shell");
      }
    });
    const off = live.on((e) => {
      if (e.t === "term.data" && e.termId === termId) {
        term.write(dec(e.data));
        setStatus("open");
      } else if (e.t === "term.exit" && e.termId === termId) {
        setStatus("closed");
        setExitMsg(e.error ? e.error : `exited (${e.code})`);
        note(e.error ?? "exited " + e.code);
        wanted = false;
      }
    });
    openPty();
    const onData = term.onData((d) => live.send({ t: "term.data", termId, data: enc(d) }));
    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
        live.send({ t: "term.resize", termId, cols: term.cols, rows: term.rows });
      } catch {}
    });
    ro.observe(el);
    term.focus();

    return () => {
      ro.disconnect();
      onData.dispose();
      off();
      offStatus();
      live.send({ t: "term.close", termId });
      term.dispose();
    };
  }, [machine, cwd]);

  return (
    <div className="h-full flex flex-col">
      <div className="px-2 py-1 text-meta text-zinc-500 flex items-center gap-2 border-b border-zinc-800/60">
        <span className={`inline-block w-1.5 h-1.5 rounded-full ${status === "open" ? "bg-emerald-400" : status === "connecting" ? "bg-amber-400 animate-pulse" : "bg-zinc-600"}`} />
        <span>
          shell on {machine}
          {cwd ? ` · ${tildify(cwd)}` : ""}
        </span>
        {exitMsg && <span className="text-zinc-600">{exitMsg}</span>}
      </div>
      <div ref={box} className="flex-1 min-h-0 p-1 [&_.xterm]:h-full" style={{ touchAction: "pan-y" }} />
    </div>
  );
}
