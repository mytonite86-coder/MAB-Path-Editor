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
  /** Auto recognizes verified G70/G91/M86 and Phoenix M07/M08 program families. */
  dialect?: 'auto' | 'planar' | 'messer' | 'phoenix';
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

type Dialect = 'planar' | 'messer' | 'phoenix';

/** Preserve physical source indices and inspect only the full EIA section of a known Nester container. */
export function phoenixSource(lines: readonly string[]) {
  let start = 0, end = lines.length;
  const header = lines.findIndex(line => line.trim() !== '');
  if (header >= 0 && lines[header].trim() === '*****Nester 0.2') {
    const starts = lines.map((line, index) => line.trim() === '****StartFullEIAText' ? index : -1).filter(i => i >= 0);
    const ends = lines.map((line, index) => line.trim() === '****EndFullEIAText' ? index : -1).filter(i => i >= 0);
    if (starts.length !== 1 || ends.length !== 1 || starts[0] >= ends[0]) return { lines, malformed: header };
    start = starts[0] + 1; end = ends[0];
  }
  let depth = 0, opener = -1, malformed: number | undefined;
  const output = lines.map((line, index) => {
    if (index < start || index >= end) return '';
    let code = '';
    for (const ch of line) {
      if (ch === ';' && !depth) break;
      if (ch === '(') { if (depth === 0) opener = index; depth++; code += ' '; }
      else if (ch === ')') { if (!depth) malformed ??= index; else depth--; code += ' '; }
      else code += depth ? ' ' : ch;
    }
    return code.trim();
  });
  if (depth) malformed ??= opener;
  return { lines: output, malformed };
}

