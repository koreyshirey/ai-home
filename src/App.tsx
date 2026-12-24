import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import type { Filters, Overview, Session } from "./types";
import { Login } from "./Login";
import { Nav, navOrder } from "./Nav";
import { ShortcutSheet } from "./Shortcuts";
import { SessionView } from "./SessionView";
import { NewSession } from "./NewSession";
import { Gallery } from "./Gallery";
import { Commits } from "./Commits";
import { Deploys } from "./Deploys";
import { Usage } from "./Usage";
import { AppsAdmin } from "./AppsAdmin";
import { Settings } from "./Settings";
import { Tasks, navigate } from "./Tasks";
import { cfg, setConfig, type ClientConfig } from "./config";
import { AttentionContext, Empty, NavToggle, Toaster, needsYou } from "./ui";
import { useLive, useLiveDown } from "./useLive";
import { ClaudeLogin } from "./ClaudeLogin";
import { CodexLogin } from "./CodexLogin";
import { useDrawerSwipe } from "./swipe";

// A cold launch (the PWA's start_url is "/", e.g. after the app was killed)
// reopens the session or page that was last on screen. Runs once, before the
// first render reads the path; a tapped notification still wins (openUrl).
const LAST_KEY = "aihome.last";
try {
  const last = localStorage.getItem(LAST_KEY);
  if (location.pathname === "/" && !location.search && last?.startsWith("/") && last !== "/") history.replaceState(null, "", last);
} catch {
  /* storage may be unavailable */
}

function currentId(): string | null {
  const m = location.pathname.match(/^\/s\/([0-9a-f-]{8,})/);
  return m ? m[1] : null;
}
type Page = "session" | "artifacts" | "commits" | "usage" | "tasks" | "deploys" | "apps" | "settings";
function currentPage(): Page {
  if (location.pathname === "/artifacts") return "artifacts";
  if (location.pathname.startsWith("/commits")) return "commits";
  if (location.pathname === "/deploys" || location.pathname.startsWith("/deploys/")) return "deploys";
  if (location.pathname === "/usage") return "usage";
  if (location.pathname === "/settings") return "settings";
  if (location.pathname === "/admin/apps" || location.pathname.startsWith("/admin/apps/")) return "apps";
  if (location.pathname === "/tasks" || location.pathname.startsWith("/t/")) return "tasks";
  return "session";
}

/** /commits/<repo>/<sha>: a deploy's commit list links here. */
function commitFromPath(): { repo: string; sha: string } | null {
  const m = location.pathname.match(/^\/commits\/([^/]+)\/([0-9a-f]{7,40})$/);
  return m ? { repo: decodeURIComponent(m[1]), sha: m[2] } : null;
}

