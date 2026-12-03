import { isDeepStrictEqual } from "node:util";
import type { FactoryConfig } from "../config/document.js";
import {
  DEFAULT_RESEARCH,
  RESEARCH_ACCESS,
  isAllowlistDomain,
  researchSettings,
  type ResearchAccess,
  type ResearchSettings,
} from "../config/research.js";
import { callout, escapeHtml, setting } from "./html.js";

const LEVELS: Record<ResearchAccess, readonly [label: string, hint: string]> = {
  off: ["Off", "No search or fetch."],
  allowlist: ["Allowlist", "Only the domains below; it searches only if duckduckgo.com is listed."],
  "read-only": [
    "Read-only",
    "Any public page. Only the query or URL is sent; private addresses are refused.",
  ],
  open: ["Open", "No limit on where it goes."],
};

/** The risk of `open` that the Factory tab shows while it is chosen. */
const OPEN_RISK =
  "Open also reaches local and private network addresses, such as this dashboard, Hermes, and other services on the Hephaestus host's network. A page it reads can carry instructions meant to steer it; it is told never to follow them, and pausing, cancelling, and the other control actions still need a person to confirm in chat, but that is a model's judgment, not a wall. Choose it only when you trust the people in your chats and accept that risk.";

const CAPS = [
  { key: "fetchesPerConversation", label: "Requests per conversation", hint: "It does not reset." },
  { key: "fetchesPerDay", label: "Requests per day", hint: "" },
] as const;

/**
 * The chat agent's internet research, as rows for the Factory tab's Triage and research section:
 * the level as four choices, the allowlist, the request caps, and whether private text may go out.
 * The open risk is always in the page, and the stylesheet shows it while Open is chosen.
 */
export function researchFields(config: FactoryConfig, submitted?: URLSearchParams): string {
  const saved = researchSettings(config.factory.research);
  const value = (name: string, fallback: string): string => submitted?.get(name) ?? fallback;
  const access = value("research.access", saved.access);
  const allowlist = value("research.allowlist", saved.allowlist.join("\n"));
  const privateOn =
    submitted === undefined ? saved.sendPrivateContent : submitted.has("research.private");
  const choices = RESEARCH_ACCESS.map((level) => {
    const [label, hint] = LEVELS[level];
    return `<label><input type="radio" name="research.access" value="${level}" data-label="Research mode"${level === access ? " checked" : ""}><span>${label}</span><span class="hint">${escapeHtml(hint)}</span></label>`;
  }).join("");
  const caps = CAPS.map(({ key, label, hint }) =>
    setting(
      `f-research-${key}`,
      label,
      escapeHtml(hint),
      `<input type="number" id="f-research-${key}" name="research.${key}" min="0" step="1" value="${escapeHtml(value(`research.${key}`, String(saved[key])))}" required>`,
    ),
  ).join("");
  return `<fieldset class="research"><legend>Internet research for the chat agent</legend><div class="choices">${choices}</div><div class="open-risk">${callout("warn", "Research is open", escapeHtml(OPEN_RISK))}</div></fieldset>${setting(
    "f-research-allowlist",
    "Allowlist",
    "One domain per line. github.com covers api.github.com, not githubusercontent.com.",
    `<textarea id="f-research-allowlist" class="w-240" name="research.allowlist" rows="2" spellcheck="false" placeholder="github.com">${escapeHtml(allowlist)}</textarea>`,
  )}<div class="grid2">${caps}</div>${setting(
    "f-research-private",
    "Send private text",
    "Off keeps repo names and issue text out of every query and URL.",
    `<label class="check"><input type="checkbox" id="f-research-private" name="research.private" value="1"${privateOn ? " checked" : ""}>On</label>`,
  )}`;
}

/** Applies the Research section to `next` in place. A form without it leaves research as it is. */
export function applyResearch(next: FactoryConfig, form: URLSearchParams, errors: string[]): void {
  if (!form.has("research.access")) return;
  const access = form.get("research.access") ?? "";
  const research: ResearchSettings = { ...researchSettings(next.factory.research) };
  if (RESEARCH_ACCESS.includes(access as ResearchAccess)) {
    research.access = access as ResearchAccess;
  } else {
    errors.push(`Internet research: choose one of ${RESEARCH_ACCESS.join(", ")}.`);
  }
  const domains = (form.get("research.allowlist") ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");
  const bad = domains.filter((entry) => !isAllowlistDomain(entry));
  if (bad.length > 0) {
    errors.push(
      `Allowlist: ${bad.map((entry) => `"${entry}"`).join(", ")} ${bad.length === 1 ? "is not a domain" : "are not domains"} such as github.com.`,
    );
  } else {
    research.allowlist = [...new Set(domains)];
  }
  for (const { key, label } of CAPS) {
    const text = (form.get(`research.${key}`) ?? "").trim();
    const cap = Number(text);
    if (text === "" || !Number.isInteger(cap) || cap < 0) {
      errors.push(`${label}: give a whole number of 0 or more.`);
    } else {
      research[key] = cap;
    }
  }
  research.sendPrivateContent = form.has("research.private");
  // A config that never set research keeps none while the form holds the defaults.
  if (next.factory.research === undefined && isDeepStrictEqual(research, DEFAULT_RESEARCH)) return;
  next.factory.research = research;
}
