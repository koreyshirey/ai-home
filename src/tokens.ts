/**
 * The app's colours and type scale, in one place. Dark only, by decision
 * (the design notes: the light theme was declined). tailwind.config.ts turns
 * these into classes (bg-surface, text-ui, …); code that paints outside CSS
 * (xterm, SVG charts) imports them directly.
 */
export const color = {
  /** The page: chat, composer, terminal. */
  surface: "#0b0f14",
  /** Side panels, sheets and popovers that sit on the surface. */
  panel: "#0e131a",
  /** Floating notes (toasts) one step above a panel. */
  raised: "#121821",
  /** Washes behind a status note: amber for "needs you", red for an error. */
  "need-wash": "#1c1608",
  "bad-wash": "#1a0f12",
} as const;

/**
 * One status language (ui.tsx Dot): amber = Claude asking you, rippling sky =
 * Claude working, solid emerald = live and idle (your turn), zinc = off.
 * Working and idle differ in colour AND motion so they read apart at dot size.
 * Aliases of Tailwind's palettes, so need-400 is amber-400.
 */
export const status = { need: "amber", run: "sky", work: "emerald", off: "zinc" } as const;

/**
 * Five steps for the interface: meta (badges, eyebrows), small (chips, detail
 * rows), ui (controls, rows, code), body (prose, list titles), title
 * (headings). display is for big numbers only (usage tiles).
 */
export const fontSize = {
  meta: "10px",
  small: "11px",
  ui: "12px",
  body: ["13.5px", "1.25rem"],
  title: ["16px", "1.5rem"],
  display: ["20px", "1.75rem"],
} as const;

/**
 * Chart colours per machine, fixed by id (a hash) so a machine keeps its
 * colour whatever its rank, and matching its badge (machineSlot).
 * Validated with the dataviz palette checker against the dark surface
 * (CVD ΔE ≥ 8.4 between neighbours).
 */
export const machinePalette = ["#109fd9", "#d95926", "#199e70", "#c98500"];
/** A machine's slot in machinePalette: the configured default machine is always 0 (sky). */
export function machineSlot(id: string, defaultMachine = ""): number {
  if (defaultMachine && id === defaultMachine) return 0;
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return defaultMachine ? 1 + (h % (machinePalette.length - 1)) : h % machinePalette.length;
}
export const machineColor = (id: string, defaultMachine = "") => machinePalette[machineSlot(id, defaultMachine)];
