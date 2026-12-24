import { color } from "./tokens";
import { useEffect, useMemo, useRef, useState } from "react";
import { diffLines } from "diff";
import { api, fmtDateTime } from "./api";
import type { Artifact } from "./types";
import { Markdown, openWeb } from "./Markdown";
import { tildify } from "./config";

type Full = Artifact & { content: string | null };
type Prev = { id: number; content: string | null; version: number } | null;

export const KIND_ICON: Record<string, string> = { markdown: "📝", code: "{ }", html: "🌐", page: "🌐", svg: "◈", data: "⌗", image: "🖼", model: "⬡", pdf: "📄", edit: "✎", other: "•" };

export function home(p: string | null) {
  return tildify(p ?? "");
}

/** One artifact, rendered for its kind. */
export function ArtifactView({ aid, sessionId, machine }: { aid: number; sessionId: string; machine: string | null }) {
  const [a, setA] = useState<Full | null>(null);
  const [prev, setPrev] = useState<Prev>(null);
  const [err, setErr] = useState("");
  const [showDiff, setShowDiff] = useState(false); // full content first; "diff vs vN" on request

  useEffect(() => {
    setA(null);
    setErr("");
    api
      .artifact(aid)
      .then((r) => {
        setA(r.artifact);
        setPrev(r.prev);
      })
      .catch((e) => setErr(e.message));
  }, [aid]);

  if (err) return <div className="p-3 text-ui text-red-300">{err}</div>;
  if (!a) return <div className="p-3 text-ui text-zinc-500">Loading…</div>;

  const fileUrl = a.path ? api.fileUrl(sessionId, a.path, machine ?? undefined) : null;
  const header = (
    <div className="px-3 py-1.5 border-b border-zinc-800/60 text-small text-zinc-500 flex items-center gap-2 flex-wrap">
      <span>{KIND_ICON[a.kind] ?? "•"}</span>
      <span className="font-mono text-zinc-300 truncate" title={a.path ?? ""}>
        {a.path ? home(a.path) : a.title ?? a.kind}
      </span>
      {a.version > 1 && <span>v{a.version}</span>}
      {a.size != null && <span>{a.size < 1024 ? `${a.size} B` : `${(a.size / 1024).toFixed(0)} KB`}</span>}
      <span>{fmtDateTime(a.ts)}</span>
      {prev && a.kind !== "edit" && (
        <button type="button" className="hover:text-zinc-200" onClick={() => setShowDiff((v) => !v)}>
          {showDiff ? "show full" : `diff vs v${prev.version}`}
        </button>
      )}
      {fileUrl && (a.kind === "image" || a.kind === "model" || a.kind === "pdf" || a.kind === "page" || a.kind === "html" || a.kind === "svg") && (
        <a className="hover:text-zinc-200 ml-auto" href={fileUrl} target="_blank" rel="noreferrer">
          open file ↗
        </a>
      )}
      {typeof a.meta.url === "string" && (
        <button type="button" className="hover:text-zinc-200" onClick={() => openWeb(String(a.meta.url))}>
          claude.ai page
        </button>
      )}
    </div>
  );

  let body: React.ReactNode;
  switch (a.kind) {
    case "markdown":
      body = <div className="p-3">{prev && showDiff && prev.content != null ? <DiffBlock oldText={prev.content} newText={a.content ?? ""} /> : <Markdown text={a.content ?? ""} />}</div>;
      break;
    case "edit": {
      const edits = (Array.isArray(a.meta.edits) ? a.meta.edits : []) as { old: string; new: string; all?: boolean }[];
      body = (
        <div className="p-3 space-y-3">
          {edits.map((e, i) => (
            <div key={i}>
              {edits.length > 1 && <div className="text-meta text-zinc-500 mb-1">edit {i + 1}{e.all ? " · replace all" : ""}</div>}
              <DiffBlock oldText={e.old} newText={e.new} />
            </div>
          ))}
        </div>
      );
      break;
    }
    case "image":
      body = <div className="p-3 flex justify-center bg-[url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2216%22><rect width=%228%22 height=%228%22 fill=%22%23131a22%22/><rect x=%228%22 y=%228%22 width=%228%22 height=%228%22 fill=%22%23131a22%22/></svg>')]">{a.content ? <img src={`data:${a.mime ?? "image/png"};base64,${a.content}`} className="max-w-full max-h-[70vh] rounded" alt="" /> : fileUrl ? <img src={fileUrl} className="max-w-full max-h-[70vh] rounded" alt="" /> : <span className="text-zinc-500 text-ui">no image data</span>}</div>;
      break;
    case "svg":
      body = <div className="p-3 flex justify-center">{a.content ? <img src={`data:image/svg+xml;utf8,${encodeURIComponent(a.content)}`} className="max-w-full max-h-[70vh]" alt="" /> : fileUrl ? <img src={fileUrl} className="max-w-full max-h-[70vh]" alt="" /> : null}</div>;
      break;
    case "html":
    case "page":
      // No popups: links inside the page navigate within the frame; nothing leaves the app.
      body = a.content ? <iframe title={a.title ?? "page"} sandbox="allow-scripts" srcDoc={a.content.replace(/<head([^>]*)>/i, '<head$1><base target="_self">')} className="w-full h-[70vh] bg-white rounded" /> : fileUrl ? <iframe title={a.title ?? "page"} sandbox="allow-scripts" src={fileUrl} className="w-full h-[70vh] bg-white rounded" /> : null;
      break;
    case "pdf":
      body = fileUrl ? <iframe title="pdf" src={fileUrl} className="w-full h-[70vh] bg-zinc-200 rounded" /> : null;
      break;
    case "model":
      body = fileUrl ? <ModelViewer url={fileUrl} path={a.path ?? ""} /> : null;
      break;
    default:
      body = <div className="p-3">{prev && showDiff && prev.content != null ? <DiffBlock oldText={prev.content} newText={a.content ?? ""} /> : <pre className="text-ui leading-5 whitespace-pre-wrap break-words text-zinc-300">{a.content ?? ""}</pre>}</div>;
  }
  return (
    <div className="h-full flex flex-col min-h-0">
      {header}
      <div className="flex-1 overflow-auto scroll-thin">{body}</div>
      {a.meta.truncated ? <div className="px-3 py-1 text-meta text-zinc-500">content truncated in the index</div> : null}
    </div>
  );
}

