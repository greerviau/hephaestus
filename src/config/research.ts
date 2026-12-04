/** How much of the internet the chat agent's research tools may reach, strictest first. */
export const RESEARCH_ACCESS = ["off", "allowlist", "read-only", "open"] as const;
export type ResearchAccess = (typeof RESEARCH_ACCESS)[number];

/**
 * The chat agent's internet research, as `factory.research` holds it. Every field may be left
 * out; `researchSettings` fills in `DEFAULT_RESEARCH`, so a config without it has research off.
 */
export interface ResearchConfig {
  access?: ResearchAccess;
  /** Domains `allowlist` access may reach. An entry covers the domain and every subdomain of it. */
  allowlist?: string[];
  /** Searches and fetches one conversation may make in all; it does not reset. */
  fetchesPerConversation?: number;
  /** Searches and fetches all conversations together may make in a UTC day. */
  fetchesPerDay?: number;
  /** True lets a query or URL name a factory project or carry an issue's text. */
  sendPrivateContent?: boolean;
}

export type ResearchSettings = Required<ResearchConfig>;

export const DEFAULT_RESEARCH: ResearchSettings = {
  access: "off",
  allowlist: [],
  fetchesPerConversation: 20,
  fetchesPerDay: 100,
  sendPrivateContent: false,
};

/** The config path each research setting has, as refusals and the Settings page name it. */
export const RESEARCH_PATHS = {
  access: "factory.research.access",
  allowlist: "factory.research.allowlist",
  fetchesPerConversation: "factory.research.fetchesPerConversation",
  fetchesPerDay: "factory.research.fetchesPerDay",
  sendPrivateContent: "factory.research.sendPrivateContent",
} as const satisfies Record<keyof ResearchSettings, string>;

/** A research config with its defaults filled in. */
export function researchSettings(research: ResearchConfig | undefined): ResearchSettings {
  return { ...DEFAULT_RESEARCH, ...research };
}

const LABEL = "(?!-)[a-z0-9-]{1,63}(?<!-)";
const DOMAIN = new RegExp(`^(?=.{1,253}$)${LABEL}(\\.${LABEL})+$`);

/** Whether `text` is an allowlist entry: a lower-case domain name with at least one dot, such as github.com. */
export function isAllowlistDomain(text: string): boolean {
  return DOMAIN.test(text);
}

/**
 * The allowlist entry that covers `host`, or undefined. An entry covers the host it names and
 * every subdomain of it, so github.com covers api.github.com but not githubusercontent.com.
 */
export function allowlistEntryFor(host: string, allowlist: readonly string[]): string | undefined {
  const name = host.toLowerCase().replace(/\.$/, "");
  return allowlist.find((entry) => name === entry || name.endsWith(`.${entry}`));
}

/** What is wrong with `value` as `factory.research`; empty when nothing is. */
export function researchProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["factory.research must be an object"];
  }
  const research = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(research)) {
    if (!Object.hasOwn(RESEARCH_PATHS, key)) {
      problems.push(`factory.research.${key} is not a research setting`);
    }
  }
  if (
    research.access !== undefined &&
    !RESEARCH_ACCESS.includes(research.access as ResearchAccess)
  ) {
    problems.push(`${RESEARCH_PATHS.access} must be one of ${RESEARCH_ACCESS.join(", ")}`);
  }
  if (research.allowlist !== undefined) {
    if (!Array.isArray(research.allowlist)) {
      problems.push(`${RESEARCH_PATHS.allowlist} must be a list of domains`);
    } else {
      for (const entry of research.allowlist as unknown[]) {
        if (typeof entry !== "string" || !isAllowlistDomain(entry)) {
          problems.push(
            `${RESEARCH_PATHS.allowlist} holds ${JSON.stringify(entry)}, which is not a lower-case domain such as github.com`,
          );
        }
      }
    }
  }
  for (const key of ["fetchesPerConversation", "fetchesPerDay"] as const) {
    const cap = research[key];
    if (cap !== undefined && (!Number.isInteger(cap) || (cap as number) < 0)) {
      problems.push(`${RESEARCH_PATHS[key]} must be a whole number of 0 or more`);
    }
  }
  if (
    research.sendPrivateContent !== undefined &&
    typeof research.sendPrivateContent !== "boolean"
  ) {
    problems.push(`${RESEARCH_PATHS.sendPrivateContent} must be true or false`);
  }
  return problems;
}
