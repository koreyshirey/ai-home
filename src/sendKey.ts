import type React from "react";

// Touch-only device: a phone or tablet with no hardware keyboard or mouse.
function touchOnly(): boolean {
  return typeof matchMedia === "function" && matchMedia("(hover: none) and (pointer: coarse)").matches;
}

/**
 * True when a key press in a multi-line box should send/submit instead of adding a newline.
 * Cmd/Ctrl+Return sends everywhere. Shift+Return sends only with a real keyboard: a phone's
 * soft keyboard reports shiftKey on Return whenever auto-capitalise is lit (empty box, after a
 * period), so on touch-only devices Return is always a newline and the Send button sends.
 */
export function isSendKey(e: React.KeyboardEvent): boolean {
  if (e.key !== "Enter" || e.nativeEvent.isComposing) return false;
  if (e.metaKey || e.ctrlKey) return true;
  return e.shiftKey && !touchOnly();
}
