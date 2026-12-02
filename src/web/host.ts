import { homedir } from "node:os";
import {
  duration,
  gib,
  readHost,
  readServices,
  type HostReadings,
  type ServiceStates,
} from "../host-health.js";
import { HOST_SOURCE } from "../metrics.js";
import type { FactoryPages } from "./factory.js";
import { historySection, hostCadence, pagePeriod } from "./history.js";
import { keyValues, layout, pageHead, section, statusText, type StatusTone } from "./html.js";
import { sendHtml, type Route } from "./http.js";

const HOST_PATH = "/host";
/** The same pace as the Workers page. */
const RELOAD_SECONDS = 10;

const UNREAD = '<span class="muted">Could not be read</span>';

function readOr<T>(value: T | null, show: (value: T) => string): string {
  return value === null ? UNREAD : show(value);
}

const loadText = (value: number): string => value.toFixed(2);

/** What systemd says of a unit, in the tone the dashboard gives that state. */
function serviceState(state: string | null): string {
  if (state === null) return statusText("off", "Unknown: systemd could not be asked");
  const tone: StatusTone =
    state === "active"
      ? "done"
      : state === "inactive"
        ? "off"
        : ["activating", "reloading", "deactivating"].includes(state)
          ? "wait"
          : "bad";
  return statusText(tone, `${state.charAt(0).toUpperCase()}${state.slice(1)}`);
}

export function hostBody(host: HostReadings, services: ServiceStates): string {
  const block = (title: string, pairs: [string, string][]): string =>
    section({ title, body: `<div class="sec-body">${keyValues(pairs)}</div>` });
  return [
    block("CPU", [
      ["Cores", readOr(host.cores, String)],
      [
        "Load average",
        readOr(
          host.load,
          (load) =>
            `${loadText(load.oneMinute)} (1 min), ${loadText(load.fiveMinutes)} (5 min), ${loadText(load.fifteenMinutes)} (15 min)`,
        ),
      ],
    ]),
    block("Memory", [
      [
        "Used",
        readOr(
          host.memory,
          (memory) =>
            `${String(memory.usedPercent)}%, ${gib(memory.usedBytes)} GiB of ${gib(memory.totalBytes)} GiB`,
        ),
      ],
      ["Free", readOr(host.memory, (memory) => `${gib(memory.freeBytes)} GiB`)],
    ]),
    block("Disk", [
      ["Used", readOr(host.disk, (disk) => `${String(disk.usedPercent)}%`)],
      [
        "Free",
        readOr(host.disk, (disk) => `${gib(disk.freeBytes)} GiB of ${gib(disk.totalBytes)} GiB`),
      ],
    ]),
    block("Uptime", [["Host up", readOr(host.uptimeSeconds, duration)]]),
    block("Services", [
      ["Hephaestus", serviceState(services.service)],
      ["Hermes gateway", serviceState(services.hermesGateway)],
    ]),
  ].join("");
}

/**
 * The Host page: the CPU, memory, disk, uptime, and services of the machine that runs Hephaestus,
 * and charts of its CPU, memory, and disk over a period.
 */
export function hostRoutes(
  factory: Pick<FactoryPages, "host" | "services" | "metrics" | "now">,
): Route[] {
  const read = factory.host ?? (() => readHost({ path: homedir() }));
  const services = factory.services ?? (() => readServices());
  const now = factory.now ?? Date.now;
  return [
    {
      method: "GET",
      path: new RegExp(`^${HOST_PATH}$`),
      handle: async ({ response, shell, url }) => {
        const states = await services();
        const history = historySection({
          history: factory.metrics,
          source: HOST_SOURCE,
          period: pagePeriod(url),
          now: now(),
          subject: "the host",
          cadence: hostCadence,
          href: (period) => (period === "24h" ? HOST_PATH : `${HOST_PATH}?period=${period}`),
        });
        sendHtml(
          response,
          200,
          layout("Host", `${pageHead({ title: "Host" })}${hostBody(read(), states)}${history}`, {
            section: HOST_PATH,
            shell,
            refreshSeconds: RELOAD_SECONDS,
          }),
        );
      },
    },
  ];
}
