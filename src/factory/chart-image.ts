import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { ChartBar } from "./chart.js";

/*
 * A bar, line, or point chart drawn straight into a PNG with Node's zlib and a built-in 5x7
 * pixel font. It needs no native module, no browser, no display, and no font
 * file on the host, so it runs the same wherever Hephaestus runs.
 */

type Color = readonly [number, number, number];

const SURFACE: Color = [255, 255, 255];
const INK: Color = [31, 41, 55];
const MUTED: Color = [75, 85, 99];
const GRID: Color = [229, 231, 235];
const AXIS: Color = [156, 163, 175];

const WIDTH = 900;
const LEFT = 70;
const RIGHT = 30;
const PLOT_TOP = 100;
const PLOT_HEIGHT = 300;
const GLYPH_W = 5;
const ADVANCE = 6;

/** Seven rows of five pixels each, for the characters a chart uses. Text is drawn in capitals. */
const FONT: Record<string, string> = {
  " ": "00000 00000 00000 00000 00000 00000 00000",
  A: "01110 10001 10001 11111 10001 10001 10001",
  B: "11110 10001 10001 11110 10001 10001 11110",
  C: "01110 10001 10000 10000 10000 10001 01110",
  D: "11110 10001 10001 10001 10001 10001 11110",
  E: "11111 10000 10000 11110 10000 10000 11111",
  F: "11111 10000 10000 11110 10000 10000 10000",
  G: "01110 10001 10000 10111 10001 10001 01111",
  H: "10001 10001 10001 11111 10001 10001 10001",
  I: "01110 00100 00100 00100 00100 00100 01110",
  J: "00111 00010 00010 00010 00010 10010 01100",
  K: "10001 10010 10100 11000 10100 10010 10001",
  L: "10000 10000 10000 10000 10000 10000 11111",
  M: "10001 11011 10101 10101 10001 10001 10001",
  N: "10001 11001 10101 10011 10001 10001 10001",
  O: "01110 10001 10001 10001 10001 10001 01110",
  P: "11110 10001 10001 11110 10000 10000 10000",
  Q: "01110 10001 10001 10001 10101 10010 01101",
  R: "11110 10001 10001 11110 10100 10010 10001",
  S: "01111 10000 10000 01110 00001 00001 11110",
  T: "11111 00100 00100 00100 00100 00100 00100",
  U: "10001 10001 10001 10001 10001 10001 01110",
  V: "10001 10001 10001 10001 10001 01010 00100",
  W: "10001 10001 10001 10101 10101 11011 10001",
  X: "10001 10001 01010 00100 01010 10001 10001",
  Y: "10001 10001 01010 00100 00100 00100 00100",
  Z: "11111 00001 00010 00100 01000 10000 11111",
  "0": "01110 10001 10011 10101 11001 10001 01110",
  "1": "00100 01100 00100 00100 00100 00100 01110",
  "2": "01110 10001 00001 00010 00100 01000 11111",
  "3": "11110 00001 00001 01110 00001 00001 11110",
  "4": "00010 00110 01010 10010 11111 00010 00010",
  "5": "11111 10000 11110 00001 00001 10001 01110",
  "6": "00110 01000 10000 11110 10001 10001 01110",
  "7": "11111 00001 00010 00100 01000 01000 01000",
  "8": "01110 10001 10001 01110 10001 10001 01110",
  "9": "01110 10001 10001 01111 00001 00010 01100",
  ".": "00000 00000 00000 00000 00000 01100 01100",
  ",": "00000 00000 00000 00000 01100 00100 01000",
  ":": "00000 01100 01100 00000 01100 01100 00000",
  "-": "00000 00000 00000 11111 00000 00000 00000",
  "+": "00000 00100 00100 11111 00100 00100 00000",
  "/": "00001 00010 00010 00100 01000 01000 10000",
  "(": "00010 00100 01000 01000 01000 00100 00010",
  ")": "01000 00100 00010 00010 00010 00100 01000",
  "%": "11001 11010 00010 00100 01000 01011 10011",
  "'": "00100 00100 01000 00000 00000 00000 00000",
  _: "00000 00000 00000 00000 00000 00000 11111",
  "?": "01110 10001 00001 00010 00100 00000 00100",
  "#": "01010 01010 11111 01010 11111 01010 01010",
};

