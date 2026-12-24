import { useEffect, useMemo, useRef } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { requestArtifact } from "./Inspector";

marked.setOptions({ gfm: true, breaks: true });

const WEB = /^(https?:|mailto:|tel:)/i;

/** A link that names a file on one of the machines (absolute, ~, or relative with an extension). */
export function looksLikePath(href: string) {
  if (WEB.test(href) || href.startsWith("#")) return false;
  return /^(\/|~\/|\.{1,2}\/)/.test(href) || /^[\w.-]+(\/[\w.-]+)*\.\w{1,6}$/.test(href);
}

/**
 * A touch device (phone, tablet): the framed web view is cramped and most
 * sites refuse framing anyway, so web pages go to the native browser there.
 */
const touch = () => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;

/** Open a web page: the native browser on touch devices, the pane's web view on desktop. */
export function openWeb(url: string) {
  if (touch()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  requestArtifact({ url });
  window.dispatchEvent(new CustomEvent("aihome:inspector", { detail: { open: true } }));
}

/** Open a link: files as artifacts in the right pane, web pages via openWeb. */
export function openLink(href: string) {
  if (!href || href.startsWith("#")) return false;
  if (/^https?:/i.test(href)) {
    openWeb(href);
    return true;
  }
  if (looksLikePath(href)) requestArtifact({ path: href }); // "~/" is resolved to the machine's home by the pane, never against cwd
  else return false;
  window.dispatchEvent(new CustomEvent("aihome:inspector", { detail: { open: true } }));
  return true;
}

/**
 * Rendered, sanitised markdown. File links open in the artifact pane; web
 * links open in the pane's web view on desktop, the native browser on touch.
 */
export function Markdown({ text, className = "" }: { text: string; className?: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(text, { async: false }) as string;
    return DOMPurify.sanitize(raw);
  }, [text]);

  // A copy button on every code block (commands copied off the phone are the common case).
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    for (const pre of box.current?.querySelectorAll("pre") ?? []) {
      if (pre.querySelector(".md-copy")) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "md-copy";
      b.textContent = "copy";
      b.setAttribute("aria-label", "copy code");
      pre.appendChild(b);
    }
    // Tables scroll in their own box, and a code block or table too wide for
    // the column is marked: in the wide chat (index.css, .chat) it breaks out
    // of the 768 px prose column instead of scrolling sideways.
    for (const t of box.current?.querySelectorAll(":scope > table") ?? []) {
      const wrap = document.createElement("div");
      wrap.className = "md-table";
      t.replaceWith(wrap);
      wrap.appendChild(t);
    }
    for (const el of box.current?.querySelectorAll<HTMLElement>(":scope > pre, :scope > .md-table") ?? []) {
      el.classList.toggle("md-wide", el.scrollWidth > el.clientWidth + 1);
    }
  }, [html]);

  function onClick(e: React.MouseEvent<HTMLDivElement>) {
    const copy = (e.target as HTMLElement).closest(".md-copy");
    if (copy) {
      const code = copy.parentElement?.querySelector("code")?.textContent ?? "";
      void navigator.clipboard?.writeText(code).then(() => {
        copy.textContent = "copied";
        setTimeout(() => (copy.textContent = "copy"), 1200);
      });
      return;
    }
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    if (openLink(a.getAttribute("href") ?? "")) e.preventDefault();
  }

  return <div ref={box} className={`md text-body leading-6 ${className}`} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Search snippet: the hub marks hits with \u0001…\u0002. */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(/([\u0001\u0002])/);
  let on = false;
  return (
    <span>
      {parts.map((p, i) => {
        if (p === "\u0001") {
          on = true;
          return null;
        }
        if (p === "\u0002") {
          on = false;
          return null;
        }
        return on ? <mark key={i}>{p}</mark> : <span key={i}>{p}</span>;
      })}
    </span>
  );
}
