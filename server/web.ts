// Reader mode for the pane's web view: the hub fetches a page so a site that
// forbids framing still shows inside AI Home. Scripts and framing/CSP go;
// a <base> keeps the page's own CSS and images loading; links are rewritten
// to come back through here. Static reading only, by design.
import { Hono } from "hono";

export const web = new Hono();

const MAX = 6 * 1024 * 1024;
const UA = "Mozilla/5.0 (compatible; AI Home reader)";

function proxied(origin: string, target: string) {
  return `${origin}/api/web?url=${encodeURIComponent(target)}`;
}

function abs(base: string, href: string): string | null {
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}

function rewrite(html: string, finalUrl: string, origin: string): string {
  let out = html;
  // scripts, inline event handlers and framing/CSP metas
  out = out.replace(/<script\b[\s\S]*?<\/script\s*>/gi, "");
  out = out.replace(/<meta[^>]+http-equiv=["']?(content-security-policy|x-frame-options)["']?[^>]*>/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  // links come back through the reader; targets never open tabs
  out = out.replace(/<a\b([^>]*?)\shref=("([^"]*)"|'([^']*)')/gi, (m, pre: string, _q: string, h1?: string, h2?: string) => {
    const href = h1 ?? h2 ?? "";
    if (!href || href.startsWith("#") || /^(mailto:|tel:|javascript:)/i.test(href)) return m;
    const target = abs(finalUrl, href);
    if (!target || !/^https?:/.test(target)) return m;
    return `<a${pre.replace(/\starget=("[^"]*"|'[^']*'|[^\s>]+)/gi, "")} href="${proxied(origin, target)}"`;
  });
  const base = `<base href="${finalUrl.replace(/"/g, "&quot;")}" target="_self">`;
  const style = `<style>html{color-scheme:light dark}body{max-width:100%;overflow-x:hidden}</style>`;
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head([^>]*)>/i, `<head$1>${base}${style}`);
  else out = `${base}${style}${out}`;
  return out;
}

web.get("/", async (c) => {
  const url = c.req.query("url") ?? "";
  if (!/^https?:\/\//i.test(url)) return c.text("bad url", 400);
  const origin = new URL(c.req.url).origin.replace(/^http:\/\/host\.docker\.internal:\d+/, "");
  const forwardedOrigin = c.req.header("x-forwarded-host") ? `${c.req.header("x-forwarded-proto") ?? "https"}://${c.req.header("x-forwarded-host")}` : origin;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  try {
    const r = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8" }, redirect: "follow", signal: ac.signal });
    const type = r.headers.get("content-type") ?? "application/octet-stream";
    if (!r.ok) return c.text(`${r.status} ${r.statusText} from ${new URL(url).host}`, 502);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX) return c.text("page too large for reader mode", 413);
    if (/text\/html|application\/xhtml/i.test(type)) {
      const html = rewrite(buf.toString("utf8"), r.url || url, forwardedOrigin);
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, max-age=120", "x-reader-final-url": r.url || url } });
    }
    // images, PDFs, plain text: pass through
    return new Response(new Uint8Array(buf), { headers: { "content-type": type, "cache-control": "private, max-age=120" } });
  } catch (e) {
    return c.text(`could not fetch: ${(e as Error).message}`, 502);
  } finally {
    clearTimeout(timer);
  }
});
