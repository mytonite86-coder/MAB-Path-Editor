import { identifyInspectionDialect, phoenixSource } from './geometryInspection.ts';
import { displayNumber, translate, type Language } from './localization.ts';
import type { EducationalOptions, EducationalResult } from './educationalChecks.ts';

export type CheckerUnit = 'mm' | 'in';
export type Intent = 'closed' | 'rip';
export type ContourInput = {
  start: number; intent: Intent; boundary?: readonly [number, number]; pierce: boolean; off?: number;
};

export function decimal(text: string) {
  const normalized = text.trim().replace(',', '.');
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized) && Number.isFinite(Number(normalized))
    ? Number(normalized) : undefined;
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

/** Parsed program declarations, not physical readings or independently verified chart limits.
 * See Hypertherm EDGE Connect Programmer Reference 809550 rev 6.1, pp 35–49,
 * and Phoenix V9 806420 rev 9, pp 95–104. Unrecognized values stay as codes.
 */
export function readPhoenixSetup(lines: readonly string[]) {
  if (identifyInspectionDialect(lines) !== 'phoenix') return undefined;
  const prepared = phoenixSource(lines);
  if (prepared.malformed !== undefined) return undefined;
  const declarations: { line: number; variable: number; value: number; unit?: CheckerUnit }[] = [];
  const kerfs: { line: number; value: number; unit: CheckerUnit }[] = [];
  const feeds: { line: number; value: number; unit: CheckerUnit }[] = [];
  let unit: CheckerUnit | undefined;
  for (const [index, source] of prepared.lines.entries()) {
    const code = source.trim().toUpperCase();
    if (code === 'G20') unit = 'in';
    if (code === 'G21') unit = 'mm';
    const variable = /^G59\s*V(\d+)\s*F([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/.exec(code);
    const numeric = /^G43\s*X([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/.exec(code);
    const feed = /^F([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/.exec(code);
    if (variable) declarations.push({ line: index + 1, variable: Number(variable[1]), value: Number(variable[2]), unit });
    if (numeric && unit) kerfs.push({ line: index + 1, value: Number(numeric[1]), unit });
    if (feed && unit) feeds.push({ line: index + 1, value: Number(feed[1]), unit });
  }
  const thicknessCodes = declarations.filter(x => x.variable === 507 || x.variable === 517);
  const code = thicknessCodes[0]?.value, units = thicknessCodes[0]?.unit;
  const inch: Record<number, number> = { 38: 1, 44: 2 };
  const metric: Record<number, number> = { 38: 25, 44: 50 };
  const value = code !== undefined && units && thicknessCodes.every(x => x.value === code && x.unit === units)
    ? (units === 'in' ? inch : metric)[code] : undefined;
  const labels: Record<number, string> = {
    502: 'Plasma 1 torch type code', 503: 'Plasma 1 material code', 504: 'Plasma 1 current (A)',
    505: 'Plasma 1 gas code', 507: 'Plasma 1 thickness code', 512: 'Plasma 2 torch type code',
    513: 'Plasma 2 material code', 514: 'Plasma 2 current (A)', 515: 'Plasma 2 gas code', 517: 'Plasma 2 thickness code',
    600: 'Plasma 1 arc voltage', 601: 'Plasma 1 pierce time (s)', 602: 'Plasma 1 pierce height (%)',
    603: 'Plasma 1 cut height', 604: 'Plasma 1 transfer height (%)',
    625: 'Plasma 2 arc voltage', 626: 'Plasma 2 pierce time (s)', 627: 'Plasma 2 pierce height (%)',
    628: 'Plasma 2 cut height', 629: 'Plasma 2 transfer height (%)',
  };
  return { thickness: value !== undefined && units ? { value, unit: units } : undefined,
    declarations: declarations.map(x => ({ ...x, label: labels[x.variable] ?? 'Process variable V' + x.variable })),
    kerfs, feeds };
}

export function warningLines(results: readonly EducationalResult[]) {
  return new Set(results.filter(result => result.status === 'FLAG').flatMap(result =>
    result.sourceLines.map(line => line - 1)));
}

export function formatFinding(result: EducationalResult, unit: CheckerUnit, language: Language = 'en') {
  const t = (message: string) => translate(language, message);
  const format = (value: number, kind: 'mm' | 'deg' | 'ratio' | 'line') =>
    displayNumber(language, kind === 'mm' && unit === 'in' ? value / 25.4 : value);
  const measurement = result.measured;
  const threshold = result.threshold;
  const label = (kind: 'mm' | 'deg' | 'ratio' | 'line') =>
    ({ mm: unit, deg: '°', ratio: t('ratio'), line: t('line') })[kind];
  const measured = measurement ? t('Measured') + ' ' + format(measurement.value, measurement.unit)
    + (measurement.uncertainty > 0 ? ' ± ' + format(measurement.uncertainty, measurement.unit) : '')
    + ' ' + label(measurement.unit) : undefined;
  const limits = threshold ? [
    threshold.min === undefined ? undefined : t('minimum') + ' ' + format(threshold.min, threshold.unit),
    threshold.max === undefined ? undefined : t('maximum') + ' ' + format(threshold.max, threshold.unit),
  ].filter(Boolean).join(', ') : '';
  return [measured, threshold && limits ? t('Threshold') + ' ' + limits + ' ' + label(threshold.unit) : undefined]
    .filter(Boolean).join(' · ');
}

