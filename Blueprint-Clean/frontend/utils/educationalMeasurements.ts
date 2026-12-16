import type { Move, Point } from './inspectionGeometry.ts';

export type Length = Readonly<{ value: number; unit: 'mm' | 'in'; uncertainty?: number }>;
export type Measurement = { value: number; uncertainty: number; unit: 'mm' | 'deg' | 'ratio' | 'line' };
export type Threshold = {
  min?: number;
  max?: number;
  minRange?: readonly [number, number];
  maxRange?: readonly [number, number];
  unit: Measurement['unit'];
};
export type CheckStatus = 'PASS' | 'FLAG' | 'UNVERIFIABLE';

export function length(value: Length | undefined, signed = false): Measurement | undefined {
  if (!value || (value.unit !== 'mm' && value.unit !== 'in')) return undefined;
  const scale = value.unit === 'in' ? 25.4 : 1;
  const mm = value.value * scale;
  const uncertainty = (value.uncertainty ?? 0) * scale;
  if (!Number.isFinite(mm) || !Number.isFinite(uncertainty) || uncertainty < 0 || (!signed && mm < 0)) {
    return undefined;
  }
  return { value: mm, uncertainty, unit: 'mm' };
}

export function compare(measured: Measurement | undefined, limit: Threshold | undefined): CheckStatus {
  if (!measured || !limit || measured.unit !== limit.unit ||
      (limit.min === undefined && limit.max === undefined) ||
      (limit.min !== undefined && limit.max !== undefined && limit.min > limit.max)) return 'UNVERIFIABLE';
  const low = measured.value - measured.uncertainty;
  const high = measured.value + measured.uncertainty;
  const min = limit.minRange ?? [limit.min ?? -Infinity, limit.min ?? -Infinity];
  const max = limit.maxRange ?? [limit.max ?? Infinity, limit.max ?? Infinity];
  if (low >= min[1] && high <= max[0]) return 'PASS';
  if (high < min[0] || low > max[1]) return 'FLAG';
  return 'UNVERIFIABLE';
}

export function mm(value: number, uncertainty = 0): Measurement {
  return { value, uncertainty, unit: 'mm' };
}

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function tangent(move: Move, atEnd: boolean): Point {
  if (!move.arc) return { x: move.end.x - move.start.x, y: move.end.y - move.start.y };
  const angle = move.arc.angle + (atEnd ? move.arc.sweep : 0);
  const direction = Math.sign(move.arc.sweep);
  return { x: -Math.sin(angle) * direction, y: Math.cos(angle) * direction };
}

export function leadJoinAngle(lead: Move, boundary: Move) {
  const before = tangent(lead, true);
  const after = tangent(boundary, false);
  const cross = before.x * after.y - before.y * after.x;
  const dot = before.x * after.x + before.y * after.y;
  return Math.atan2(Math.abs(cross), dot) * 180 / Math.PI;
}

export function pathLength(path: readonly Move[]) {
  return path.reduce((sum, move) => sum + move.lengthMm, 0);
}

/** Signed programmed travel between contour closure and confirmed torch-off. */
export function signedOverburn(
  run: readonly Move[], first: number, last: number, off: number, roundoff: number,
): number | undefined {
  if (off < first - 1) return undefined;
  if (off === last) return 0;
  if (off <= last) return -pathLength(run.slice(off + 1, last + 1));

  const boundary = run.slice(first, last + 1);
  const overrun = run.slice(last + 1, off + 1);
  for (const [index, move] of overrun.entries()) {
    const original = boundary[index % boundary.length];
    if (distance(move.start, original.start) > roundoff ||
        move.lengthMm > original.lengthMm + roundoff) return undefined;

    const isPartial = move.lengthMm < original.lengthMm - roundoff;
    if (move.arc && original.arc) {
      if (distance(move.arc.center, original.arc.center) > roundoff ||
          Math.abs(move.arc.radius - original.arc.radius) > roundoff ||
          Math.sign(move.arc.sweep) !== Math.sign(original.arc.sweep)) return undefined;
    } else if (!move.arc && !original.arc) {
      const fraction = move.lengthMm / original.lengthMm;
      const expected = {
        x: original.start.x + fraction * (original.end.x - original.start.x),
        y: original.start.y + fraction * (original.end.y - original.start.y),
      };
      if (distance(move.end, expected) > roundoff) return undefined;
    } else {
      return undefined;
    }

    if (isPartial && index !== overrun.length - 1) return undefined;
    if (!isPartial && distance(move.end, original.end) > roundoff) return undefined;
  }
  return pathLength(overrun);
}

export function circularDiameter(moves: readonly Move[], roundoff: number): Measurement | undefined {
  const arc = moves[0]?.arc;
  if (!arc) return undefined;
  let sweep = 0;
  for (const move of moves) {
    const next = move.arc;
    if (!next || distance(arc.center, next.center) > roundoff ||
        Math.abs(arc.radius - next.radius) > roundoff ||
        Math.sign(arc.sweep) !== Math.sign(next.sweep)) return undefined;
    sweep += next.sweep;
  }
  return Math.abs(Math.abs(sweep) - 2 * Math.PI) * arc.radius <= roundoff
    ? mm(2 * arc.radius, 2 * roundoff) : undefined;
}
