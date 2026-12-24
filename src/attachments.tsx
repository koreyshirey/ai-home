import { useRef, useState } from "react";

/** Images and files picked, pasted, dropped or shot with the camera; shared by the Composer and New session. */
export interface Attachment {
  name: string;
  mime: string;
  data: string; // base64, no prefix
  size: number;
  preview?: string; // data URL for images
}

export const MAX_TOTAL = 20 * 1024 * 1024;

// The model takes images up to 5 MB and sees nothing past ~1568 px on the long
// edge, so a 12 MP phone photo is shrunk here before it is sent: smaller
// upload over WireGuard, and no "image exceeds 5 MB" turn failure.
const MAX_EDGE = 2048;
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;
const SHRINKABLE = /^image\/(jpeg|png|webp|heic|heif)$/;

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error("could not read file"));
    r.onload = () => resolve(String(r.result));
    r.readAsDataURL(blob);
  });
}

async function shrink(f: File): Promise<{ blob: Blob; name: string } | null> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(f);
  } catch {
    return null; // this browser cannot decode it (e.g. HEIC off Safari): send as is
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  if (scale === 1 && f.size <= MAX_IMAGE_BYTES && f.type !== "image/heic" && f.type !== "image/heif") {
    bmp.close();
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext("2d")?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const toBlob = (type: string, q?: number) => new Promise<Blob | null>((res) => canvas.toBlob(res, type, q));
  // PNG keeps screenshots crisp; it falls back to JPEG only if still too big.
  let blob = f.type === "image/png" ? await toBlob("image/png") : null;
  if (!blob || blob.size > MAX_IMAGE_BYTES) blob = await toBlob("image/jpeg", 0.85);
  if (!blob) return null;
  const ext = blob.type === "image/png" ? "png" : "jpg";
  const base = (f.name || "photo").replace(/\.[^.]+$/, "");
  return { blob, name: `${base}.${ext}` };
}

export async function readFile(f: File): Promise<Attachment> {
  const small = SHRINKABLE.test(f.type) ? await shrink(f) : null;
  const blob: Blob = small?.blob ?? f;
  const url = await dataUrl(blob).catch(() => {
    throw new Error(`could not read ${f.name}`);
  });
  const mime = blob.type || "application/octet-stream";
  const name = small?.name || f.name || (mime.startsWith("image/") ? `pasted.${mime.split("/")[1]}` : "file");
  return { name, mime, data: url.slice(url.indexOf(",") + 1), size: blob.size, preview: mime.startsWith("image/") ? url : undefined };
}

export function useAttachments() {
  const [files, setFiles] = useState<Attachment[]>([]);
  const [err, setErr] = useState("");
  async function add(list: FileList | File[] | null) {
    if (!list?.length) return;
    setErr("");
    const added: Attachment[] = [];
    for (const f of Array.from(list)) {
      try {
        added.push(await readFile(f));
      } catch (e) {
        setErr((e as Error).message);
      }
    }
    setFiles((prev) => {
      const next = [...prev, ...added];
      if (next.reduce((n, a) => n + a.size, 0) > MAX_TOTAL) {
        setErr("attachments exceed 20 MB");
        return prev;
      }
      return next;
    });
  }
  return { files, setFiles, add, err, setErr, remove: (i: number) => setFiles((p) => p.filter((_, j) => j !== i)), clear: () => setFiles([]) };
}

export function AttachmentChips({ files, onRemove }: { files: Attachment[]; onRemove: (i: number) => void }) {
  if (!files.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5 mb-1.5">
      {files.map((f, i) => (
        <span key={i} className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 pl-1 pr-1.5 py-0.5 text-small text-zinc-300 max-w-[14rem]">
          {f.preview ? <img src={f.preview} alt="" className="w-6 h-6 rounded object-cover" /> : <span className="w-6 h-6 rounded bg-zinc-800 text-center leading-6">📎</span>}
          <span className="truncate">{f.name}</span>
          <span className="text-zinc-600">{f.size < 1024 * 1024 ? `${Math.max(1, Math.round(f.size / 1024))} KB` : `${(f.size / 1048576).toFixed(1)} MB`}</span>
          <button type="button" className="tap -my-2 text-zinc-500 hover:text-red-300" title="remove" aria-label={`remove ${f.name}`} onClick={() => onRemove(i)}>
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

// Only phones and tablets get a separate camera button: on a desktop
// `capture` is ignored and it would just be a second file picker.
const touch = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;

/** "+" (photos and files) and, on touch devices, a camera button that opens the rear camera directly. */
export function AttachButtons({ onFiles, disabled }: { onFiles: (list: FileList | null) => Promise<void>; disabled?: boolean }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const camInput = useRef<HTMLInputElement>(null);
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const el = e.target;
    void onFiles(el.files).then(() => (el.value = ""));
  };
  return (
    <>
      <input ref={fileInput} type="file" multiple className="hidden" onChange={pick} />
      <button type="button" onClick={() => fileInput.current?.click()} disabled={disabled} className="btn !px-2.5 !py-2 shrink-0 text-zinc-300" title="Attach photos or files (or paste / drop them)" aria-label="Attach files">
        +
      </button>
      {touch && (
        <>
          <input ref={camInput} type="file" accept="image/*" capture="environment" className="hidden" onChange={pick} />
          <button type="button" onClick={() => camInput.current?.click()} disabled={disabled} className="btn !px-2.5 !py-2 shrink-0 text-zinc-300" title="Take a photo" aria-label="Take a photo">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 8h3l2-3h6l2 3h3v11H4z" />
              <circle cx="12" cy="13" r="3.5" />
            </svg>
          </button>
        </>
      )}
    </>
  );
}
