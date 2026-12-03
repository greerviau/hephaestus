import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** `assets/brand/` in the repo; the same relative path works from `src/` and `dist/`. */
const BRAND = fileURLToPath(new URL("../../assets/brand/", import.meta.url));

/** The brand files the dashboard serves, by name, with their content types. */
export const BRAND_FILES: Readonly<Record<string, string>> = {
  "favicon.ico": "image/x-icon",
  "favicon-16.png": "image/png",
  "favicon-32.png": "image/png",
  "apple-touch-icon.png": "image/png",
  "logo-192.png": "image/png",
  "logo-512.png": "image/png",
};

/** The path a brand file is served at. */
export function brandPath(name: string): string {
  return name === "favicon.ico" ? "/favicon.ico" : `/assets/brand/${name}`;
}

/** The brand file's bytes; the caller keeps them, so each file is read once. */
export function readBrandFile(name: string): Buffer {
  return readFileSync(`${BRAND}${name}`);
}

/** The icon links every page's head carries. */
export const ICON_LINKS = `<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" sizes="32x32" href="/assets/brand/favicon-32.png">
<link rel="apple-touch-icon" href="/assets/brand/apple-touch-icon.png">`;

export const LOGO_PATH = "/assets/brand/logo-192.png";
