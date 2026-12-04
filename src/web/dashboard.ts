import { updateRoutes } from "./update.js";
import { factoryActionRoutes, type FactoryPages } from "./factory.js";
import type { Route } from "./http.js";
import { overviewRoutes } from "./overview.js";
import { triageRoutes } from "./triage.js";
import { workRoutes } from "./work.js";
import { activityRoutes } from "./activity.js";
import { analyticsRoutes } from "./analytics.js";
import { auditRoutes } from "./audits.js";
import { projectsRoutes } from "./projects.js";
import { messagingRoutes } from "./messaging.js";
import { reportRoutes } from "./reports.js";
import { configRoutes } from "./settings.js";
import { movedRoutes, shellRoutes } from "./shell.js";
import { historyRoutes } from "./history.js";
import { schedulePickerRoutes } from "./schedule-picker.js";

/** Every factory page and owner action. */
export function dashboardRoutes(factory: FactoryPages): Route[] {
  return [
    ...overviewRoutes(factory),
    ...triageRoutes(factory),
    ...workRoutes(factory),
    ...activityRoutes(factory),
    ...analyticsRoutes(factory),
    ...projectsRoutes(factory),
    ...auditRoutes(factory),
    ...historyRoutes(factory),
    ...messagingRoutes(factory),
    ...reportRoutes(factory),
    ...configRoutes(factory),
    ...factoryActionRoutes(factory),
    ...shellRoutes(factory),
    ...updateRoutes(factory),
    ...schedulePickerRoutes(),
    ...movedRoutes(),
  ];
}