class Canvas {
  readonly data: Buffer;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = Buffer.alloc(width * height * 3);
    this.rect(0, 0, width, height, SURFACE);
  }

  rect(x: number, y: number, w: number, h: number, color: Color): void {
    const x0 = Math.max(0, Math.round(x));
    const x1 = Math.min(this.width, Math.round(x + w));
    for (
      let row = Math.max(0, Math.round(y));
      row < Math.min(this.height, Math.round(y + h));
      row++
    ) {
      for (let col = x0; col < x1; col++) {
        const at = (row * this.width + col) * 3;
        this.data[at] = color[0];
        this.data[at + 1] = color[1];
        this.data[at + 2] = color[2];
      }
    }
  }

  text(value: string, x: number, y: number, scale: number, color: Color): void {
    let cursor = x;
    for (const char of value.toUpperCase()) {
      const glyph = FONT[char] ?? FONT["?"] ?? "";
      glyph.split(" ").forEach((bits, row) => {
        for (let col = 0; col < GLYPH_W; col++) {
          if (bits[col] === "1")
            this.rect(cursor + col * scale, y + row * scale, scale, scale, color);
        }
      });
      cursor += ADVANCE * scale;
    }
  }

  /** A line three pixels thick from one point to another. */
  line(x0: number, y0: number, x1: number, y1: number, color: Color): void {
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      this.rect(x0 + (x1 - x0) * t - 1, y0 + (y1 - y0) * t - 1, 3, 3, color);
    }
  }

  png(): Buffer {
    const stride = this.width * 3;
    const raw = Buffer.alloc((stride + 1) * this.height);
    for (let y = 0; y < this.height; y++) {
      // Filter type 0: the row as it is.
      this.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  }
}

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

const textWidth = (value: string, scale: number): number => value.length * ADVANCE * scale;

/** The caption broken into lines that fit `width` pixels. */
function wrap(value: string, scale: number, width: number): string[] {
  const perLine = Math.max(10, Math.floor(width / (ADVANCE * scale)));
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(/\s+/).filter((w) => w !== "")) {
    const next = line === "" ? word : `${line} ${word}`;
    if (next.length > perLine && line !== "") {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line !== "") lines.push(line);
  return lines;
}

/**
 * A step of 1, 2, or 5 times a power of ten that puts at most five gridlines
 * across `span`. Whole-number data never gets a step below 1.
 */
function niceStep(span: number, whole: boolean): number {
  if (!Number.isFinite(span) || span <= 0) return 1;
  const exponent = Math.floor(Math.log10(span / 5));
  for (const base of [1, 2, 5, 10]) {
    const step = Number((base * 10 ** exponent).toPrecision(1));
    if (span / step <= 5 + 1e-9) return whole ? Math.max(1, step) : step;
  }
  return whole ? Math.max(1, 10 ** (exponent + 1)) : 10 ** (exponent + 1);
}

/** A number as a short label: three significant digits, with K or M for large values. */
export function formatValue(value: number): string {
  const size = Math.abs(value);
  if (size === 0) return "0";
  if (size >= 1e6) return `${String(Number((value / 1e6).toPrecision(3)))}M`;
  if (size >= 1e4) return `${String(Number((value / 1e3).toPrecision(3)))}K`;
  if (size >= 1000) return String(Math.round(value));
  return String(Number(value.toPrecision(3)));
}

/** A time on an axis, in UTC, as precise as the axis's span needs. */
function formatTime(ms: number, span: number): string {
  const iso = new Date(ms).toISOString();
  if (span < 86_400_000) return iso.slice(11, 16);
  return span < 4 * 86_400_000 ? `${iso.slice(5, 10)} ${iso.slice(11, 13)}h` : iso.slice(5, 10);
}

/** Validated categorical slots for a light surface, in fixed order. */
export const SERIES_COLORS: readonly Color[] = [
  [37, 125, 224],
  [244, 114, 48],
  [0, 184, 148],
  [242, 166, 0],
  [238, 127, 172],
  [0, 138, 23],
  [106, 76, 226],
  [236, 70, 71],
];

export interface PlotPoint {
  /** A category's index on a category axis, or the value (a time as epoch ms) on a numeric one. */
  x: number;
  /** Null where a series has no value, which a line skips. */
  y: number | null;
}

export interface PlotFigure {
  title: string;
  caption: string;
  mark: "bar" | "line" | "point";
  x:
    | { kind: "category"; labels: readonly string[] }
    | { kind: "number" | "time"; min: number; max: number };
  /** At most `SERIES_COLORS.length` series; a figure with more than one gets a legend. */
  series: readonly { name: string; points: readonly PlotPoint[] }[];
  xLabel?: string;
  yLabel?: string;
}

