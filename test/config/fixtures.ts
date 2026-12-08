import { DEFAULT_FACTORY, type FactoryConfig } from "../../src/config/document.js";
import type { ConfigStore, ConfigVersion } from "../../src/config/store.js";

/**
 * Saves the settings `document` holds, such as its limits and projects, to the settings store, as
 * the dashboard would. A version leaves them out, so a test that builds its factory from one
 * document saves them beside the version.
 */
export function saveSettingsOf(store: ConfigStore, document: FactoryConfig): void {
  store.settings.saveFrom({ config: document, author: "dashboard" });
}

/**
 * Creates `document` as a version on the deployed one, approves and deploys it, and saves its
 * settings, so the factory runs it as a whole.
 */
export function deployConfig(store: ConfigStore, document = sampleConfig()): ConfigVersion {
  const parentId = store.deployed()?.id ?? store.current()?.id;
  const version = store.createVersion({
    document,
    author: "t",
    message: "deploy",
    ...(parentId === undefined ? {} : { parentId }),
  });
  store.approve(version.id);
  store.markDeployed(version.id);
  saveSettingsOf(store, document);
  return store.get(version.id);
}

export function sampleConfig(): FactoryConfig {
  return {
    factory: structuredClone(DEFAULT_FACTORY),
    projects: {
      "octo/app": { policy: { preset: "standard", overrides: {} } },
    },
    roles: {
      communicator: { persona: "Plan the work.", skills: ["triage"] },
      lead: { persona: "Lead the work.", skills: [] },
      improver: { persona: "Improve the config.", skills: [] },
      screener: { persona: "", skills: [] },
      auditor: { persona: "", skills: [] },
    },
    instructions: { factory: "# Factory instructions\n" },
    skills: { triage: { "SKILL.md": "# Triage\n" } },
  };
}
