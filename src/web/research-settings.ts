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
import { callout, checkbox, escapeHtml, selectControl, setting } from "./html.js";

const LEVELS: Record<ResearchAccess, string> = {
  off: "Off",
  allowlist: "Allowlist only",
  "read-only": "Read-only",
  open: "Open",
};

/** What each level reaches, as the Config page states it. */
export const LEVEL_HINTS: Record<ResearchAccess, string> = {
  off: "Off: the chat agent cannot search or fetch anything.",
  allowlist:
    "Allowlist only: it fetches only the domains below, and searches only when duckduckgo.com is listed.",
  "read-only":
    "Read-only: it searches and fetches any public page. Only the query or the URL is sent, and local and private network addresses are refused.",
  open: "Open: no limit on where it goes.",
};

/** The risk of `open` that the Config page states next to the choice. */
export const OPEN_RISK =
  "Open also reaches local and private network addresses, such as this dashboard, Hermes, and other services on the Hermes host's network. A page it reads can carry instructions meant to steer it; it is told never to follow them, and pausing, cancelling, and the other control actions still need a person to confirm in chat, but that is a model's judgment, not a wall. Choose it only when you trust the people in your chats and accept that risk.";

const CAPS = [
  {
    key: "fetchesPerConversation",
    label: "Requests per conversation",
    hint: "Searches and fetches one conversation may make in all. It does not reset.",
  },
  {
    key: "fetchesPerDay",
    label: "Requests per day",
    hint: "Searches and fetches across all conversations in a UTC day.",
  },
] as const;

/** The Research section of the Factory tab: the access level, the allowlist, the caps, and the private-text choice. */
export function researchFields(config: FactoryConfig, submitted?: URLSearchParams): string {
  const saved = researchSettings(config.factory.research);
  const value = (name: string, fallback: string): string => submitted?.get(name) ?? fallback;
  const access = value("research.access", saved.access);
  const allowlist = value("research.allowlist", saved.allowlist.join("\n"));
  const privateOn =
    submitted === undefined ? saved.sendPrivateContent : submitted.has("research.private");
  const hints = RESEARCH_ACCESS.map((level) => escapeHtml(LEVEL_HINTS[level])).join("<br>");
  const rows = [
    setting(
      "f-research-access",
      "Internet research",
      `Lets the chat agent search the web and read pages, such as another tool's docs or source.<br>${hints}<br><strong>Risk of open:</strong> ${escapeHtml(OPEN_RISK)}`,
      selectControl(
        "research.access",
        RESEARCH_ACCESS.map((level) => [level, LEVELS[level]] as const),
        access,
        { id: "f-research-access" },
      ),
    ),
    access === "open" ? callout("warn", "Research is open", escapeHtml(OPEN_RISK)) : "",
    setting(
      "f-research-allowlist",
      "Allowlist",
      "One domain per line, such as github.com. A domain also covers its subdomains: github.com covers api.github.com, but not githubusercontent.com. Used only at Allowlist only.",
      `<textarea id="f-research-allowlist" class="w-220" name="research.allowlist" rows="4" spellcheck="false" placeholder="github.com">${escapeHtml(allowlist)}</textarea>`,
    ),
    ...CAPS.map(({ key, label, hint }) =>
      setting(
        `f-research-${key}`,
        label,
        escapeHtml(hint),
        `<input type="number" id="f-research-${key}" name="research.${key}" min="0" step="1" value="${escapeHtml(value(`research.${key}`, String(saved[key])))}" required>`,
      ),
    ),
    setting(
      "f-research-private",
      "Send private text",
      "Off keeps factory repo names and issue text out of every query and URL. Chat text is kept out by the agent's instructions.",
      `<span id="f-research-private">${checkbox("research.private", "Allow", { checked: privateOn })}</span>`,
    ),
  ];
  return `<fieldset class="sec"><legend>Research</legend>${rows.join("")}</fieldset>`;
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
