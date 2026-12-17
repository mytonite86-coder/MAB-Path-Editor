import { identifyInspectionDialect } from './geometryInspection.ts';
import type { EducationalOptions, EducationalResult } from './educationalChecks.ts';

export type CheckerUnit = 'mm' | 'in';
export type Intent = 'closed' | 'rip';
export type ContourInput = {
  start: number; intent: Intent; boundary?: readonly [number, number]; pierce: boolean; off?: number;
};

export function decimal(text: string) {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text.trim()) && Number.isFinite(Number(text))
    ? Number(text) : undefined;
}

export function sourceLine(text: string, count: number) {
  const value = decimal(text);
  return value !== undefined && Number.isSafeInteger(value) && value >= 1 && value <= count
    ? value - 1 : undefined;
}

export function contourOptions(rows: readonly ContourInput[]) {
  const intent: NonNullable<NonNullable<EducationalOptions['geometry']>['contourIntent']> =
    Object.fromEntries(rows.map(row => [row.start, row.intent]));
  const contours: NonNullable<EducationalOptions['contours']> = Object.fromEntries(rows.map(row => [
    row.start, {
      boundary: row.boundary, pierceAtRunStart: row.pierce ? true : undefined, torchOffAfterLine: row.off,
    },
  ]));
  return { intent, contours };
}

/**
 * Read explicit HPR setup annotations; a declared program setting is not a
 * manufacturer chart value or a measured kerf. Mixed settings stay unconfirmed.
 */
export function readHprSetup(lines: readonly string[]) {
  if (identifyInspectionDialect(lines) !== 'messer' || !lines.some(line => /\(SETTING HPR TO CUT\)/i.test(line))) return undefined;
  const settings = lines.flatMap(line => {
    const match = /^\s*\((\d+(?:\.\d+)?)\s*Amp\s+([A-Za-z0-9 /+-]+?)\s+(\d+(?:\.\d+)?)\s*(in|mm)\s+Thick\)\s*$/i.exec(line);
    if (!match) return [];
    const thickness = Number(match[3]), amps = Number(match[1]);
    if (!(thickness > 0 && amps > 0)) return [];
    return [{ amps, gas: match[2], thickness, unit: match[4].toLowerCase() as CheckerUnit }];
  });
  const first = settings[0];
  const uniform = !!first && settings.every(setting => JSON.stringify(setting) === JSON.stringify(first));
  return { settings: uniform ? first : undefined, mixed: settings.length > 0 && !uniform };
}

export function warningLines(results: readonly EducationalResult[]) {
  return new Set(results.filter(result => result.status === 'FLAG').flatMap(result =>
    result.sourceLines.map(line => line - 1)));
}

const readable = (value: number) => new Intl.NumberFormat('en-US', { maximumSignificantDigits: 5 }).format(value);

export function formatFinding(result: EducationalResult, unit: CheckerUnit) {
  const format = (value: number, kind: 'mm' | 'deg' | 'ratio' | 'line') =>
    readable(kind === 'mm' && unit === 'in' ? value / 25.4 : value);
  const measurement = result.measured;
  const threshold = result.threshold;
  const label = (kind: 'mm' | 'deg' | 'ratio' | 'line') =>
    ({ mm: unit, deg: '°', ratio: 'ratio', line: 'line' })[kind];
  const measured = measurement ? 'Measured ' + format(measurement.value, measurement.unit)
    + (measurement.uncertainty > 0 ? ' ± ' + format(measurement.uncertainty, measurement.unit) : '')
    + ' ' + label(measurement.unit) : undefined;
  const limits = threshold ? [
    threshold.min === undefined ? undefined : 'minimum ' + format(threshold.min, threshold.unit),
    threshold.max === undefined ? undefined : 'maximum ' + format(threshold.max, threshold.unit),
  ].filter(Boolean).join(', ') : '';
  return [measured, threshold && limits ? 'Threshold ' + limits + ' ' + label(threshold.unit) : undefined]
    .filter(Boolean).join(' · ');
}

