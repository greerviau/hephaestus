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
import { escapeHtml, section } from "./html.js";

const MACHINE_LABELS: Record<ResourceMachine, string> = { host: "Host", workers: "Workers" };

const METRIC_LABELS: Record<ResourceMetric, string> = {
  diskPercent: "Disk",
  memoryPercent: "Memory",
  cpuPercent: "Load",
};

/** A threshold's name in a refusal, such as "Host disk used (%)". */
const ERROR_LABELS: Record<ResourceMetric, string> = {
  diskPercent: "disk used (%)",
  memoryPercent: "memory used (%)",
  cpuPercent: "load average (%)",
};

const label = (machine: ResourceMachine, metric: ResourceMetric): string =>
  `${machine === "host" ? "Host" : "Worker"} ${ERROR_LABELS[metric]}`;

const fieldName = (machine: ResourceMachine, metric: ResourceMetric): string =>
  `resourceAlerts.${machine}.${metric}`;

/** The Resource alerts section: the host and workers by disk, memory, and load average. */
export function resourceAlertFields(config: FactoryConfig, submitted?: URLSearchParams): string {
  const saved = resourceAlertSettings(config.factory.resourceAlerts);
  const rows = RESOURCE_MACHINES.map((machine) => {
    const cells = RESOURCE_METRICS.map((metric) => {
      const name = fieldName(machine, metric);
      const value = submitted?.get(name) ?? String(saved[machine][metric]);
      return `<td class="r" data-l="${METRIC_LABELS[metric]}"><input type="number" id="f-alert-${machine}-${metric}" name="${name}" min="0" max="${String(RESOURCE_MAX[metric])}" step="1" value="${escapeHtml(value)}" aria-label="${escapeHtml(label(machine, metric))}" required></td>`;
    }).join("");
    return `<tr><td>${MACHINE_LABELS[machine]}</td>${cells}</tr>`;
  }).join("");
  return section({
    title: "Resource alerts",
    right: '<span class="r">0 turns an alert off</span>',
    body: `<table class="form-t"><colgroup><col><col class="n"><col class="n"><col class="n"></colgroup><thead><tr><th></th>${RESOURCE_METRICS.map((metric) => `<th class="r">${METRIC_LABELS[metric]}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table><p class="note">Values are % used. Disk is the disk that holds the home folder. Load is the 5-minute load average as a percent of cores, so it can pass 100. On Linux it counts processes waiting on disk as well as those using the CPU.</p>`,
  });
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
