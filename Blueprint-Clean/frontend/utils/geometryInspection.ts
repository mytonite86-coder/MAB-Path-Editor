import { executableCode, PROGRAM_WORD } from './toolpathWords.ts';
import { inspectContours, type CutPath, type Move, type Point } from './inspectionGeometry.ts';

const MM_PER_INCH = 25.4;
const TURN = 2 * Math.PI;
const MAX_COORDINATE_MM = 1e9;

export type InspectionOptions = {
  /** Source lines are zero-based. Supply intent only when it is independently known. */
  contourIntent?: Readonly<Partial<Record<number, 'closed' | 'rip'>>>;
  /** Optional independently known program start in the same frame as absolute XY. */
  initialPositionMm?: Point;
  /** Auto recognizes the existing calibrated G70/G91/M86 profile. */
  dialect?: 'auto' | 'planar' | 'messer';
};

export type InspectionIssue = { sourceLine: number; reason: string; scope: 'program' | 'rapid' };

function hasBalancedComments(line: string) {
  let depth = 0;
  for (const character of line) {
    if (character === ';' && depth === 0) break;
    if (character === '(') depth += 1;
    if (character === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

function parseWords(executable: string) {
  const words = new Map<string, number[]>();
  for (const word of executable.matchAll(PROGRAM_WORD)) {
    const letter = word[1].toUpperCase();
    const value = Number(word[2]);
    const values = words.get(letter) ?? [];
    values.push(value);
    words.set(letter, values);
  }
  return words;
}

export function identifyInspectionDialect(lines: readonly string[]): 'planar' | 'messer' {
  const header = lines.map(line => executableCode(line).trim().toUpperCase()).filter(code => code && code !== '%').slice(0, 3);
  return header.join(' ') === 'G70 G91 M86' ? 'messer' : 'planar';
}

function arcMove(
  start: Point, end: Point, center: Point, clockwise: boolean, sourceLine: number, radiusAllowance = 0,
): Move | undefined {
  const radius = Math.hypot(start.x - center.x, start.y - center.y);
  const endRadius = Math.hypot(end.x - center.x, end.y - center.y);
  const roundoff = Number.EPSILON * 64 * Math.max(
    1, Math.abs(start.x), Math.abs(start.y), Math.abs(end.x), Math.abs(end.y),
    Math.abs(center.x), Math.abs(center.y), radius,
  );
  const mismatch = Math.abs(radius - endRadius);
  if (!Number.isFinite(radius) || radius <= Math.max(roundoff, radiusAllowance) || endRadius <= roundoff || mismatch > roundoff + radiusAllowance) {
    return undefined;
  }
  const angle = Math.atan2(start.y - center.y, start.x - center.x);
  const endAngle = Math.atan2(end.y - center.y, end.x - center.x);
  const angleDelta = clockwise ? angle - endAngle : endAngle - angle;
  const fullCircle = start.x === end.x && start.y === end.y;
  const magnitude = fullCircle ? TURN : angleDelta < 0 ? angleDelta + TURN : angleDelta;
  if (magnitude === 0) return undefined;
  return {
    start, end, sourceLine, lengthMm: radius * magnitude,
    arc: { center, radius, angle, sweep: clockwise ? -magnitude : magnitude, roundoff: roundoff + Math.max(mismatch, radiusAllowance) },
  };
}

/** Inspect programmed planar XY coordinates. Distances describe the commanded path. */
export function inspectToolpath(lines: readonly string[], options: InspectionOptions = {}) {
  const dialect = options.dialect === 'auto' ? identifyInspectionDialect(lines) : options.dialect ?? 'planar';
  const messer = dialect === 'messer';
  // The existing HPR/G70 fixture has inch cut vectors rounded to four decimal places.
  // Bound possible radius disagreement from independent XY and IJ rounding.
  // This is a geometric approximation bound, not a controller acceptance or cut tolerance.
  const roundedHpr = messer && identifyInspectionDialect(lines) === 'messer' && lines.some(line => /\(SETTING HPR TO CUT\)/i.test(line));
  const radiusAllowance = roundedHpr ? 3 * Math.SQRT2 * 0.00005 * MM_PER_INCH : 0;
  const paths: CutPath[] = [];
  const moves: (Move & { rapid: boolean; feedMmPerMin?: number })[] = [];
  const issues: InspectionIssue[] = [];
  let path: Move[] = [];
  let x = options.initialPositionMm?.x;
  let y = options.initialPositionMm?.y;
  let scale: number | undefined;
  let relative: boolean | undefined;
  let centerAbsolute = false;
  let mode: number | undefined;
  let ended = false;
  let cutting = false;
  let compensated = false;
  let feedMmPerMin: number | undefined;
  let feedModeKnown = messer;

  function finishPath() {
    if (!path.length) return;
    paths.push({ moves: path, intent: options.contourIntent?.[path[0].sourceLine] });
    path = [];
  }

  for (const [sourceLine, line] of lines.entries()) {
    if (!hasBalancedComments(line)) {
      issues.push({ sourceLine, reason: 'Unbalanced program comment.', scope: 'program' });
      break;
    }
    const code = executableCode(line).trim();
    if (!code || code === '%') continue;
    const words = parseWords(code);
    const g = words.get('G') ?? [];
    const m = words.get('M') ?? [];
    const value = (letter: string) => words.get(letter)?.[0];
    const fail = (reason: string) => issues.push({ sourceLine, reason, scope: 'program' });
    const motions = g.filter(command => command >= 0 && command <= 3);
    const unitModes = g.filter(command => [20, 21, 70].includes(command));
    const positions = g.filter(command => [90, 91].includes(command));
    const centers = g.filter(command => [90.1, 91.1].includes(command));
    const axes = words.has('X') || words.has('Y');
    const arcWords = words.has('I') || words.has('J');
    const permittedG = messer ? [0, 1, 2, 3, 4, 17, 40, 41, 70, 91, 91.1] :
      [0, 1, 2, 3, 17, 20, 21, 40, 90, 91, 90.1, 91.1, 94];
    const permittedM = messer ? [20, 21, 30, 86] : [2, 30];

    if (
      ended || /[()]/.test(code) || code.replace(PROGRAM_WORD, '').trim() ||
      [...words].some(([letter, values]) =>
        !(messer ? 'GMFXYIJNK' : 'GMFXYIJN').includes(letter) ||
        values.some(number => !Number.isFinite(number)) ||
        (letter !== 'G' && values.length !== 1)) ||
      g.some(command => !permittedG.includes(command)) ||
      m.some(command => !permittedM.includes(command)) ||
      (m.includes(86) && (moves.length > 0 || cutting)) ||
      [motions, unitModes, positions, centers].some(group => group.length > 1) ||
      (m.length > 0 && (axes || arcWords || g.length > 0)) ||
      (g.includes(4) && (axes || arcWords || motions.length > 0)) ||
      (words.has('K') && !g.includes(41)) ||
      (g.includes(40) && g.includes(41))
    ) {
      fail('Unsupported or ambiguous command. Subsequent geometry depends on unverified state.');
      break;
    }

    if (unitModes.length) {
      // A feed inherited across a unit-mode change is not assumed valid.
      const nextScale = unitModes[0] === 21 ? 1 : MM_PER_INCH;
      if (nextScale !== scale) feedMmPerMin = undefined;
      scale = nextScale;
    }
    if (g.includes(94)) feedModeKnown = true;
    if (words.has('F') && !g.includes(4)) {
      const feed = value('F');
      feedMmPerMin = feedModeKnown && scale !== undefined && feed !== undefined && feed > 0 ? feed * scale : undefined;
    }
    if (positions.length) relative = positions[0] === 91;
    if (centers.length) centerAbsolute = centers[0] === 90.1;
    if (motions.length) mode = motions[0];
    if (g.includes(41)) compensated = true;
    if (m[0] === 21 || m[0] === 20) {
      if (cutting === (m[0] === 21)) {
        fail('Unmatched Messer cutting boundary.');
        break;
      }
      finishPath();
      cutting = m[0] === 21;
    }
    if (m[0] === 2 || m[0] === 30) {
      ended = true;
      if (cutting) fail('Program ended while a cutting boundary was open.');
      continue;
    }
    if (!axes && !arcWords) continue;
    if (scale === undefined || relative === undefined || mode === undefined) {
      fail('Units, endpoint mode or motion mode are missing.');
      break;
    }
    if ((arcWords && mode < 2) || (mode >= 2 && !arcWords) || (messer && cutting && mode === 0)) {
      fail('Unsupported motion geometry or cutting boundary.');
      break;
    }

    // The Messer subset uses only displacement vectors, so a local translation
    // has no effect on distances, containment or inter-part spacing.
    if (messer && relative && moves.length === 0 && x === undefined && y === undefined) {
      x = 0;
      y = 0;
    }
    const start = x === undefined || y === undefined ? undefined : { x, y };
    const axis = (current: number | undefined, word: number | undefined) => {
      if (word === undefined) return current;
      const distance = word * scale!;
      return relative ? (current === undefined ? undefined : current + distance) : distance;
    };
    x = axis(x, value('X'));
    y = axis(y, value('Y'));
    const end = x === undefined || y === undefined ? undefined : { x, y };
    if (mode === 0) finishPath();
    if (!start || !end) {
      if (mode === 0 && !relative && (!start || !end)) {
        issues.push({
          sourceLine, reason: 'Initial rapid distance is unknown until both coordinates are established.',
          scope: 'rapid',
        });
        continue;
      }
      fail('Motion depends on an unknown or invalid start or endpoint.');
      break;
    }
    if ([start.x, start.y, end.x, end.y].some(coordinate => Math.abs(coordinate) > MAX_COORDINATE_MM || !Number.isFinite(coordinate))) {
      fail('Coordinates exceed the numerical range of planar inspection.');
      break;
    }

    let move: Move | undefined;
    if (mode < 2) {
      move = { start, end, sourceLine, lengthMm: Math.hypot(end.x - start.x, end.y - start.y) };
    } else if (!centerAbsolute || (words.has('I') && words.has('J'))) {
      const i = (value('I') ?? 0) * scale;
      const j = (value('J') ?? 0) * scale;
      const center = centerAbsolute ? { x: i, y: j } : { x: start.x + i, y: start.y + j };
      if (Math.abs(center.x) <= MAX_COORDINATE_MM && Math.abs(center.y) <= MAX_COORDINATE_MM) {
        move = arcMove(start, end, center, mode === 2, sourceLine, radiusAllowance);
      }
    }
    if (!move || !Number.isFinite(move.lengthMm)) {
      fail('Arc center or radius is unverified, or motion distance is outside the numeric range.');
      break;
    }
    moves.push({ ...move, rapid: mode === 0, feedMmPerMin: mode === 0 ? undefined : feedMmPerMin });
    if (mode !== 0 && (!messer || cutting) && move.lengthMm > 0) path.push(move);
  }

  const geometryIncomplete = issues.some(issue => issue.scope === 'program');
  if (cutting && !geometryIncomplete) {
    issues.push({ sourceLine: lines.length - 1, reason: 'Messer cutting boundary did not close.', scope: 'program' });
  }
  const complete = !geometryIncomplete && !cutting;
  if (complete) finishPath();
  const results = inspectContours(paths, complete);

  return {
    status: !complete || !paths.length || results.spacingStatus === 'UNVERIFIABLE'
      ? 'UNVERIFIABLE' as const : 'MEASURED' as const,
    units: 'mm' as const,
    dialect,
    reference: compensated ? 'programmed-with-controller-compensation' as const : 'programmed' as const,
    moves,
    issues,
    ...results,
  };
}