/**
 * A file by path (not an extracted artifact): fetched from the machine through
 * the session's file endpoint and shown by its extension.
 */
export function PathView({ path, sessionId, machine }: { path: string; sessionId: string; machine: string | null }) {
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const url = api.fileUrl(sessionId, path, machine ?? undefined);
  const e = (path.match(/\.([A-Za-z0-9]+)$/)?.[1] ?? "").toLowerCase();
  const kind = ["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(e) ? "image" : e === "svg" ? "svg" : e === "pdf" ? "pdf" : ["html", "htm"].includes(e) ? "html" : ["glb", "gltf", "stl", "obj"].includes(e) ? "model" : ["md", "markdown"].includes(e) ? "markdown" : "text";

  useEffect(() => {
    setText(null);
    setErr("");
    if (kind !== "text" && kind !== "markdown") return;
    fetch(url, { credentials: "same-origin" })
      .then(async (r) => {
        if (!r.ok) throw new Error(await r.text());
        return r.text();
      })
      .then((t) => setText(t.length > 1_000_000 ? t.slice(0, 1_000_000) + "\n… truncated" : t))
      .catch((er) => setErr(er.message));
  }, [url, kind]);

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="px-3 py-1.5 border-b border-zinc-800/60 text-small text-zinc-500 flex items-center gap-2">
        <span className="font-mono text-zinc-300 truncate" title={path}>
          {home(path)}
        </span>
        <span className="text-zinc-600">{machine ? `from ${machine}` : ""}</span>
        <a className="hover:text-zinc-200 ml-auto" href={url} target="_blank" rel="noreferrer" title="open the raw file in a new tab">
          raw ↗
        </a>
      </div>
      <div className="flex-1 overflow-auto scroll-thin">
        {err && <div className="p-3 text-ui text-red-300">{err}</div>}
        {kind === "image" && <div className="p-3 flex justify-center"><img src={url} className="max-w-full max-h-[70vh] rounded" alt="" /></div>}
        {kind === "svg" && <div className="p-3 flex justify-center"><img src={url} className="max-w-full max-h-[70vh]" alt="" /></div>}
        {kind === "pdf" && <iframe title="pdf" src={url} className="w-full h-[70vh] bg-zinc-200 rounded" />}
        {kind === "html" && <iframe title="page" sandbox="allow-scripts" src={url} className="w-full h-[70vh] bg-white rounded" />}
        {kind === "model" && <ModelViewer url={url} path={path} />}
        {kind === "markdown" && text != null && <div className="p-3"><Markdown text={text} /></div>}
        {kind === "text" && text != null && <pre className="p-3 text-ui leading-5 whitespace-pre-wrap break-words text-zinc-300">{text}</pre>}
        {(kind === "text" || kind === "markdown") && text == null && !err && <div className="p-3 text-ui text-zinc-500">Loading from the machine…</div>}
      </div>
    </div>
  );
}

