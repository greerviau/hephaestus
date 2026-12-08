import { isDeepStrictEqual } from "node:util";
import {
  type FactoryConfig,
  type UsageAccount,
  type UsageProvider,
  USAGE_PROVIDERS,
} from "../config/document.js";
import { PROVIDER_LABELS } from "../config/effort.js";
import { checkbox, escapeHtml, section } from "./html.js";

/** The form fields of one account row: a saved account by its place in the list, or the new one. */
const field = (row: string, name: string): string => `sharedAccounts.${row}.${name}`;

const NEW = "new";

function providerSelect(row: string, label: string, chosen: string): string {
  const options = USAGE_PROVIDERS.map(
    (provider) =>
      `<option value="${provider}"${provider === chosen ? " selected" : ""}>${PROVIDER_LABELS[provider]}</option>`,
  ).join("");
  return `<select name="${field(row, "provider")}" aria-label="${escapeHtml(`${label} provider`)}">${options}</select>`;
}

function textInput(row: string, name: string, label: string, value: string, hint = ""): string {
  return `<input type="text" name="${field(row, name)}" value="${escapeHtml(value)}" aria-label="${escapeHtml(label)}"${hint === "" ? "" : ` placeholder="${escapeHtml(hint)}"`}>`;
}

/**
 * The Shared accounts section: each Claude or Codex account the factory shares with the owner, its
 * sign-in folder on the host, and the workers that use it, with a row to add one.
 */
export function accountFields(config: FactoryConfig, submitted?: URLSearchParams): string {
  const value = (name: string, saved: string): string => submitted?.get(name) ?? saved;
  const rows = Object.entries(config.factory.accounts)
    .map(([name, account], index) => {
      const row = String(index);
      const label = `Account ${name}`;
      const removed = submitted?.get(field(row, "remove")) === "1";
      return `<tr><td data-l="Name"><input type="hidden" name="${field(row, "name")}" value="${escapeHtml(name)}"><span class="title">${escapeHtml(name)}</span></td><td data-l="Provider">${providerSelect(row, label, value(field(row, "provider"), account.provider))}</td><td data-l="Home">${textInput(row, "home", `${label} home folder`, value(field(row, "home"), account.home))}</td><td data-l="Workers">${textInput(row, "workers", `${label} workers`, value(field(row, "workers"), account.workers.join(", ")))}</td><td class="r">${checkbox(field(row, "remove"), "Remove", { checked: removed })}</td></tr>`;
    })
    .join("");
  const add = `<tr><td data-l="Name">${textInput(NEW, "name", "New account name", value(field(NEW, "name"), ""), "Add an account")}</td><td data-l="Provider">${providerSelect(NEW, "New account", value(field(NEW, "provider"), "claude"))}</td><td data-l="Home">${textInput(NEW, "home", "New account home folder", value(field(NEW, "home"), ""), "/path/to/sign-in")}</td><td data-l="Workers">${textInput(NEW, "workers", "New account workers", value(field(NEW, "workers"), ""), "worker-1, worker-2")}</td><td></td></tr>`;
  return section({
    title: "Shared accounts",
    right: '<span class="r"><a href="/machines#accounts">Usage now</a></span>',
    id: "shared-accounts",
    body: `<table class="form-t"><colgroup><col><col class="s"><col><col><col class="s"></colgroup><thead><tr><th>Name</th><th>Provider</th><th>Home folder on the host</th><th>Workers</th><th></th></tr></thead><tbody>${rows}${add}</tbody></table><p class="note">An account you sign in to on the host, which factory threads on the listed workers share. Home is its Claude config folder or CODEX_HOME. List workers by label or environment id, separated by commas.</p>`,
  });
}

function workerList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

function provider(
  form: URLSearchParams,
  row: string,
  label: string,
  errors: string[],
): UsageProvider | undefined {
  const posted = form.get(field(row, "provider")) ?? "";
  if (USAGE_PROVIDERS.includes(posted as never)) return posted as UsageProvider;
  errors.push(`${label}: choose Claude or Codex.`);
  return undefined;
}

function home(
  form: URLSearchParams,
  row: string,
  label: string,
  errors: string[],
): string | undefined {
  const posted = (form.get(field(row, "home")) ?? "").trim();
  if (posted.startsWith("/")) return posted;
  errors.push(`${label}: give the home folder as an absolute path on the host.`);
  return undefined;
}

/**
 * Applies the Shared accounts section to a config in place: changes and removals of saved
 * accounts, which keep their reserves, and the new account when the add row is filled in. A form
 * without the section leaves the accounts as they are.
 */
export function applyAccounts(next: FactoryConfig, form: URLSearchParams, errors: string[]): void {
  if (!form.has(field(NEW, "name"))) return;
  const accounts: Record<string, UsageAccount> = {};
  for (const [index, [name, saved]] of Object.entries(next.factory.accounts).entries()) {
    const row = String(index);
    // A form drawn from another list of accounts posts its rows in another order, so each row names its account.
    if (form.get(field(row, "name")) !== name) {
      accounts[name] = saved;
      continue;
    }
    if (form.get(field(row, "remove")) === "1") continue;
    const label = `Account ${name}`;
    const chosen = provider(form, row, label, errors);
    const folder = home(form, row, label, errors);
    accounts[name] = {
      ...saved,
      ...(chosen === undefined ? {} : { provider: chosen }),
      ...(folder === undefined ? {} : { home: folder }),
      workers: workerList(form.get(field(row, "workers")) ?? ""),
    };
  }
  const name = (form.get(field(NEW, "name")) ?? "").trim();
  const filled = ["home", "workers"].some((key) => (form.get(field(NEW, key)) ?? "").trim() !== "");
  if (name !== "" || filled) {
    const label = name === "" ? "New account" : `Account ${name}`;
    const chosen = provider(form, NEW, label, errors);
    const folder = home(form, NEW, label, errors);
    if (name === "" || /\s/.test(name)) {
      errors.push(`${label}: give the account a name with no spaces.`);
    } else if (Object.hasOwn(next.factory.accounts, name)) {
      errors.push(`${label}: an account of that name exists.`);
    } else if (chosen !== undefined && folder !== undefined) {
      accounts[name] = {
        provider: chosen,
        home: folder,
        workers: workerList(form.get(field(NEW, "workers")) ?? ""),
      };
    }
  }
  if (isDeepStrictEqual(accounts, next.factory.accounts)) return;
  next.factory.accounts = accounts;
}
