// Tick marks for the rulers along the page area. Distances are measured from the top-left corner
// of the page as displayed, so a rotated page reads from the corner the reader sees.

export interface RulerTick {
  /** Pixels from the start of the ruler. */
  position: number;
  /** Units from the page edge. */
  value: number;
  /** Labelled ticks; the others are shorter marks between them. */
  major: boolean;
}

/** The most ticks one ruler draws, however far it is zoomed out. */
export const MAX_TICKS = 600;

/** Whether `value` is a finite number above zero. */
function isPositive(value: number) {
  return Number.isFinite(value) && value > 0;
}

/** The smallest 1, 2 or 5 times a power of ten whose ticks are at least `minGap` pixels apart. */
export function niceInterval(pixelsPerUnit: number, minGap = 60) {
  if (!isPositive(pixelsPerUnit)) return 1;
  const raw = minGap / pixelsPerUnit;
  const power = 10 ** Math.floor(Math.log10(raw));
  for (const step of [1, 2, 5, 10]) if (step * power >= raw) return step * power;
  return 10 * power;
}

/**
 * Ticks for a ruler `length` pixels long, with the page edge at `origin` pixels from the ruler's
 * start. Labelled ticks follow `niceInterval`; shorter ticks divide each interval when they are at
 * least 6 pixels apart.
 */
export function rulerTicks(length: number, origin: number, pixelsPerUnit: number): RulerTick[] {
  const usable = isPositive(length) && isPositive(pixelsPerUnit) && Number.isFinite(origin);
  if (!usable) return [];
  const interval = niceInterval(pixelsPerUnit);
  const mantissa = Math.round(interval / 10 ** Math.floor(Math.log10(interval)));
  const divisions = mantissa === 2 ? 4 : 5;
  const minor = interval / divisions;
  const step = minor * pixelsPerUnit >= 6 ? minor : interval;
  const perMajor = Math.round(interval / step);
  const first = Math.ceil(-origin / pixelsPerUnit / step);
  const last = Math.floor((length - origin) / pixelsPerUnit / step);
  const ticks: RulerTick[] = [];
  for (let index = first; index <= last && ticks.length < MAX_TICKS; index++) {
    const value = index * step;
    ticks.push({
      position: origin + value * pixelsPerUnit,
      value,
      major: index % perMajor === 0,
    });
  }
  return ticks;
}

/** A tick's label: whole numbers when they are, otherwise up to three decimals, never "-0". */
export function tickLabel(value: number) {
  const rounded = Math.round(value * 1000) / 1000;
  if (Object.is(rounded, -0) || rounded === 0) return "0";
  return String(rounded);
}