export default function App() {
  const [auth, setAuth] = useState<"checking" | "login" | "setup" | "ok">("checking");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [filters, setFilters] = useState<Filters | null>(null);
  const [id, setId] = useState<string | null>(currentId());
  const [page, setPage] = useState<Page>(currentPage());
  const [, setSession] = useState<Session | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  // Desktop only: the sessions panel folds away to give the chat the width.
  const [navCollapsed, setNavCollapsed] = useState(() => localStorage.getItem("aihome.nav") === "collapsed");
  function setCollapsed(v: boolean) {
    setNavCollapsed(v);
    try {
      localStorage.setItem("aihome.nav", v ? "collapsed" : "open");
    } catch {
      /* storage may be unavailable */
    }
  }
  // The right pane is per session: each remembers whether it was open.
  const [inspectorBy, setInspectorBy] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("aihome.inspector.by") ?? "{}") as Record<string, boolean>;
    } catch {
      return {};
    }
  });
  const setInspectorFor = useCallback((sid: string, open: boolean | ((prev: boolean) => boolean)) => {
    setInspectorBy((m) => {
      const next = { ...m, [sid]: typeof open === "function" ? open(!!m[sid]) : open };
      try {
        localStorage.setItem("aihome.inspector.by", JSON.stringify(next));
      } catch {
        /* storage may be unavailable */
      }
      return next;
    });
  }, []);
  const inspector = !!(id && inspectorBy[id]);
  // Phone gestures: swipe right/left opens/closes the sessions drawer (swipe.ts).
  const asideRef = useRef<HTMLElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  useDrawerSwipe({
    navOpen,
    setNavOpen,
    navPinned: !id && page === "session",
    aside: asideRef,
    backdrop: backdropRef,
    inspectorOpen: inspector,
    setInspector: id && page === "session" ? (v) => setInspectorFor(id, v) : null,
  });
  const [refreshKey, setRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const [newOn, setNewOn] = useState<string | null>(null);
  // ?claude-login=<machine> (the push when a machine's login breaks) opens the sign-in sheet.
  const [loginOn, setLoginOn] = useState<string | null>(takeLoginParam);
  const [codexOn, setCodexOn] = useState<string | null>(null);
  // openLogin(machine, harness) from Settings, a failed session or the sidebar.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ machine: string; harness: string }>).detail;
      if (d.harness === "codex") setCodexOn(d.machine);
      else setLoginOn(d.machine);
    };
    window.addEventListener("aihome:login", on);
    return () => window.removeEventListener("aihome:login", on);
  }, []);

  const [central, setCentral] = useState<ClientConfig["features"]["centralAuth"]>(null);
  const [oidc, setOidc] = useState<ClientConfig["features"]["centralAuth"]>(null);
  const checkMe = useCallback(() => {
    api
      .me()
      .then((m) => {
        setConfig(m.config);
        setAuth("ok");
      })
      .catch((e) => {
        if (e instanceof ApiError) {
          setCentral((e.body.centralAuth as ClientConfig["features"]["centralAuth"]) ?? null);
          setOidc((e.body.oidc as ClientConfig["features"]["centralAuth"]) ?? null);
        }
        setAuth(e instanceof ApiError && e.body.setup ? "setup" : "login");
      });
  }, []);
  useEffect(checkMe, [checkMe]);

  // Remember where we are for the next cold launch (see LAST_KEY).
  useEffect(() => {
    try {
      if (id || page !== "session") localStorage.setItem(LAST_KEY, location.pathname);
    } catch {
      /* storage may be unavailable */
    }
  }, [id, page]);

  const reload = useCallback(() => {
    api.overview().then(setOverview).catch(() => {});
    api.filters().then(setFilters).catch(() => {});
  }, []);

  useEffect(() => {
    if (auth === "ok") reload();
  }, [auth, reload]);

  // Track the visual viewport (iOS keyboard) so the app never leaves a gap
  // under the composer or scrolls the whole page.
  //
  // iOS fires the visualViewport resize as the keyboard *starts* to rise,
  // before the keyboard's accessory/suggestion bar has settled, and often
  // sends nothing afterwards. Measuring only on that event leaves the root
  // one bar too tall, so the composer sits under the bar. Re-measure on
  // every frame until the keyboard animation is over (~700 ms), and also on
  // focus changes, which are the real "keyboard is moving" signal.
  //
  // ?vv in the URL shows a live readout of the numbers, for when a new iOS
  // release lies about them again.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const debug = new URLSearchParams(location.search).has("vv");
    let readout: HTMLDivElement | null = null;
    if (debug) {
      readout = document.createElement("div");
      readout.style.cssText =
        "position:fixed;top:env(safe-area-inset-top);right:4px;z-index:9999;font:10px ui-monospace,monospace;background:#000c;color:#fc0;padding:2px 4px;pointer-events:none;white-space:pre";
      document.body.appendChild(readout);
    }
    // Keyboard detection compares against the TALLEST visual viewport seen at
    // this width, not window.innerHeight: in an iOS 26 home-screen app
    // innerHeight shrinks with the keyboard, so innerHeight - vv.height stays
    // ~0, and a focused field is no proof either (iOS keeps focus after the
    // keyboard is dismissed — that left a 64px dead band under the composer).
    const tallest = new Map<number, number>();
    // Safe-area insets as numbers, for the telemetry below.
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)";
    document.body.appendChild(probe);
    let state = { keyboard: false };
    // iOS sometimes reports a garbage visual viewport ([vv] telemetry
    // 2026-11-23: height -62 and -33554432). Written straight into --vvh that
    // is an invalid height, #root falls back to auto and grows to its content
    // (16026px): composer off screen, nothing scrolls, the app looks frozen
    // until force-closed, because no further viewport event arrives. Distrust
    // any implausible reading, use innerHeight, and measure again shortly.
    let retryT: ReturnType<typeof setTimeout> | undefined;
    const plausible = (h: number) => Number.isFinite(h) && h >= 100 && h <= Math.max(screen.height, window.innerHeight) + 100;
    // iOS also leaves the visual viewport at its keyboard-era height after the
    // keyboard has gone ([vv] 2026-12-22 22:01: inner 812, vv 484, focus BODY):
    // the app sat in the top 60% of the screen with the bottom blank. With no
    // field focused the keyboard cannot be up, and in an iOS 26 home-screen
    // app innerHeight shrinks with a real keyboard anyway (416 = vv 416), so
    // a vv well short of innerHeight with nothing focused is stale.
    const editing = () => {
      const a = document.activeElement as HTMLElement | null;
      return !!a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT" || a.tagName === "SELECT" || a.isContentEditable);
    };
    const apply = () => {
      const root = document.documentElement.style;
      const stale = !editing() && vv.height < window.innerHeight - 120;
      const ok = !stale && plausible(vv.height);
      const h = ok ? vv.height : window.innerHeight;
      const t = ok && Number.isFinite(vv.offsetTop) && vv.offsetTop >= 0 && vv.offsetTop <= screen.height ? vv.offsetTop : 0;
      root.setProperty("--vvh", `${Math.round(h)}px`);
      root.setProperty("--vvt", `${Math.round(t)}px`);
      clearTimeout(retryT);
      if (!ok && !stale) retryT = setTimeout(settle, 250);
      const w = Math.round(vv.width);
      const top = Math.max(tallest.get(w) ?? 0, h, window.innerHeight);
      tallest.set(w, top);
      const keyboard = top - h > 120;
      // No pad over the keyboard: with the opaque status bar (index.html) the
      // iOS 26 visual viewport already ends above the floating ^ ⌄ ✓ bar; a
      // 64px pad for it left a 75pt gap (phone screenshot 2026-10-25).
      root.setProperty("--kb-inset", keyboard ? "0px" : "env(safe-area-inset-bottom)");
      document.documentElement.classList.toggle("kb-open", keyboard);
      state = { keyboard };
      if (readout)
        readout.textContent = `inner ${window.innerHeight} vv ${Math.round(vv.height)}@${Math.round(vv.offsetTop)} tallest ${Math.round(top)}\nscreen ${screen.height} kb ${keyboard ? "open" : "closed"}`;
    };
    // After the viewport settles, phones report what they measured
    // (server log line "[vv]"); only touch devices, only when it changed.
    let lastSent = "";
    const report = () => {
      if (!matchMedia("(pointer: coarse)").matches) return;
      const cs = getComputedStyle(probe);
      const rect = (q: string) => {
        const r = document.querySelector(q)?.getBoundingClientRect();
        return r ? [Math.round(r.top), Math.round(r.bottom)] : null;
      };
      const snap = {
        ua: navigator.userAgent.replace(/^.*?\(([^)]*)\).*$/, "$1"),
        standalone: matchMedia("(display-mode: standalone)").matches,
        screen: [screen.width, screen.height],
        inner: [window.innerWidth, window.innerHeight],
        vv: [Math.round(vv.width), Math.round(vv.height), Math.round(vv.offsetTop)],
        tallest: tallest.get(Math.round(vv.width)),
        scrollY: Math.round(window.scrollY),
        safe: [parseFloat(cs.paddingTop), parseFloat(cs.paddingBottom)],
        kb: state.keyboard,
        focus: document.activeElement?.tagName,
        root: rect("#root"),
        header: rect("main header"),
        composer: rect("main textarea"),
      };
      const json = JSON.stringify(snap);
      if (json === lastSent) return;
      lastSent = json;
      fetch("/api/client-log", { method: "POST", headers: { "content-type": "application/json" }, body: json, credentials: "same-origin" }).catch(() => {});
    };
    let raf = 0;
    let until = 0;
    let reportT: ReturnType<typeof setTimeout> | undefined;
    // #root is fixed, so with the keyboard closed the window never needs to
    // be scrolled. iOS sometimes leaves it scrolled (by the 62pt status bar,
    // [vv] telemetry 2026-11), which draws the app shifted down while taps
    // land at the old positions: the "moved down and unresponsive" state.
    // Checked once the viewport has settled, never mid keyboard animation.
    let unscrollT: ReturnType<typeof setTimeout> | undefined;
    const unscroll = () => {
      apply();
      if (!state.keyboard && (window.scrollY || window.scrollX)) {
        window.scrollTo(0, 0);
        apply();
      }
    };
    const settle = () => {
      until = performance.now() + 700;
      clearTimeout(reportT);
      reportT = setTimeout(report, 1200);
      clearTimeout(unscrollT);
      unscrollT = setTimeout(unscroll, 900);
      if (raf) return;
      const tick = () => {
        apply();
        raf = performance.now() < until ? requestAnimationFrame(tick) : 0;
      };
      raf = requestAnimationFrame(tick);
    };
    apply();
    reportT = setTimeout(report, 1500);
    vv.addEventListener("resize", settle);
    vv.addEventListener("scroll", settle);
    document.addEventListener("focusin", settle);
    document.addEventListener("focusout", settle);
    // Back from the background iOS often sends no viewport event at all, so
    // --vvh/--vvt can still hold keyboard-era numbers (top 396px): re-measure.
    const onShow = () => {
      if (document.visibilityState === "visible") settle();
    };
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("pageshow", onShow);
    window.addEventListener("resize", settle);
    window.addEventListener("orientationchange", settle);
    return () => {
      cancelAnimationFrame(raf);
      vv.removeEventListener("resize", settle);
      vv.removeEventListener("scroll", settle);
      document.removeEventListener("focusin", settle);
      document.removeEventListener("focusout", settle);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("resize", settle);
      window.removeEventListener("orientationchange", settle);
      clearTimeout(unscrollT);
      clearTimeout(retryT);
      clearTimeout(reportT);
      probe.remove();
      readout?.remove();
    };
  }, []);

  useEffect(() => {
    const onPop = () => {
      setId(currentId());
      setPage(currentPage());
    };
    window.addEventListener("popstate", onPop);
    const onInspector = (ev: Event) => {
      const sid = currentId();
      if ((ev as CustomEvent).detail?.open && sid) setInspectorFor(sid, true);
    };
    window.addEventListener("aihome:inspector", onInspector);
    // A tapped notification hands the app its target instead of reloading.
    let lastOpen = { url: "", at: 0 };
    const openUrl = (url: string) => {
      // The same tap can arrive by message, broadcast and the parked copy.
      if (lastOpen.url === url && Date.now() - lastOpen.at < 5_000) return;
      lastOpen = { url, at: Date.now() };
      if (location.pathname + location.search !== url) history.pushState(null, "", url);
      const lm = takeLoginParam();
      if (lm) setLoginOn(lm);
      onPop();
    };
    const onSw = (ev: MessageEvent) => {
      const d = ev.data as { type?: string; url?: string };
      if (d?.type === "open" && d.url) {
        if (typeof caches !== "undefined") caches.delete("aihome-open").catch(() => {});
        openUrl(d.url);
      }
    };
    // The same target, parked by sw.js in Cache Storage: the path that survives
    // iOS dropping the message to a suspended app, or a cold launch on "/".
    const takeParked = async () => {
      if (typeof caches === "undefined") return;
      try {
        const r = await (await caches.open("aihome-open")).match("/__open");
        if (!r) return;
        await caches.delete("aihome-open");
        const d = (await r.json()) as { url?: string; at?: number };
        if (d.url?.startsWith("/") && Date.now() - (d.at ?? 0) < 2 * 60_000) openUrl(d.url);
      } catch {
        /* storage may be unavailable */
      }
    };
    // iOS can bring the app forward before sw.js has parked the target, so
    // keep looking for a few seconds rather than once.
    let retries: number[] = [];
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      retries.forEach(clearTimeout);
      retries = [0, 400, 1200, 2500, 4500].map((ms) => window.setTimeout(() => void takeParked(), ms));
    };
    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel("aihome-open");
      bc.onmessage = (ev) => onSw(ev);
    } catch {
      /* no BroadcastChannel */
    }
    onVisible();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    navigator.serviceWorker?.addEventListener("message", onSw);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("aihome:inspector", onInspector);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      navigator.serviceWorker?.removeEventListener("message", onSw);
      retries.forEach(clearTimeout);
      bc?.close();
    };
  }, [setInspectorFor]);

  useLive((e) => {
    // Back from a dropped socket or a sleeping phone: refetch what was missed.
    if (e.t === "resync") {
      reload();
      setRefreshKey((k) => k + 1);
      setSessionKey((k) => k + 1);
      return;
    }
    if (e.t === "machines" || e.t === "running" || e.t === "hosted" || e.t === "hstate") reload();
    // A plugin was switched on or off: pages and nav links follow without a reload.
    if (e.t === "config")
      api.me().then((m) => {
        setConfig(m.config);
        setRefreshKey((k) => k + 1);
      }).catch(() => {});
    if (e.t === "sessions" || e.t === "session") {
      setRefreshKey((k) => k + 1);
      const ids = e.t === "sessions" ? e.ids : [e.id];
      if (id && ids.includes(id)) setSessionKey((k) => k + 1);
      reload();
    }
  });

  const down = useLiveDown();
  // Sessions other than this one that wait on you (a question or an unread
  // reply): badge on ☰ and in the tab title.
  const waiting = (overview?.active ?? []).filter((s) => needsYou(s) && s.id !== id);
  const attention = waiting.length;
  // The next waiting session after this one, in the nav's order (wrapping round).
  const nextWaiting = (() => {
    const list = overview?.active ?? [];
    const at = id ? list.findIndex((s) => s.id === id) : -1;
    return [...list.slice(at + 1), ...list.slice(0, at + 1)].find((s) => needsYou(s) && s.id !== id)?.id ?? null;
  })();
  // Read state: the open session's replies count as read while this tab is
  // visible; coming back to the tab reads whatever arrived meanwhile.
  const openUnread = !!(id && overview?.active.find((s) => s.id === id)?.unread);
  useEffect(() => {
    if (!id) return;
    const mark = () => {
      if (document.visibilityState === "visible" && openUnread) void api.seen(id).catch(() => {});
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [id, openUnread]);
  useEffect(() => {
    const total = (overview?.active ?? []).filter(needsYou).length;
    document.title = total ? `(${total}) AI Home` : "AI Home";
  }, [overview]);

  // Desktop keys (Shortcuts.tsx lists them; ? opens the list). The handler is
  // registered once and reads the latest state through a ref.
  const [keysOpen, setKeysOpen] = useState(false);
  const keys = useRef({ navOpen, inspector, id, nextWaiting, order: navOrder(overview), open: (_: string) => {}, toggleInspector: () => {}, openTasks: () => {}, openDeploys: () => {}, openSettings: () => {} });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = keys.current;
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      // The terminal owns its keys (vim needs Esc, the shell needs Alt+arrows).
      if (t?.closest?.(".xterm")) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setNavOpen(true);
        setNavCollapsed((c) => {
          if (c) localStorage.setItem("aihome.nav", "open");
          return false;
        });
        setTimeout(() => window.dispatchEvent(new CustomEvent("aihome:search")), 50);
        return;
      }
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (typing) (t as HTMLElement).blur();
        else if (k.navOpen) setNavOpen(false);
        else if (k.inspector) k.toggleInspector();
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey) {
        // e.code, not e.key: on a Mac, Option+N types a dead key.
        if (e.code === "ArrowUp" || e.code === "ArrowDown") {
          const list = k.order;
          if (!list.length) return;
          e.preventDefault();
          const at = k.id ? list.findIndex((x) => x.id === k.id) : -1;
          const step = e.code === "ArrowDown" ? 1 : -1;
          const to = at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length;
          k.open(list[to].id);
        } else if (e.code === "KeyN" && k.nextWaiting) {
          e.preventDefault();
          k.open(k.nextWaiting);
        } else if (e.code === "KeyH" && k.id) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("aihome:header"));
        } else if (e.code === "KeyI" && k.id) {
          e.preventDefault();
          k.toggleInspector();
        }
        return;
      }
      if (typing || e.metaKey || e.ctrlKey) return;
      if (e.key === "?") {
        e.preventDefault();
        setKeysOpen(true);
      } else if (e.key === "t") {
        e.preventDefault();
        k.openTasks();
      } else if (e.key === "d") {
        e.preventDefault();
        k.openDeploys();
      } else if (e.key === ",") {
        e.preventDefault();
        k.openSettings();
      } else if (e.key === "/") {
        const box = document.querySelector<HTMLTextAreaElement>("main textarea");
        if (box && !box.disabled) {
          e.preventDefault();
          box.focus();
        }
      }
    };
    const onKeysSheet = () => setKeysOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("aihome:keys", onKeysSheet);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("aihome:keys", onKeysSheet);
    };
  }, []);

  function open(sid: string, aid?: number) {
    history.pushState(null, "", `/s/${sid}${aid ? `?artifact=${aid}` : ""}`);
    setId(sid);
    setPage("session");
    setNavOpen(false);
    if (aid) setInspectorFor(sid, true);
  }

  function openPage(p: Exclude<Page, "session">) {
    history.pushState(null, "", p === "apps" ? "/admin/apps" : `/${p}`);
    setId(null);
    setPage(p);
    setNavOpen(false);
  }

  function toggleInspector() {
    if (id) setInspectorFor(id, (v) => !v);
  }
  keys.current = { navOpen, inspector, id, nextWaiting, order: navOrder(overview), open, toggleInspector, openTasks: () => cfg.features.tasks && openPage("tasks"), openDeploys: () => cfg.features.deploys && openPage("deploys"), openSettings: () => openPage("settings") };

  if (auth === "checking") return <Empty>…</Empty>;
  if (auth !== "ok") return <Login setup={auth === "setup"} central={central} oidc={oidc} onDone={checkMe} />;
  // A page whose integration is off falls back to the session list.
  const shown: Page = (page === "tasks" && !cfg.features.tasks) || (page === "deploys" && !cfg.features.deploys) || (page === "commits" && !cfg.features.git) ? "session" : page;

  // Below lg the sessions list is a full screen, not a side drawer: it is the
  // home screen (no session open) and ‹ in a session's header comes back to it.
  const listHome = !id && page === "session";
  const showList = navOpen || listHome;

  return (
    <AttentionContext.Provider value={{ n: attention, next: nextWaiting ? () => open(nextWaiting) : null }}>
    <div className="h-full flex overflow-hidden">
      {/* Left: navigation. Drawer below lg. */}
      <aside
        ref={asideRef}
        className={`safe-top safe-bottom fixed inset-y-0 left-0 z-30 w-full bg-panel lg:border-r border-zinc-800/80 transform transition-transform duration-200 ease-out lg:static lg:translate-x-0 lg:w-[300px] lg:shrink-0 ${
          showList ? "translate-x-0" : "-translate-x-full"
        } ${navCollapsed ? "lg:hidden" : ""}`}
      >
        <Nav overview={overview} current={id} onOpen={open} onNew={(m) => setNewOn(m)} onClaudeLogin={(m) => setLoginOn(m)} onGallery={() => openPage("artifacts")} onCommits={() => openPage("commits")} onUsage={() => openPage("usage")} onApps={() => openPage("apps")} onSettings={() => openPage("settings")} onTasks={() => openPage("tasks")} onDeploys={() => openPage("deploys")} onSchedules={() => { navigate("/deploys/schedules"); setNavOpen(false); }} onCollapse={() => setCollapsed(true)} onClose={listHome ? undefined : () => setNavOpen(false)} refreshKey={refreshKey} />
      </aside>
      {/* Always mounted below lg so a swipe can fade it in with the drawer. */}
      <div
        ref={backdropRef}
        aria-hidden="true"
        className={`fixed inset-0 z-20 bg-black/50 lg:hidden transition-opacity duration-200 ${showList ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        onClick={() => setNavOpen(false)}
      />
      {navCollapsed && (
        <button type="button" onClick={() => setCollapsed(false)} title="show the sessions panel" className="safe-top hidden lg:flex fixed top-2 left-2 z-30 items-center gap-1 px-2 h-7 rounded bg-panel border border-zinc-800/80 text-zinc-400 hover:text-zinc-100 text-ui">
          <img src="/icon.svg" alt="" className="w-4 h-4 rounded" />▸
        </button>
      )}

      {/* Main: the session */}
      <main className="safe-top flex-1 min-w-0 flex flex-col">
        {shown === "artifacts" ? (
          <Gallery onOpen={open} onToggleNav={() => setNavOpen(true)} />
        ) : shown === "commits" ? (
          <Commits key={location.pathname} initial={commitFromPath()} onOpenSession={open} onToggleNav={() => setNavOpen(true)} machines={overview?.machines ?? []} />
        ) : shown === "deploys" ? (
          <Deploys onOpenSession={open} onToggleNav={() => setNavOpen(true)} />
        ) : shown === "usage" ? (
          <Usage onToggleNav={() => setNavOpen(true)} />
        ) : shown === "settings" ? (
          <Settings onToggleNav={() => setNavOpen(true)} machines={overview?.machines ?? []} />
        ) : shown === "apps" ? (
          <AppsAdmin onToggleNav={() => setNavOpen(true)} />
        ) : shown === "tasks" ? (
          <Tasks onOpenSession={open} onToggleNav={() => setNavOpen(true)} machines={overview?.machines ?? []} />
        ) : id ? (
          <SessionView id={id} filters={filters} machines={overview?.machines ?? []} refreshKey={sessionKey} inspectorOpen={inspector} onToggleInspector={toggleInspector} onToggleNav={() => setNavOpen(true)} onSession={setSession} onOpen={open} seed={overview?.active.find((x) => x.id === id) ?? null} />
        ) : (
          <div className="h-full flex flex-col">
            <div className="lg:hidden px-3 py-1 flex items-center gap-2 border-b border-zinc-800/80">
              <NavToggle onClick={() => setNavOpen(true)} />
              <span className="font-medium">AI Home</span>
            </div>
            <Empty>
              <div className="space-y-3">
                <div>
                  <div className="text-zinc-300 mb-1">Pick a session</div>
                  <div className="text-ui">Active ones sit under their machine; everything else is in the archive.</div>
                </div>
                {overview?.machines.some((m) => m.online && m.hosts) && (
                  <button type="button" className="btn-primary text-body" onClick={() => setNewOn(overview.machines.find((m) => m.online && m.hosts)!.id)}>
                    + New session
                  </button>
                )}
              </div>
            </Empty>
          </div>
        )}
      </main>

      {loginOn && overview?.machines.some((m) => m.id === loginOn) && (
        <ClaudeLogin machine={overview.machines.find((m) => m.id === loginOn)!} onClose={() => setLoginOn(null)} />
      )}
      {codexOn && overview?.machines.some((m) => m.id === codexOn) && (
        <CodexLogin machine={overview.machines.find((m) => m.id === codexOn)!} onClose={() => setCodexOn(null)} />
      )}

      {newOn && overview && (
        <NewSession
          machines={overview.machines}
          initial={newOn}
          onClose={() => setNewOn(null)}
          onCreated={(sid) => {
            setNewOn(null);
            open(sid);
            reload();
          }}
        />
      )}

      {down && (
        <div className="fixed top-14 inset-x-0 z-50 flex justify-center pointer-events-none" role="status">
          <div className="rounded-full border border-amber-700/60 bg-need-wash px-3 py-0.5 text-ui text-amber-200 shadow-lg flex items-center gap-1.5">
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
            Reconnecting to the hub… live updates paused
          </div>
        </div>
      )}
      {keysOpen && <ShortcutSheet onClose={() => setKeysOpen(false)} />}
      <Toaster />
    </div>
    </AttentionContext.Provider>
  );
}

/** Reads and removes ?claude-login=<machine> from the address bar. */
function takeLoginParam(): string | null {
  const u = new URL(location.href);
  const m = u.searchParams.get("claude-login");
  if (!m) return null;
  u.searchParams.delete("claude-login");
  history.replaceState(null, "", u.pathname + u.search + u.hash);
  return m;
}