/** A PNG of one or more series on a white surface, with a title, axes, a legend, and a caption. */
export function renderPlot(figure: PlotFigure): Buffer {
  const values = figure.series.flatMap((series) =>
    series.points.flatMap((point) => (point.y === null ? [] : [point.y])),
  );
  const whole = values.every((value) => Number.isInteger(value));
  const max = Math.max(0, ...values);
  const step = max === 0 ? 1 : niceStep(max, whole);
  const ticks = Math.max(1, Math.ceil(max / step - 1e-9));
  const top = ticks * step;
  // The plot starts right of the widest value label, so small fractions are never cut off.
  const left = Math.max(
    LEFT,
    20 +
      Math.max(...Array.from({ length: ticks + 1 }, (_, i) => textWidth(formatValue(i * step), 2))),
  );
  const plotWidth = WIDTH - left - RIGHT;
  const captionLines = wrap(figure.caption, 2, WIDTH - 2 * 40);
  const legend = figure.series.length > 1;
  // Legend entries flow left to right and wrap onto more rows.
  const entries: { name: string; color: Color; x: number; row: number }[] = [];
  let cursor = 40;
  let row = 0;
  figure.series.forEach((series, i) => {
    const width = 22 + textWidth(series.name, 2) + 24;
    if (cursor + width > WIDTH - 40 && cursor > 40) {
      cursor = 40;
      row += 1;
    }
    entries.push({ name: series.name, color: SERIES_COLORS[i] ?? INK, x: cursor, row });
    cursor += width;
  });
  const plotTop = PLOT_TOP + (legend ? (row + 1) * 24 : 0) + (figure.yLabel === undefined ? 0 : 10);
  const labelsBottom = plotTop + PLOT_HEIGHT;
  const xLabelGap = figure.xLabel === undefined ? 0 : 26;
  const height = labelsBottom + 70 + xLabelGap + captionLines.length * 22 + 24;
  const canvas = new Canvas(WIDTH, height);

  canvas.text(figure.title, 40, 30, 3, INK);
  if (legend) {
    for (const entry of entries) {
      const top = PLOT_TOP - 30 + entry.row * 24;
      canvas.rect(entry.x, top, 14, 14, entry.color);
      canvas.text(entry.name, entry.x + 22, top, 2, INK);
    }
  }
  if (figure.yLabel !== undefined) canvas.text(figure.yLabel, 10, plotTop - 30, 2, MUTED);

  const y = (value: number): number => labelsBottom - (value / top) * PLOT_HEIGHT;
  for (let i = 0; i <= ticks; i++) {
    const tick = i * step;
    canvas.rect(left, y(tick), plotWidth, 1, i === 0 ? AXIS : GRID);
    const label = formatValue(tick);
    canvas.text(label, left - 10 - textWidth(label, 2), y(tick) - 7, 2, MUTED);
  }

  const axis = figure.x;
  let xOf: (x: number) => number;
  let slot = 0;
  if (axis.kind === "category") {
    slot = plotWidth / Math.max(1, axis.labels.length);
    xOf = (i) => left + i * slot + slot / 2;
    const longest = Math.max(1, ...axis.labels.map((label) => label.length));
    // Draw every label at the larger size when they fit, then the smaller, then every nth.
    const labelScale = textWidth("0".repeat(longest), 2) + 6 <= slot ? 2 : 1;
    const every = Math.max(1, Math.ceil((textWidth("0".repeat(longest), labelScale) + 6) / slot));
    axis.labels.forEach((label, i) => {
      if (i % every !== 0) return;
      const at = left + i * slot + (slot - textWidth(label, labelScale)) / 2;
      canvas.text(label, Math.max(2, at), labelsBottom + 12, labelScale, MUTED);
    });
  } else {
    // Bounds that differ only by rounding, such as 0.3 and 0.1 + 0.2, are drawn as one value.
    const flat =
      !(axis.max - axis.min > Math.max(Math.abs(axis.min), Math.abs(axis.max)) * 1e-9) ||
      !Number.isFinite(axis.max - axis.min);
    const span = flat ? 1 : axis.max - axis.min;
    const min = flat ? (axis.min + axis.max) / 2 - 0.5 : axis.min;
    const pad = 12;
    xOf = (x) => left + pad + ((x - min) / span) * (plotWidth - 2 * pad);
    const tickValues: number[] = [];
    if (axis.kind === "time") {
      for (let i = 0; i <= 5; i++) tickValues.push(min + (span * i) / 5);
    } else {
      const xStep = niceStep(span, false);
      const first = Math.ceil(min / xStep - 1e-9) * xStep;
      // Counting ticks, not adding steps, so the loop ends even where a step is lost to rounding.
      for (let i = 0; i <= 10; i++) {
        const t = first + i * xStep;
        if (t > min + span * (1 + 1e-9)) break;
        tickValues.push(t);
      }
    }
    for (const t of tickValues) {
      const label = axis.kind === "time" ? formatTime(t, span) : formatValue(t);
      const at = xOf(t) - textWidth(label, 2) / 2;
      canvas.rect(xOf(t), labelsBottom, 1, 6, AXIS);
      canvas.text(
        label,
        Math.min(WIDTH - 2 - textWidth(label, 2), Math.max(2, at)),
        labelsBottom + 12,
        2,
        MUTED,
      );
    }
  }
  if (figure.xLabel !== undefined) {
    const at = left + (plotWidth - textWidth(figure.xLabel, 2)) / 2;
    canvas.text(figure.xLabel, at, labelsBottom + 42, 2, MUTED);
  }

  const count = figure.series.length;
  const groupWidth = Math.min(slot * 0.8, 64 * count);
  const per = groupWidth / Math.max(1, count);
  // Up to a 2px surface gap separates a group's bars; it shrinks first, so the group stays in its bucket.
  const gap = count > 1 ? Math.min(2, Math.max(0, per - 1)) : 0;
  const barWidth = per - gap;
  const single = count === 1 && axis.kind === "category" && axis.labels.length <= 16;
  figure.series.forEach((series, s) => {
    const color = SERIES_COLORS[s] ?? INK;
    if (figure.mark === "line") {
      const sorted = [...series.points].sort((a, b) => a.x - b.x);
      for (let i = 1; i < sorted.length; i++) {
        const a = sorted[i - 1];
        const b = sorted[i];
        if (a === undefined || b === undefined || a.y === null || b.y === null) continue;
        canvas.line(xOf(a.x), y(a.y), xOf(b.x), y(b.y), color);
      }
    }
    for (const point of series.points) {
      if (point.y === null) continue;
      if (figure.mark === "bar") {
        if (point.y <= 0) continue;
        const barLeft = left + point.x * slot + (slot - groupWidth) / 2 + s * per;
        canvas.rect(barLeft, y(point.y), barWidth, labelsBottom - y(point.y), color);
      } else {
        const size = figure.mark === "point" ? 8 : 6;
        canvas.rect(xOf(point.x) - size / 2, y(point.y) - size / 2, size, size, color);
      }
      if (single && (figure.mark !== "bar" || point.y > 0)) {
        const label = formatValue(point.y);
        canvas.text(label, xOf(point.x) - textWidth(label, 2) / 2, y(point.y) - 20, 2, INK);
      }
    }
  });

  captionLines.forEach((line, i) => {
    canvas.text(line, 40, labelsBottom + 60 + xLabelGap + i * 22, 2, MUTED);
  });
  return canvas.png();
}

