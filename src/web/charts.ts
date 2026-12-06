import { escapeHtml, fold } from "./html.js";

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
  return `<line x1="${String(left)}" x2="${String(width)}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${value === 0 ? "var(--axis)" : "var(--grid)"}"/><text x="${String(left - 8)}" y="${(y + 4).toFixed(1)}" text-anchor="end">${escapeHtml(format(Number(value.toFixed(2))))}</text>`;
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
  return `<g class="hit" data-tip="${escapeHtml(tip.join("\n"))}"><rect x="${rect.x.toFixed(1)}" y="${rect.y.toFixed(1)}" width="${rect.width.toFixed(1)}" height="${rect.height.toFixed(1)}"/>${mark}</g>`;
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
          `<rect x="${x}" y="${(y + 1).toFixed(1)}" width="${barWidth}" height="${Math.max(1, barHeight - 1).toFixed(1)}" rx="2" fill="${series.hatch === true ? `url(#${escapeHtml(hatchId)})` : series.color}"/>`,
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
      x: barX(index).toFixed(1),
      width: barWidth.toFixed(1),
    })),
  ];
  options.labels.forEach((label, index) => {
    if (!shown.has(index)) return;
    const last = index === count - 1 && count > 1;
    const x = barX(index);
    wide.push(
      `<text x="${(last ? x + barWidth : x + barWidth / 2).toFixed(1)}" y="${String(height - 6)}" text-anchor="${last ? "end" : "middle"}">${escapeHtml(label)}</text>`,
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
      const y = (top + plotHeight - (value / scale.max) * plotHeight).toFixed(1);
      return `<line x1="0" x2="100%" y1="${y}" y2="${y}" stroke="${value === 0 ? "var(--axis)" : "var(--grid)"}"/><text x="-8" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end">${escapeHtml(tick(Number(value.toFixed(2))))}</text>`;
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
      `<g class="hit" data-tip="${escapeHtml(tip(label, index).join("\n"))}"><rect x="${pct(share * index)}" y="${top.toFixed(1)}" width="${pct(share)}" height="${plotHeight.toFixed(1)}"/></g>`,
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
    path += `${pen}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
    pen = "L";
    // A reading with no reading on either side has no line segment, so it needs a mark of its own.
    if (
      (options.values[index - 1] ?? null) === null &&
      (options.values[index + 1] ?? null) === null
    ) {
      dots.push(
        `<circle cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="3" fill="${options.color}"/>`,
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
          : `<circle class="pt" cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="4" fill="${options.color}"/>`,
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