export function DiffBlock({ oldText, newText }: { oldText: string; newText: string }) {
  const parts = useMemo(() => diffLines(oldText, newText), [oldText, newText]);
  const [ctx, setCtx] = useState(true);
  return (
    <div className="text-ui leading-5 font-mono rounded-md border border-zinc-800 overflow-hidden">
      <div className="px-2 py-0.5 text-meta text-zinc-500 border-b border-zinc-800 flex gap-3">
        <span className="text-emerald-400">+{parts.filter((p) => p.added).reduce((n, p) => n + (p.count ?? 0), 0)}</span>
        <span className="text-red-400">−{parts.filter((p) => p.removed).reduce((n, p) => n + (p.count ?? 0), 0)}</span>
        <button type="button" className="ml-auto hover:text-zinc-300" onClick={() => setCtx((v) => !v)}>
          {ctx ? "hide unchanged" : "show unchanged"}
        </button>
      </div>
      {parts.map((p, i) => {
        if (!p.added && !p.removed && !ctx) {
          const n = p.count ?? 0;
          return (
            <div key={i} className="px-2 text-zinc-600 bg-zinc-900/40">
              … {n} unchanged line{n === 1 ? "" : "s"}
            </div>
          );
        }
        const cls = p.added ? "bg-emerald-950/40 text-emerald-200" : p.removed ? "bg-red-950/40 text-red-200" : "text-zinc-400";
        const sign = p.added ? "+" : p.removed ? "−" : " ";
        return (
          <pre key={i} className={`px-2 whitespace-pre-wrap break-words ${cls}`}>
            {p.value.replace(/\n$/, "").split("\n").map((l, j) => `${sign} ${l}`).join("\n")}
          </pre>
        );
      })}
    </div>
  );
}

/** three.js orbit viewer for glb/gltf/stl/obj, loaded lazily. */
function ModelViewer({ url, path }: { url: string; path: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("loading…");
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let dead = false;
    let dispose = () => {};
    (async () => {
      const THREE = await import("three");
      const { OrbitControls } = await import("three/examples/jsm/controls/OrbitControls.js");
      const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(color.surface);
      const camera = new THREE.PerspectiveCamera(45, el.clientWidth / Math.max(el.clientHeight, 1), 0.01, 1e5);
      const renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
      renderer.setSize(el.clientWidth, el.clientHeight);
      el.appendChild(renderer.domElement);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.2));
      const dir = new THREE.DirectionalLight(0xffffff, 1.5);
      dir.position.set(3, 5, 4);
      scene.add(dir);
      const controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      let obj: import("three").Object3D | null = null;
      try {
        if (ext === "glb" || ext === "gltf") {
          const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
          const g = await new GLTFLoader().loadAsync(url);
          obj = g.scene;
        } else if (ext === "stl") {
          const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
          const geo = await new STLLoader().loadAsync(url);
          obj = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xb0b7c3, metalness: 0.1, roughness: 0.6 }));
        } else if (ext === "obj") {
          const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
          obj = await new OBJLoader().loadAsync(url);
        } else throw new Error(`no viewer for .${ext}`);
      } catch (e) {
        if (!dead) setStatus(`could not load: ${(e as Error).message}`);
        return;
      }
      if (dead || !obj) return;
      scene.add(obj);
      const bb = new THREE.Box3().setFromObject(obj);
      const size = bb.getSize(new THREE.Vector3()).length() || 1;
      const center = bb.getCenter(new THREE.Vector3());
      controls.target.copy(center);
      camera.position.copy(center).add(new THREE.Vector3(size * 0.6, size * 0.45, size * 0.9));
      camera.near = size / 1000;
      camera.far = size * 100;
      camera.updateProjectionMatrix();
      scene.add(new THREE.GridHelper(size * 2, 20, 0x334155, 0x1f2937));
      setStatus("");
      let raf = 0;
      const loop = () => {
        controls.update();
        renderer.render(scene, camera);
        raf = requestAnimationFrame(loop);
      };
      loop();
      const ro = new ResizeObserver(() => {
        renderer.setSize(el.clientWidth, el.clientHeight);
        camera.aspect = el.clientWidth / Math.max(el.clientHeight, 1);
        camera.updateProjectionMatrix();
      });
      ro.observe(el);
      dispose = () => {
        cancelAnimationFrame(raf);
        ro.disconnect();
        controls.dispose();
        renderer.dispose();
        el.innerHTML = "";
      };
    })();
    return () => {
      dead = true;
      dispose();
    };
  }, [url, path]);
  return (
    <div className="relative h-[60vh]">
      <div ref={box} className="absolute inset-0" />
      {status && <div className="absolute inset-0 flex items-center justify-center text-ui text-zinc-400 pointer-events-none">{status}</div>}
    </div>
  );
}
