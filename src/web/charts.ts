import type { PlotFigure } from "../factory/chart-image.js";
import { dayLabel, escapeHtml, fold } from "./html.js";

const DAY_MS = 86_400_000;

/**
 * Charts drawn on the server as SVG: one value axis, a recessive grid, and
 * a hatched series so that no series depends on hue alone. Each label gets
 * a transparent hover target with a `data-tip` that the chart tip script
 * shows beside the pointer. `tableFold` holds the same numbers for the
 * keyboard and for a browser without scripts.
 */

export interface Series {
  name: string;
  values: number[];
  /** A CSS color, such as `var(--series-1)`. */
  color: string;
  hatch?: boolean;
}

/** A drawing coordinate to a tenth, with no ".0" on a whole number, since charts hold hundreds. */
function coord(value: number): string {
  return String(Number(value.toFixed(1)));
}

function plain(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** A round axis maximum and step that fit `max`, with four or five gridlines. */
function axis(max: number, integer: boolean): { max: number; step: number } {
  if (max <= 0) return { max: 4, step: 1 };
  const rough = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  let step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough) ?? rough;
  if (integer) step = Math.max(1, Math.ceil(step));
  return { max: Math.ceil(max / step) * step, step };
}

function gridline(
  left: number,
  width: number,
  y: number,
  value: number,
  format: (value: number) => string = plain,
): string {
  return `<line x1="${String(left)}" x2="${String(width)}" y1="${coord(y)}" y2="${coord(y)}" stroke="${value === 0 ? "var(--axis)" : "var(--grid)"}"/><text x="${String(left - 8)}" y="${coord(y + 4)}" text-anchor="end">${escapeHtml(format(Number(value.toFixed(2))))}</text>`;
}

/** Which labels to print so they do not collide: evenly spaced, always the last. */
function labelIndexes(count: number, plotWidth: number, minGap: number): Set<number> {
  const every = Math.ceil(count / Math.max(1, Math.floor(plotWidth / minGap)));
  const keep: number[] = [];
  for (let index = 0; index < count; index += every) keep.push(index);
  const last = keep.at(-1);
  if (last !== undefined && last !== count - 1) {
    if (count - 1 - last < every) keep.pop();
    keep.push(count - 1);
  }
  return new Set(keep);
}

/**
 * A hover target over one label's band. Its tip's first line is the label
 * and each later line is a row. The rect has a fill, though a transparent
 * one, because the pointer only hits painted shapes.
 */
function hit(
  rect: { x: number; y: number; width: number; height: number },
  tip: readonly string[],
  mark = "",
): string {
  return `<g class="hit" data-tip="${escapeHtml(tip.join("\n"))}"><rect x="${coord(rect.x)}" y="${coord(rect.y)}" width="${coord(rect.width)}" height="${coord(rect.height)}"/>${mark}</g>`;
}

function hatchFill(color: string): string {
  return `repeating-linear-gradient(45deg,${color} 0 3px,var(--bg) 3px 5px)`;
}

interface ColumnsOptions {
  /** Unique on the page; names the hatch patterns. */
  id: string;
  labels: string[];
  /** Each label's first line in its hover tip, when it says more than the axis does. */
  tips?: string[];
  /** Readings stacked from the first series up; whole-number counts unless a format is given. */
  series: Series[];
  /** What the chart shows, for screen readers. */
  aria: string;
  /** How the hover tip prints a reading that is not a count. */
  format?: (value: number) => string;
  /** How the axis prints a gridline's value, short enough for the narrow drawing's padding. */
  tick?: (value: number) => string;
  /** Rows a label's hover tip shows in place of its readings, for a label they would misstate. */
  rows?: (readonly string[] | undefined)[];
}

/** A percentage of the narrow drawing's width, fine enough that 90 bands meet without gaps. */
function pct(value: number): string {
  return `${value.toFixed(3)}%`;
}

/**
 * Stacked columns, one per label. The page shows one of two drawings. The
 * wide one scales with its viewBox. A phone shows the narrow one instead:
 * it has no viewBox, so it is as wide as its box with no scroll, places
 * columns by percentage, and keeps its text at the stylesheet's size. Its
 * value labels sit in the box's left padding, outside the drawing.
 */
