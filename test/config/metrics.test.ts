import { describe, expect, it } from "vitest";
import {
  ConfigValidationError,
  normalizeConfig,
  validateConfig,
} from "../../src/config/document.js";
import { DEFAULT_METRICS, metricsSettings } from "../../src/config/metrics.js";
import { sampleConfig } from "./fixtures.js";

function problems(value: unknown): string[] {
  try {
    validateConfig(normalizeConfig(value));
  } catch (error) {
    if (error instanceof ConfigValidationError) return error.problems;
    throw error;
  }
  return [];
}

describe("metrics settings", () => {
  it("samples every 5 minutes and keeps 30 days when the config sets nothing", () => {
    const config = validateConfig(normalizeConfig(sampleConfig()));
    expect(config.factory.metrics).toBeUndefined();
    expect(metricsSettings(config.factory.metrics)).toEqual({
      intervalMinutes: 5,
      retentionDays: 30,
    });
    expect(DEFAULT_METRICS).toEqual({ intervalMinutes: 5, retentionDays: 30 });
  });

  it("takes the interval and retention from the config, each on its own", () => {
    const config = sampleConfig();
    config.factory.metrics = { intervalMinutes: 15, retentionDays: 90 };
    expect(problems(config)).toEqual([]);
    expect(metricsSettings({ retentionDays: 7 })).toEqual({ intervalMinutes: 5, retentionDays: 7 });
    expect(metricsSettings({ intervalMinutes: 1 })).toEqual({
      intervalMinutes: 1,
      retentionDays: 30,
    });
  });

  it("refuses values out of range, fractions, and unknown keys", () => {
    const config = sampleConfig() as unknown as { factory: Record<string, unknown> };
    config.factory.metrics = { intervalMinutes: 0, retentionDays: 1.5, alerts: true };
    expect(problems(config)).toEqual([
      "factory.metrics.alerts is not a metrics setting",
      "factory.metrics.intervalMinutes must be a whole number from 1 to 1440",
      "factory.metrics.retentionDays must be a whole number from 1 to 365",
    ]);
    config.factory.metrics = { intervalMinutes: 1441, retentionDays: 366 };
    expect(problems(config)).toHaveLength(2);
    config.factory.metrics = "often";
    expect(problems(config)).toEqual(["factory.metrics must be an object"]);
  });
});
