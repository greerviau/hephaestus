import type { IncomingMessage } from "node:http";
import { cookie } from "./http.js";

/** The dashboard's themes. System follows the browser's light or dark setting. */
export const THEMES = ["system", "light", "dark"] as const;

export type Theme = (typeof THEMES)[number];

export const THEME_COOKIE = "hephaestus_theme";

/** Where the sidebar's theme picker posts; `shell.ts` holds the route. */
export const THEME_PATH = "/theme";

/** The theme a picker value or cookie names. Anything else, including nothing, is System. */
export function parseTheme(raw: string | null | undefined): Theme {
  return raw === "light" || raw === "dark" ? raw : "system";
}

/** The theme the request's cookie chose. */
export function themeOf(request: Pick<IncomingMessage, "headers">): Theme {
  return parseTheme(cookie(request, THEME_COOKIE));
}
