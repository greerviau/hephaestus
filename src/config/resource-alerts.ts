/** The resource metrics Hephaestus alerts on, in the order alerts and the Config page name them. */
export const RESOURCE_METRICS = ["diskPercent", "memoryPercent", "cpuPercent"] as const;
export type ResourceMetric = (typeof RESOURCE_METRICS)[number];

/** The machines a threshold applies to: the host that runs Hephaestus, and every worker. */
export const RESOURCE_MACHINES = ["host", "workers"] as const;
export type ResourceMachine = (typeof RESOURCE_MACHINES)[number];

/** Thresholds in percent for one kind of machine; 0 turns a metric's alert off. */
export type ResourceThresholds = Partial<Record<ResourceMetric, number>>;

/**
 * The resource alerts, as `factory.resourceAlerts` holds them. Every field may be left out;
 * `resourceAlertSettings` fills in `DEFAULT_RESOURCE_ALERTS`.
 */
export type ResourceAlertsConfig = Partial<Record<ResourceMachine, ResourceThresholds>>;

export type ResourceAlertSettings = Record<ResourceMachine, Record<ResourceMetric, number>>;

/**
 * CPU starts off: a worker running builds keeps its load above its cores for minutes at a
 * time, which is not a problem the owner needs to hear about.
 */
const DEFAULT_THRESHOLDS: Record<ResourceMetric, number> = {
  diskPercent: 90,
  memoryPercent: 90,
  cpuPercent: 0,
};

export const DEFAULT_RESOURCE_ALERTS: ResourceAlertSettings = {
  host: { ...DEFAULT_THRESHOLDS },
  workers: { ...DEFAULT_THRESHOLDS },
};

/** The highest threshold each metric takes. CPU is load per core, which passes 100%. */
export const RESOURCE_MAX: Record<ResourceMetric, number> = {
  diskPercent: 100,
  memoryPercent: 100,
  cpuPercent: 1000,
};

/** Resource alert thresholds with their defaults filled in. */
export function resourceAlertSettings(
  config: ResourceAlertsConfig | undefined,
): ResourceAlertSettings {
  return {
    host: { ...DEFAULT_RESOURCE_ALERTS.host, ...config?.host },
    workers: { ...DEFAULT_RESOURCE_ALERTS.workers, ...config?.workers },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What is wrong with `value` as `factory.resourceAlerts`; empty when nothing is. */
export function resourceAlertsProblems(value: unknown): string[] {
  const path = "factory.resourceAlerts";
  if (value === undefined) return [];
  if (!isObject(value)) return [`${path} must be an object`];
  const problems: string[] = [];
  for (const [machine, thresholds] of Object.entries(value)) {
    if (!RESOURCE_MACHINES.includes(machine as ResourceMachine)) {
      problems.push(`${path}.${machine} is not a machine; use host or workers`);
      continue;
    }
    if (!isObject(thresholds)) {
      problems.push(`${path}.${machine} must be an object`);
      continue;
    }
    for (const [metric, threshold] of Object.entries(thresholds)) {
      if (!RESOURCE_METRICS.includes(metric as ResourceMetric)) {
        problems.push(`${path}.${machine}.${metric} is not a resource metric`);
        continue;
      }
      const max = RESOURCE_MAX[metric as ResourceMetric];
      if (
        !Number.isInteger(threshold) ||
        (threshold as number) < 0 ||
        (threshold as number) > max
      ) {
        problems.push(
          `${path}.${machine}.${metric} must be a whole number from 0 to ${String(max)}`,
        );
      }
    }
  }
  return problems;
}

/** The thresholds that apply: the deployed version's, since a draft or approved one is not live yet. */
export function deployedResourceAlerts(store: {
  list(): readonly {
    state: string;
    document: { factory: { resourceAlerts?: ResourceAlertsConfig } };
  }[];
}): ResourceAlertSettings {
  return resourceAlertSettings(
    store.list().find((version) => version.state === "deployed")?.document.factory.resourceAlerts,
  );
}
