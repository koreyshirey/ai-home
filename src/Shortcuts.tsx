import { Sheet } from "./ui";

const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const mod = mac ? "⌘" : "Ctrl";
const alt = mac ? "⌥" : "Alt";

/** Every desktop shortcut, in the order the sheet lists them. App.tsx implements them. */
export const SHORTCUTS: { keys: string[]; what: string }[] = [
  { keys: [mod, "K"], what: "Search every session" },
  { keys: [alt, "↑"], what: "Previous session in the list" },
  { keys: [alt, "↓"], what: "Next session in the list" },
  { keys: [alt, "N"], what: "Next session to review (asking you or an unread reply)" },
  { keys: ["/"], what: "Type a message (focus the composer)" },
  { keys: ["T"], what: "Tasks" },
  { keys: ["D"], what: "Deploys" },
  { keys: [","], what: "Settings" },
  { keys: [alt, "H"], what: "Fold or unfold the session details" },
  { keys: [alt, "I"], what: "Open or close the right pane" },
  { keys: ["Esc"], what: "Close the drawer, then the right pane; leave the composer" },
  { keys: ["?"], what: "This list" },
];

export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Keyboard shortcuts" onClose={onClose}>
      <table className="w-full text-ui">
        <tbody>
          {SHORTCUTS.map((s) => (
            <tr key={s.what} className="border-t border-zinc-800/60 first:border-t-0">
              <td className="py-1.5 pr-3 whitespace-nowrap">
                {s.keys.map((k) => (
                  <kbd key={k} className="inline-block min-w-[1.6rem] text-center rounded border border-zinc-700 bg-zinc-800/80 px-1.5 py-px mr-1 font-sans text-small text-zinc-200">
                    {k}
                  </kbd>
                ))}
              </td>
              <td className="py-1.5 text-zinc-300">{s.what}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-small text-zinc-500">Single keys (/, T and ?) work when you are not typing in a field.</div>
    </Sheet>
  );
}