export interface ChartSpec {
  title: string;
  caption: string;
  bars: readonly ChartBar[];
}

/** One bar series as a figure, with its title and caption. */
export function barFigure(spec: ChartSpec): PlotFigure {
  return {
    title: spec.title,
    caption: spec.caption,
    mark: "bar",
    x: { kind: "category", labels: spec.bars.map((bar) => bar.label) },
    series: [{ name: "", points: spec.bars.map((bar, i) => ({ x: i, y: bar.value })) }],
  };
}

/** Where chart PNGs are written unless a caller names another folder. */
export const CHART_DIR = join(tmpdir(), "hephaestus-charts");

/** The newest chart files kept in the chart folder; older ones are removed when a new chart is written. */
const MAX_CHARTS = 20;

/**
 * Writes a chart PNG into `dir`, first removing the oldest charts so the folder never holds more
 * than `MAX_CHARTS`. The PNG gets its name only once it is whole, so a failed write leaves no image.
 */
function writeChart(dir: string, name: string, png: Buffer): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const charts = readdirSync(dir)
    .filter((name) => name.endsWith(".png"))
    .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const old of charts.slice(MAX_CHARTS - 1)) unlinkSync(old.path);
  const path = join(dir, `${name}-${randomBytes(6).toString("hex")}.png`);
  const partial = `${path}.part`;
  try {
    writeFileSync(partial, png, { mode: 0o600 });
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  return path;
}

/** A chart drawn and written as a PNG, with the reply text whose `MEDIA:` line attaches it. */
export interface DeliveredChart {
  path: string;
  report: string;
}

/** Draws a figure, writes its PNG into `dir` named after `name`, and gives the text that attaches it. */
export function deliverChart(dir: string, name: string, figure: PlotFigure): DeliveredChart {
  const path = writeChart(dir, name, renderPlot(figure));
  return { path, report: `${figure.title}. ${figure.caption}\nMEDIA:${path}` };
}