export function columns(options: ColumnsOptions): string {
  const width = 860;
  const height = 220;
  const left = 32;
  const top = 8;
  const bottom = 24;
  const plotHeight = height - top - bottom;
  const count = options.labels.length;
  const totals = options.labels.map((_, index) =>
    options.series.reduce((sum, series) => sum + (series.values[index] ?? 0), 0),
  );
  const format = options.format ?? plain;
  const tick = options.tick ?? format;
  const scale = axis(Math.max(0, ...totals), options.format === undefined);
  const hatched = options.series.find((series) => series.hatch === true);
  const pattern = (id: string): string =>
    hatched === undefined
      ? ""
      : `<defs><pattern id="${escapeHtml(id)}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="${hatched.color}"/><rect width="2" height="6" fill="var(--bg)"/></pattern></defs>`;
  const tip = (label: string, index: number): string[] => [
    options.tips?.[index] ?? label,
    ...(options.rows?.[index] ??
      options.series.map((series) => `${series.name} ${format(series.values[index] ?? 0)}`)),
  ];
  /** Each column's segments as rectangles, given how to write a band's x and the bar's width. */
  const stacks = (
    hatchId: string,
    at: (index: number) => { x: string; width: string },
  ): string[] => {
    const parts: string[] = [];
    options.labels.forEach((_, index) => {
      const { x, width: barWidth } = at(index);
      let y = top + plotHeight;
      for (const series of options.series) {
        const barHeight = ((series.values[index] ?? 0) / scale.max) * plotHeight;
        if (barHeight <= 0) continue;
        y -= barHeight;
        // A 1px gap keeps stacked segments apart without leaning on their colors.
        parts.push(
          `<rect x="${x}" y="${coord(y + 1)}" width="${barWidth}" height="${coord(Math.max(1, barHeight - 1))}" rx="2" fill="${series.hatch === true ? `url(#${escapeHtml(hatchId)})` : series.color}"/>`,
        );
      }
    });
    return parts;
  };
  const ticks: number[] = [];
  for (let value = 0; value <= scale.max + 1e-9; value += scale.step) ticks.push(value);

  const band = (width - left) / Math.max(1, count);
  const barWidth = Math.min(32, band * 0.6);
  const barX = (index: number): number => left + band * index + (band - barWidth) / 2;
  // Wide enough for the longest label, such as a month's "Nov 2026", at about 9px a character.
  const labelGap = Math.max(56, 9 * Math.max(0, ...options.labels.map((label) => label.length)));
  const shown = labelIndexes(count, width - left, labelGap);
  const wideHatch = `hatch-${options.id}`;
  const wide: string[] = [
    pattern(wideHatch),
    ...ticks.map((value) =>
      gridline(left, width, top + plotHeight - (value / scale.max) * plotHeight, value, tick),
    ),
    ...stacks(wideHatch, (index) => ({
      x: coord(barX(index)),
      width: coord(barWidth),
    })),
  ];
  options.labels.forEach((label, index) => {
    if (!shown.has(index)) return;
    const last = index === count - 1 && count > 1;
    const x = barX(index);
    wide.push(
      `<text x="${coord(last ? x + barWidth : x + barWidth / 2)}" y="${String(height - 6)}" text-anchor="${last ? "end" : "middle"}">${escapeHtml(label)}</text>`,
    );
  });
  // Drawn last so they sit above the bars and gridlines and take the pointer.
  options.labels.forEach((label, index) => {
    wide.push(
      hit({ x: left + band * index, y: top, width: band, height: plotHeight }, tip(label, index)),
    );
  });

  const share = 100 / Math.max(1, count);
  const shareBar = share * 0.6;
  const shareX = (index: number): number => share * index + (share - shareBar) / 2;
  // Spaced for a plot a little narrower than a 375px screen gives it, so the labels do not collide on a phone.
  const narrowShown = labelIndexes(count, 280, labelGap);
  const narrowHatch = `hatch-${options.id}-narrow`;
  const narrow: string[] = [
    pattern(narrowHatch),
    ...ticks.map((value) => {
      const y = coord(top + plotHeight - (value / scale.max) * plotHeight);
      return `<line x1="0" x2="100%" y1="${y}" y2="${y}" stroke="${value === 0 ? "var(--axis)" : "var(--grid)"}"/><text x="-8" y="${coord(Number(y) + 4)}" text-anchor="end">${escapeHtml(tick(Number(value.toFixed(2))))}</text>`;
    }),
    ...stacks(narrowHatch, (index) => ({ x: pct(shareX(index)), width: pct(shareBar) })),
  ];
  options.labels.forEach((label, index) => {
    if (!narrowShown.has(index)) return;
    const last = index === count - 1 && count > 1;
    const x = shareX(index);
    narrow.push(
      `<text x="${pct(last ? x + shareBar : x + shareBar / 2)}" y="${String(height - 6)}" text-anchor="${last ? "end" : "middle"}">${escapeHtml(label)}</text>`,
    );
  });
  options.labels.forEach((label, index) => {
    narrow.push(
      `<g class="hit" data-tip="${escapeHtml(tip(label, index).join("\n"))}"><rect x="${pct(share * index)}" y="${coord(top)}" width="${pct(share)}" height="${coord(plotHeight)}"/></g>`,
    );
  });

  return `<div class="chart"><svg class="wide" viewBox="0 0 ${String(width)} ${String(height)}" role="img" aria-label="${escapeHtml(options.aria)}">${wide.join("")}</svg><svg class="narrow" height="${String(height)}" role="img" aria-label="${escapeHtml(options.aria)}">${narrow.join("")}</svg></div>`;
}

interface LineOptions {
  labels: string[];
  /** Each label's first line in its hover tip, when it says more than the axis does. */
  tips?: string[];
  /** null means no reading for that label, which breaks the line. */
  values: (number | null)[];
  /** A CSS color. */
  color: string;
  /** What the chart shows, for screen readers. */
  aria: string;
  /** Counts: the axis ticks stay whole numbers. */
  integer?: boolean;
  /** What a reading is, at the start of each row of the hover tip. */
  name: string;
  /** How the hover tip prints a reading; whole counts and tenths by default. */
  format?: (value: number) => string;
  /** The least the axis reaches, such as 100 for a percent read against its whole range. */
  floor?: number;
}

/** A small trend line with the first and last labels under it. */
export function line(options: LineOptions): string {
  const width = 280;
  const height = 120;
  const left = 32;
  const top = 8;
  const bottom = 20;
  const plotHeight = height - top - bottom;
  const plotWidth = width - left - 8;
  const count = options.values.length;
  const readings = options.values.filter((value): value is number => value !== null);
  let max = axis(Math.max(options.floor ?? 0, ...readings), options.integer === true).max;
  // The middle tick is half the maximum, so a count's maximum must be even.
  if (options.integer === true && max % 2 === 1) max += 1;
  const x = (index: number): number =>
    left + (count <= 1 ? plotWidth / 2 : (index / (count - 1)) * plotWidth);
  const y = (value: number): number => top + plotHeight - (value / max) * plotHeight;
  const parts = [0, max / 2, max].map((value) => gridline(left, width, y(value), value));
  let path = "";
  let pen = "M";
  const dots: string[] = [];
  options.values.forEach((value, index) => {
    if (value === null) {
      pen = "M";
      return;
    }
    path += `${pen}${coord(x(index))},${coord(y(value))}`;
    pen = "L";
    // A reading with no reading on either side has no line segment, so it needs a mark of its own.
    if (
      (options.values[index - 1] ?? null) === null &&
      (options.values[index + 1] ?? null) === null
    ) {
      dots.push(
        `<circle cx="${coord(x(index))}" cy="${coord(y(value))}" r="3" fill="${options.color}"/>`,
      );
    }
  });
  if (path !== "") {
    parts.push(
      `<path d="${path}" fill="none" stroke="${options.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`,
    );
  }
  parts.push(...dots);
  const format = options.format ?? plain;
  const half = count <= 1 ? plotWidth / 2 : plotWidth / (count - 1) / 2;
  options.values.forEach((value, index) => {
    const from = Math.max(left, x(index) - half);
    const to = Math.min(left + plotWidth, x(index) + half);
    parts.push(
      hit(
        { x: from, y: top, width: to - from, height: plotHeight },
        [
          options.tips?.[index] ?? options.labels[index] ?? "",
          value === null ? `${options.name}: no reading` : `${options.name} ${format(value)}`,
        ],
        value === null
          ? ""
          : `<circle class="pt" cx="${coord(x(index))}" cy="${coord(y(value))}" r="4" fill="${options.color}"/>`,
      ),
    );
  });
  const first = options.labels[0];
  const last = options.labels.at(-1);
  if (first !== undefined) {
    parts.push(`<text x="${String(left)}" y="${String(height - 4)}">${escapeHtml(first)}</text>`);
  }
  if (last !== undefined && count > 1) {
    parts.push(
      `<text x="${String(width)}" y="${String(height - 4)}" text-anchor="end">${escapeHtml(last)}</text>`,
    );
  }
  return `<div class="chart"><svg viewBox="0 0 ${String(width)} ${String(height)}" role="img" aria-label="${escapeHtml(options.aria)}">${parts.join("")}</svg></div>`;
}

/** The chart's key: each series' swatch, its name, and its total as the format prints it. */
export function legend(
  series: readonly (Series & { total: number })[],
  format: (value: number) => string = String,
): string {
  return `<ul class="legend">${series
    .map(
      (item) =>
        `<li><span class="key" style="background:${item.hatch === true ? hatchFill(item.color) : item.color}"></span>${escapeHtml(item.name)} ${escapeHtml(format(item.total))}</li>`,
    )
    .join("")}</ul>`;
}

/**
 * The charts' numbers as one folded table in a scroll region the keyboard
 * can reach. The first column is each row's header; the rest are right
 * aligned. Every cell is escaped.
 */
export function tableFold(
  summary: string,
  label: string,
  head: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const headCells = head
    .map(
      (cell, index) => `<th scope="col"${index === 0 ? "" : ' class="r"'}>${escapeHtml(cell)}</th>`,
    )
    .join("");
  const body = rows
    .map(
      (cells) =>
        `<tr>${cells
          .map((cell, index) =>
            index === 0
              ? `<th scope="row">${escapeHtml(cell)}</th>`
              : `<td class="r">${escapeHtml(cell)}</td>`,
          )
          .join("")}</tr>`,
    )
    .join("\n");
  return fold(
    summary,
    `<div class="table-region" tabindex="0" role="region" aria-label="${escapeHtml(label)}"><table><thead><tr>${headCells}</tr></thead><tbody>
${body}
</tbody></table></div>`,
  );
}

/** A reading short enough for an axis or a tip, exact to three significant digits. */
function reading(value: number): string {
  return String(Number(value.toPrecision(Math.abs(value) >= 1000 ? 6 : 3)));
}

const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** A gridline's value short enough for the axis's left margin, such as "100K". */
function tick(value: number): string {
  return Math.abs(value) >= 1000 ? COMPACT.format(value) : reading(value);
}

/** A time on the axis as its UTC day, such as "Nov 23". */
function timeReading(ms: number): string {
  return dayLabel(new Date(ms).toISOString().slice(0, 10));
}

/**
 * A builder chart: bars side by side per category, lines, or points, on a
 * category, number, or time axis, with a legend when it has more than one
 * series and a folded table of its numbers. A null reading draws nothing.
 */
export function plot(figure: PlotFigure): string {
  const width = 860;
  const height = 260;
  const left = 48;
  const right = 16;
  const top = 8;
  const bottom = 28;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const split = figure.series.length > 1;
  const color = (index: number): string => `var(--series-${String(index + 1)})`;
  const yName = figure.yLabel ?? "";
  const readings = figure.series.flatMap((series) =>
    series.points.flatMap((point) => (point.y === null ? [] : [point.y])),
  );
  const scale = axis(
    Math.max(0, ...readings),
    readings.every((value) => Number.isInteger(value)),
  );
  const y = (value: number): number => top + plotHeight - (value / scale.max) * plotHeight;
  const parts: string[] = [];
  for (let value = 0; value <= scale.max + 1e-9; value += scale.step) {
    parts.push(gridline(left, width - right, y(value), value, tick));
  }
  const dot = (cx: number, cy: number, index: number, tip: readonly string[]): string =>
    `<g class="hit" data-tip="${escapeHtml(tip.join("\n"))}"><circle class="dot" cx="${coord(cx)}" cy="${coord(cy)}" r="4" fill="${color(index)}" stroke="var(--bg)" stroke-width="2"/></g>`;
  const path = (points: readonly { x: number; y: number | null }[], index: number): string => {
    let d = "";
    let pen = "M";
    for (const point of points) {
      if (point.y === null) {
        pen = "M";
        continue;
      }
      d += `${pen}${coord(point.x)},${coord(y(point.y))}`;
      pen = "L";
    }
    return d === ""
      ? ""
      : `<path d="${d}" fill="none" stroke="${color(index)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  };
  let table: string;

  if (figure.x.kind === "category") {
    const labels = figure.x.labels;
    const band = plotWidth / Math.max(1, labels.length);
    const center = (index: number): number => left + band * (index + 0.5);
    const valueAt = (series: number, index: number): number | null =>
      figure.series[series]?.points.find((point) => point.x === index)?.y ?? null;
    if (figure.mark === "bar") {
      const group = Math.min(band * 0.8, 40 * figure.series.length);
      const barWidth = group / Math.max(1, figure.series.length);
      labels.forEach((_, index) => {
        figure.series.forEach((_series, at) => {
          const value = valueAt(at, index);
          if (value === null || value <= 0) return;
          const x = center(index) - group / 2 + barWidth * at;
          // A 2px gap keeps neighbouring bars apart without leaning on their colors.
          parts.push(
            `<rect class="bar" x="${coord(x + 1)}" y="${coord(y(value))}" width="${coord(Math.max(1, barWidth - 2))}" height="${coord(top + plotHeight - y(value))}" rx="2" fill="${color(at)}"/>`,
          );
        });
      });
    } else {
      figure.series.forEach((series, at) => {
        if (figure.mark === "line") {
          parts.push(
            path(
              series.points.map((point) => ({ x: center(point.x), y: point.y })),
              at,
            ),
          );
        }
        for (const point of series.points) {
          if (point.y !== null) {
            parts.push(
              `<circle cx="${coord(center(point.x))}" cy="${coord(y(point.y))}" r="${figure.mark === "point" ? "4" : "2"}" fill="${color(at)}"/>`,
            );
          }
        }
      });
    }
    const shown = labelIndexes(
      labels.length,
      plotWidth,
      Math.max(56, 8 * Math.max(0, ...labels.map((label) => label.length))),
    );
    labels.forEach((label, index) => {
      if (shown.has(index)) {
        parts.push(
          `<text x="${coord(center(index))}" y="${String(height - 8)}" text-anchor="middle">${escapeHtml(label)}</text>`,
        );
      }
    });
    const rowsOf = (index: number): string[] =>
      figure.series.map((series, at) => {
        const value = valueAt(at, index);
        return `${split ? series.name : yName} ${value === null ? "no reading" : reading(value)}`;
      });
    labels.forEach((label, index) => {
      parts.push(
        hit({ x: left + band * index, y: top, width: band, height: plotHeight }, [
          label,
          ...rowsOf(index),
        ]),
      );
    });
    table = tableFold(
      "Show as a table",
      figure.title,
      [figure.xLabel ?? "", ...(split ? figure.series.map((series) => series.name) : [yName])],
      labels.map((label, index) => [
        label,
        ...figure.series.map((_, at) => {
          const value = valueAt(at, index);
          return value === null ? "" : reading(value);
        }),
      ]),
    );
  } else {
    const { min, max } = figure.x;
    const time = figure.x.kind === "time";
    // One value alone sits in the middle of a span around it.
    const pad = max > min ? 0 : time ? DAY_MS : 1;
    const from = min - pad;
    const span = max + pad - from;
    const x = (value: number): number => left + ((value - from) / span) * plotWidth;
    const format = time ? timeReading : reading;
    for (let step = 0; step <= 4; step++) {
      const value = from + (span * step) / 4;
      parts.push(
        `<text x="${coord(x(value))}" y="${String(height - 8)}" text-anchor="${step === 0 ? "start" : step === 4 ? "end" : "middle"}">${escapeHtml(time ? timeReading(value) : tick(value))}</text>`,
      );
    }
    const xName = figure.xLabel ?? "";
    figure.series.forEach((series, at) => {
      const points = [...series.points].sort((a, b) => a.x - b.x);
      if (figure.mark === "line") {
        parts.push(
          path(
            points.map((point) => ({ x: x(point.x), y: point.y })),
            at,
          ),
        );
      }
      for (const point of points) {
        if (point.y === null) continue;
        parts.push(
          dot(x(point.x), y(point.y), at, [
            ...(split ? [series.name] : []),
            `${xName} ${format(point.x)}`,
            `${yName} ${reading(point.y)}`,
          ]),
        );
      }
    });
    const rows = figure.series
      .flatMap((series) =>
        series.points.flatMap((point) =>
          point.y === null ? [] : [{ series: series.name, x: point.x, y: point.y }],
        ),
      )
      .sort((a, b) => a.x - b.x);
    table = tableFold(
      "Show as a table",
      figure.title,
      [xName, yName, ...(split ? ["Series"] : [])],
      rows.map((row) => [
        time ? new Date(row.x).toISOString().slice(0, 16).replace("T", " ") : reading(row.x),
        reading(row.y),
        ...(split ? [row.series] : []),
      ]),
    );
  }

  const key = split
    ? `<ul class="legend">${figure.series
        .map(
          (series, at) =>
            `<li><span class="key" style="background:${color(at)}"></span>${escapeHtml(series.name)}</li>`,
        )
        .join("")}</ul>`
    : "";
  return `<h3>${escapeHtml(figure.title)}</h3><p class="hint">${escapeHtml(figure.caption)}</p>${key}<div class="chart plot" tabindex="0" role="region" aria-label="${escapeHtml(figure.title)}"><svg viewBox="0 0 ${String(width)} ${String(height)}" role="img" aria-label="${escapeHtml(`${figure.title}. ${figure.caption}`)}">${parts.join("")}</svg></div>${table}`;
}
