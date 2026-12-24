import type { Config } from "tailwindcss";
import colors from "tailwindcss/colors";
import { color, fontSize, status } from "./src/tokens";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: "media",
  theme: {
    extend: {
      colors: {
        ...color,
        need: colors[status.need],
        run: colors[status.run],
        work: colors[status.work],
        off: colors[status.off],
      },
      fontSize: fontSize as unknown as Record<string, string | [string, string]>,
      fontFamily: {
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
    },
  },
  plugins: [],
} satisfies Config;
