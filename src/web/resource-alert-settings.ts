import { isDeepStrictEqual } from "node:util";
import type { FactoryConfig } from "../config/document.js";
import {
  DEFAULT_RESOURCE_ALERTS,
  RESOURCE_MACHINES,
  RESOURCE_MAX,
  RESOURCE_METRICS,
  resourceAlertSettings,
  type ResourceMachine,
  type ResourceMetric,
} from "../config/resource-alerts.js";
import { escapeHtml, setting } from "./html.js";

const MACHINE_LABELS: Record<ResourceMachine, string> = { host: "Host", workers: "Worker" };

const METRIC_LABELS: Record<ResourceMetric, string> = {
  diskPercent: "disk used (%)",
  memoryPercent: "memory used (%)",
  cpuPercent: "CPU load (%)",
};

const METRIC_HINTS: Record<ResourceMetric, string> = {
  diskPercent: "Of the disk that holds the home folder.",
  memoryPercent: "",
  cpuPercent: "The 5-minute load average per core: 100 is one waiting task per core.",
};

const label = (machine: ResourceMachine, metric: ResourceMetric): string =>
  `${MACHINE_LABELS[machine]} ${METRIC_LABELS[metric]}`;

const fieldName = (machine: ResourceMachine, metric: ResourceMetric): string =>
  `resourceAlerts.${machine}.${metric}`;

export function resourceAlertFields(config: FactoryConfig, submitted?: URLSearchParams): string {
  const saved = resourceAlertSettings(config.factory.resourceAlerts);
  const rows = RESOURCE_MACHINES.flatMap((machine) =>
    RESOURCE_METRICS.map((metric) => {
      const name = fieldName(machine, metric);
      const id = `f-alert-${machine}-${metric}`;
      const value = submitted?.get(name) ?? String(saved[machine][metric]);
      return setting(
        id,
        label(machine, metric),
        escapeHtml(`${METRIC_HINTS[metric]} 0 turns it off.`.trim()),
        `<input type="number" id="${id}" name="${name}" min="0" max="${String(RESOURCE_MAX[metric])}" step="1" value="${escapeHtml(value)}" required>`,
      );
    }),
  );
  return `<fieldset class="sec"><legend>Resource alerts</legend>${rows.join("")}</fieldset>`;
}

/** Applies the Resource alerts section to `next` in place. A form without it leaves them as they are. */
export function applyResourceAlerts(
  next: FactoryConfig,
  form: URLSearchParams,
  errors: string[],
): void {
  if (!form.has(fieldName("host", "diskPercent"))) return;
  const settings = resourceAlertSettings(next.factory.resourceAlerts);
  for (const machine of RESOURCE_MACHINES) {
    for (const metric of RESOURCE_METRICS) {
      const text = (form.get(fieldName(machine, metric)) ?? "").trim();
      const threshold = Number(text);
      const max = RESOURCE_MAX[metric];
      if (text === "" || !Number.isInteger(threshold) || threshold < 0 || threshold > max) {
        errors.push(`${label(machine, metric)}: give a whole number from 0 to ${String(max)}.`);
      } else {
        settings[machine][metric] = threshold;
      }
    }
  }
  // A config that never set thresholds keeps none while the form holds the defaults.
  if (
    next.factory.resourceAlerts === undefined &&
    isDeepStrictEqual(settings, DEFAULT_RESOURCE_ALERTS)
  ) {
    return;
  }
  next.factory.resourceAlerts = settings;
}