export function identifyInspectionDialect(lines: readonly string[]): Dialect {
  const header = lines.map(line => executableCode(line).trim().toUpperCase()).filter(code => code && code !== '%').slice(0, 3);
  if (header.join(' ') === 'G70 G91 M86') return 'messer';
  const code = phoenixSource(lines).lines.map(line => line.trim().toUpperCase());
  if (code.some(line => /^G(?:20|21)$/.test(line)) &&
      code.some(line => /^G91$/.test(line)) &&
      code.some(line => /^M0?7$/.test(line)) && code.some(line => /^M0?8$/.test(line))) return 'phoenix';
  return 'planar';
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
  const phoenix = dialect === 'phoenix';
  const bounded = messer || phoenix;
  const prepared = phoenix ? phoenixSource(lines) : { lines, malformed: undefined };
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
  let feedModeKnown = bounded;
  let partScale = 1, rotation = 0;
  const rotate = (vx: number, vy: number): Point => {
    const quarter = ((rotation / 90) % 4 + 4) % 4;
    switch (quarter) {
      case 0: return { x: vx, y: vy };
      case 1: return { x: -vy, y: vx };
      case 2: return { x: -vx, y: -vy };
      case 3: return { x: vy, y: -vx };
      default: return { x: NaN, y: NaN };
    }
  };

  function finishPath() {
    if (!path.length) return;
    paths.push({ moves: path, intent: options.contourIntent?.[path[0].sourceLine] });
    path = [];
  }

  for (const [sourceLine, line] of prepared.lines.entries()) {
    if (sourceLine === prepared.malformed) {
      issues.push({ sourceLine, reason: 'Malformed Phoenix comment or Nester wrapper.', scope: 'program' });
      break;
    }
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
    if (ended) { fail('Unexpected executable data after program end.'); break; }
    const motions = g.filter(command => command >= 0 && command <= 3);
    const unitModes = g.filter(command => [20, 21, 70].includes(command));
    const positions = g.filter(command => [90, 91].includes(command));
    const centers = g.filter(command => [90.1, 91.1].includes(command));
    const axes = words.has('X') || words.has('Y');
    const arcWords = words.has('I') || words.has('J');
    // Phoenix geometry-free process settings observed in the uploaded programs.
    // Never interpret their X or F values as a motion/feed command.
    if (phoenix) {
      const only = (...letters: string[]) => [...words.keys()].every(letter => letters.includes(letter)) &&
        [...words.values()].every(values => values.length === 1 && values.every(Number.isFinite)) &&
        !code.replace(PROGRAM_WORD, '').trim();
      if (g[0] === 99 && g.length === 1 && m.length === 0) {
        const factor = value('X'), angle = value('Y');
        if (only('G', 'X', 'Y', 'I', 'J') && factor !== undefined && Number.isFinite(factor) && factor > 0 && factor <= 1000 &&
            angle !== undefined && angle % 90 === 0 && value('I') === 0 && value('J') === 0 && !moves.length && !cutting) {
          partScale = factor; rotation = angle; continue;
        }
        fail('Unverified Phoenix part scale, rotation or mirroring.'); break;
      }
      if (g[0] === 59 && g.length === 1 && m.length === 0 && only('G', 'V', 'F') &&
          Number.isInteger(value('V')) && value('V')! >= 500 && value('V')! <= 699 && value('F') !== undefined && !cutting) {
        continue;
      }
      if (g[0] === 43 && g.length === 1 && m.length === 0 && only('G', 'X') &&
          value('X') !== undefined && value('X')! >= 0 && !cutting) { continue; }
      if (m.length === 1 && g.length === 0 && [36, 37].includes(m[0]) && only('M', 'T') &&
          value('T') === 1 && !cutting) { continue; }
      if (m.length === 1 && g.length === 0 && [19, 50, 51].includes(m[0]) &&
          only('M') && (m[0] !== 19 || !cutting)) { continue; }
    }
    // Owner confirmed the exact HPR file's supplemental process switches do
    // not transform XY. They remain process-only, not evidence of actual arc state.
    if (roundedHpr && m.length === 1 && /^M(?:621|620|14|15)$/i.test(code) &&
        (m[0] === 14 ? cutting : !cutting)) continue;
    const permittedG = messer ? [0, 1, 2, 3, 4, 17, 40, 41, 70, 91, 91.1] :
      phoenix ? [0, 1, 2, 3, 17, 20, 21, 40, 41, 42, 90, 91] :
      [0, 1, 2, 3, 17, 20, 21, 40, 90, 91, 90.1, 91.1, 94];
    const permittedM = messer ? [20, 21, 30, 86] : phoenix ? [2, 7, 8, 30] : [2, 30];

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
      (g.filter(command => [40, 41, 42].includes(command)).length > 1)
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
    if (g.includes(41) || g.includes(42)) compensated = true;
    const on = messer ? 21 : 7, off = messer ? 20 : 8;
    if (bounded && (m[0] === on || m[0] === off)) {
      // Phoenix files can deliberately repeat Cut Off after the cut has ended.
      if (phoenix && m[0] === off && !cutting) continue;
      if (cutting === (m[0] === on)) {
        fail('Unmatched cutting boundary.');
        break;
      }
      finishPath();
      cutting = m[0] === on;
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
    if ((arcWords && mode < 2) || (mode >= 2 && !arcWords) || (bounded && cutting && mode === 0)) {
      fail('Unsupported motion geometry or cutting boundary.');
      break;
    }

    // The Messer subset uses only displacement vectors, so a local translation
    // has no effect on distances, containment or inter-part spacing.
    if (bounded && relative && moves.length === 0 && x === undefined && y === undefined) {
      x = 0;
      y = 0;
    }
    const start = x === undefined || y === undefined ? undefined : { x, y };
    const axis = (current: number | undefined, word: number | undefined) => {
      if (word === undefined) return current;
      const distance = word * scale!;
      return relative ? (current === undefined ? undefined : current + distance) : distance;
    };
    if (phoenix && (rotation !== 0 || partScale !== 1) && !relative) { fail('Absolute motion with transformed Phoenix part is unverified.'); break; }
    if (phoenix && relative && start) {
      const displacement = rotate((value('X') ?? 0) * scale * partScale, (value('Y') ?? 0) * scale * partScale);
      x = start.x + displacement.x; y = start.y + displacement.y;
    } else {
      x = axis(x, value('X'));
      y = axis(y, value('Y'));
    }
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
      const vector = rotate((value('I') ?? 0) * scale * partScale, (value('J') ?? 0) * scale * partScale);
      const i = vector.x, j = vector.y;
      const center = centerAbsolute ? { x: i, y: j } : { x: start.x + i, y: start.y + j };
      if (Math.abs(center.x) <= MAX_COORDINATE_MM && Math.abs(center.y) <= MAX_COORDINATE_MM) {
        // Actual Phoenix inch files contain 0.001-in rounded vectors; metric allowance remains unset.
        const allowance = phoenix && scale === MM_PER_INCH ? 3 * Math.SQRT2 * 0.0005 * scale * partScale : radiusAllowance;
        move = arcMove(start, end, center, mode === 2, sourceLine, allowance);
      }
    }
    if (!move || !Number.isFinite(move.lengthMm)) {
      fail('Arc center or radius is unverified, or motion distance is outside the numeric range.');
      break;
    }
    const roundingBoundMm = phoenix && scale === MM_PER_INCH && relative
      ? 3 * Math.SQRT2 * 0.0005 * scale * partScale : undefined;
    const boundedMove = { ...move, roundingBoundMm };
    moves.push({ ...boundedMove, rapid: mode === 0, feedMmPerMin: mode === 0 ? undefined : feedMmPerMin });
    if (mode !== 0 && (!bounded || cutting) && move.lengthMm > 0) path.push(boundedMove);
  }

  const geometryIncomplete = issues.some(issue => issue.scope === 'program');
  if (cutting && !geometryIncomplete) {
    issues.push({ sourceLine: lines.length - 1, reason: 'Cutting boundary did not close.', scope: 'program' });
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

