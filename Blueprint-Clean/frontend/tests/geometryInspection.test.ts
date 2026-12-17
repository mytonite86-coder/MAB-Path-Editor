import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { inspectToolpath } from '../utils/geometryInspection.ts';
import { inspectContours } from '../utils/inspectionGeometry.ts';

const program = (...lines: string[]) => ['G21 G90 G17', ...lines];
const inspect = (lines: readonly string[]) =>
  inspectToolpath(lines, { initialPositionMm: { x: 0, y: 0 } });
const square = (x: number, y: number, size: number) => [
  'G0 X' + x + ' Y' + y, 'G1 X' + (x + size), 'Y' + (y + size), 'X' + x, 'Y' + y,
];

function near(actual: number, expected: number, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, String(actual) + ' differs from ' + expected);
}

test('measures straight moves and separates rapid travel from explicit rip intent', () => {
  const lines = Object.freeze(program('G0 X3 Y4', 'G1 X6 Y8', 'G0 X9 Y12', 'G1 X12 Y16'));
  const result = inspectToolpath(lines, {
    initialPositionMm: { x: 0, y: 0 }, contourIntent: { 2: 'rip', 4: 'closed' },
  });
  assert.deepEqual(result.moves.map(move => [move.lengthMm, move.rapid]), [
    [5, true], [5, false], [5, true], [5, false],
  ]);
  assert.deepEqual(result.contours.map(contour => contour.closure), ['intentional-rip', 'incomplete']);
  assert.equal(result.contours[1].endpointGapMm, 5);
  assert.equal(result.contours[1].maxJoinGapMm, 0);
  assert.equal(inspect(lines).contours[0].closure, 'open-intent-unknown');
  assert.deepEqual(lines, program('G0 X3 Y4', 'G1 X6 Y8', 'G0 X9 Y12', 'G1 X12 Y16'));
});

test('reports a gap between supplied movements without manufacturing a connecting edge', () => {
  const result = inspectContours([{ moves: [
    { start: { x: 0, y: 0 }, end: { x: 1, y: 0 }, sourceLine: 2, lengthMm: 1 },
    { start: { x: 2, y: 0 }, end: { x: 0, y: 0 }, sourceLine: 3, lengthMm: 2 },
  ] }], true);
  assert.equal(result.contours[0].endpointGapMm, 0);
  assert.equal(result.contours[0].maxJoinGapMm, 1);
  assert.equal(result.contours[0].closure, 'discontinuous');
});

test('measures signed sweeps and identifies circular and irregular cutouts by containment', () => {
  const result = inspect(program(
    ...square(0, 0, 100),
    'G0 X20 Y20', 'G2 I5 J0',
    'G0 X50 Y50', 'G1 X64 Y50', 'X59 Y54', 'X63 Y59', 'X50 Y57', 'Y50',
    'G0 X120 Y0', 'G3 X130 Y0 I5 J0', 'G1 X120 Y0',
  ));
  assert.deepEqual(result.contours.map(({ closure, classification, partId }) => [closure, classification, partId]), [
    ['closed', 'external-profile', 2],
    ['closed', 'internal-cutout', 2],
    ['closed', 'internal-cutout', 2],
    ['closed', 'external-profile', 15],
  ]);
  near(result.contours[1].lengthMm, 10 * Math.PI);
  near(result.contours[3].lengthMm, 10 + 5 * Math.PI);
  assert.equal(result.moves.find(move => move.sourceLine === 7)?.arc?.sweep, -2 * Math.PI);
  assert.equal(result.moves.find(move => move.sourceLine === 15)?.arc?.sweep, Math.PI);
});

test('measures separation between actual boundary segments and reports curved distance uncertainty', () => {
  const straight = inspect(program(...square(0, 0, 10), ...square(14, 2, 10)));
  near(straight.spacing[0].distanceMm, 4);
  assert.deepEqual(straight.spacing[0].partIds, [2, 7]);

  const curved = inspect(program('G0 X5 Y0', 'G2 I-5', 'G0 X19 Y0', 'G3 I-5'));
  const gap = curved.spacing[0];
  near(gap.distanceMm, 4, gap.uncertaintyMm);
  assert.ok(gap.uncertaintyMm > 0 && gap.uncertaintyMm <= 0.021);
});

test('an island inside a cutout is a distinct part with spacing to the enclosing cutout', () => {
  const result = inspect(program(...square(0, 0, 30), ...square(5, 5, 20), ...square(8, 8, 4)));
  assert.deepEqual(result.contours.map(contour => contour.partId), [2, 2, 12]);
  near(result.spacing[0].distanceMm, 3);
});

test('normalizes inch and metric files, switches units mid-program and handles relative endpoints', () => {
  const inches = inspect(['G20 G90', ...square(0, 0, 1), ...square(1.5, 0, 1)]);
  const millimeters = inspect(program(...square(0, 0, 25.4), ...square(38.1, 0, 25.4)));
  near(inches.contours[0].lengthMm, millimeters.contours[0].lengthMm);
  near(inches.spacing[0].distanceMm, millimeters.spacing[0].distanceMm);
  const mixed = inspect(program('G0 X25.4 Y0', 'G20 G91 G1 X1', 'G21 Y25.4', 'X-25.4', 'Y-25.4'));
  near(mixed.contours[0].lengthMm, 101.6);
  assert.equal(mixed.contours[0].closure, 'closed');
});

test('keeps verified geometry when only the first placement rapid distance is unknown', () => {
  const result = inspectToolpath(program(...square(50, 50, 10)));
  assert.equal(result.status, 'MEASURED');
  assert.equal(result.issues[0].scope, 'rapid');
  assert.equal(result.contours[0].classification, 'external-profile');
  assert.equal(result.contours[0].lengthMm, 40);
});

test('accepts G70 and bounded M21/M20 cuts only in the Messer dialect', () => {
  const lines = ['%', 'G70', 'G91', 'M86', 'G0 X2 Y3', 'G41 K.07', 'M21',
    'G1 X1', 'Y1', 'X-1', 'Y-1', 'M20', 'G40', 'M30', '%'];
  const result = inspectToolpath(lines, { dialect: 'messer' });
  assert.equal(result.contours[0].classification, 'external-profile');
  near(result.contours[0].lengthMm, 101.6);
  assert.equal(result.reference, 'programmed-with-controller-compensation');
  assert.equal(inspectToolpath(lines).status, 'UNVERIFIABLE');
});

test('unsupported blocks and malformed arcs do not supply downstream results', () => {
  for (const unsupported of [
    'G18', 'G92 X0', 'G51', 'G1 Z-1', 'G1 X#1', 'G1 X1 X2', 'G90 G91',
    'G2 X5 Y0 R3', 'G2 X6 Y0 I1 J0', 'G1 X4 (unterminated', 'M98 P1000',
  ]) {
    const result = inspect(program('G0 X0 Y0', 'G1 X3', unsupported, ...square(10, 10, 5)));
    assert.equal(result.status, 'UNVERIFIABLE', unsupported);
    assert.equal(result.issues[0].sourceLine, 3, unsupported);
    assert.equal(result.moves.some(move => move.sourceLine > 2), false, unsupported);
    assert.deepEqual(result.spacing, []);
  }
  assert.equal(inspect(['G90', ...square(0, 0, 1)]).status, 'UNVERIFIABLE');
});

test('does not claim ownership or positive spacing for crossing, touching or self-crossing boundaries', () => {
  for (const lines of [
    program(...square(0, 0, 10), ...square(10, 0, 10)),
    program(...square(0, 0, 10), ...square(5, 5, 10)),
    program('G0 X0 Y0', 'G1 X10 Y10', 'X0 Y10', 'X10 Y0', 'X0 Y0'),
  ]) {
    const result = inspect(lines);
    assert.equal(result.contours.every(contour => contour.classification === 'UNVERIFIABLE'), true);
    assert.equal(result.spacingStatus, 'UNVERIFIABLE');
    assert.deepEqual(result.spacing, []);
  }
});


test('auto-recognizes actual HPR nest and retains rounded arcs and modal cut feed', () => {
  const lines = readFileSync(new URL('./fixtures/combined-nest.cnc.txt', import.meta.url), 'utf8').split(/\r?\n/);
  const original = lines.join('\n');
  const result = inspectToolpath(lines, { dialect: 'auto' });
  assert.equal(result.dialect, 'messer');
  assert.equal(result.issues.length, 0);
  assert.equal(result.contours.length, 3);
  assert.equal(result.moves.filter(move => !move.rapid).length, 69);
  assert.equal(result.moves.filter(move => move.rapid).length, 6);
  assert.ok(result.moves.filter(move => !move.rapid).every(move => move.feedMmPerMin === 190 * 25.4));
  assert.ok(result.moves.some(move => move.arc && move.arc.roundoff > 0.001));
  assert.equal(lines.join('\n'), original);

  const broken = lines.map((line, index) => index === 18 ? line.replace('I5.6686', 'I1') : line);
  const bad = inspectToolpath(broken, { dialect: 'auto' });
  assert.equal(bad.status, 'UNVERIFIABLE');
  assert.equal(bad.issues[0].sourceLine, 18);
  assert.ok(bad.moves.every(move => move.sourceLine < 18));
});

test('Phoenix process and torch commands are not mistaken for XY geometry or modal F', () => {
  const lines = ['M19', 'G20', 'G91', 'M36 T1', 'M37 T1',
    'G00 X2 Y3', 'G59 V504 F400', 'G59 V507 F38', 'G59 V600 F151',
    'G43 X0.148', 'G41', 'M07', 'F85', 'G01 X1', 'Y1', 'X-1', 'Y-1',
    'M08', 'G40', 'M08', 'M19', 'M02'];
  const r = inspectToolpath(lines, { dialect: 'auto' });
  assert.equal(r.dialect, 'phoenix');
  assert.equal(r.issues.length, 0);
  assert.equal(r.contours.length, 1);
  assert.equal(r.contours[0].classification, 'external-profile');
  near(r.contours[0].lengthMm, 101.6);
  assert.equal(r.moves.length, 5);
  assert.ok(r.moves.filter(move => !move.rapid).every(move => move.feedMmPerMin === 85 * 25.4));
  assert.equal(r.reference, 'programmed-with-controller-compensation');
});

test('Phoenix G99 scales relative vectors and rotates both endpoints and arc centers before motion', () => {
  const r = inspectToolpath(['G99 X0.25 Y270 I0 J0', 'G20', 'G91', 'M07',
    'G01 X4', 'G03 X-4 I-2 J0', 'M08', 'M02'], { dialect: 'auto' });
  assert.equal(r.issues.length, 0);
  assert.equal(r.moves.length, 2);
  near(r.moves[0].end.x, 0); near(r.moves[0].end.y, -25.4);
  near(r.moves[1].arc!.center.x, 0); near(r.moves[1].arc!.center.y, -12.7);
  near(r.moves[1].end.y, 0);
  near(r.moves[1].lengthMm, Math.PI * 12.7);
  const invalid = inspectToolpath(['G99 X1 Y0 I1 J0', 'G20', 'G91', 'M07', 'G01 X4', 'M08', 'M02'], { dialect: 'auto' });
  assert.ok(invalid.issues.some(issue => issue.scope === 'program'));
  assert.equal(invalid.moves.length, 0);
});

test('Nester full EIA section preserves source lines, ignores saved part copies and supports multiline comments', () => {
  const wrapped = ['*****Nester 0.2', 'EnglishUnits', 'NumParts= 1', '****StartFullEIAText',
    'G20', 'G91', '(G00 X900', 'M07', 'G01 Y900)', 'M07',
    'G01 X1', 'Y1', 'X-1', 'Y-1', 'M08', 'M02', '****EndFullEIAText',
    '***StartPartEIAText', 'G20', 'G91', 'M07', 'G01 X400', 'M08', 'M02', '***EndPartEIAText'];
  const r = inspectToolpath(wrapped, { dialect: 'auto' });
  assert.equal(r.issues.length, 0);
  assert.equal(r.moves.length, 4);
  assert.deepEqual(r.moves.map(move => move.sourceLine), [10, 11, 12, 13]);
  assert.equal(r.contours[0].closure, 'closed');
  assert.equal(inspectToolpath(wrapped.filter(line => line !== '****EndFullEIAText'), { dialect: 'phoenix' }).status, 'UNVERIFIABLE');
});

test('unknown Phoenix commands and invalid process blocks still stop downstream geometry', () => {
  for (const bad of ['M621', 'G59 V600 F151 X1', 'G43 X0.1 Y4', 'M36 T2', 'G99 X1 Y45 I0 J0', 'G92 X0']) {
    const lines = ['G20', 'G91', 'G00 X1 Y2', bad, 'M07', 'G01 X1', 'M08', 'M02'];
    const r = inspectToolpath(lines, { dialect: 'auto' });
    assert.equal(r.issues[0].sourceLine, 3, bad);
    assert.equal(r.issues[0].scope, 'program', bad);
    assert.ok(r.moves.every(move => move.sourceLine < 3), bad);
  }
});

test('owner-confirmed HPR process switches preserve XY in the calibrated sequence only', () => {
  const lines = ['%', 'G70', 'G91', 'M86', 'G00 X2 Y3', '(SETTING HPR TO CUT)',
    'G41 K0.05', 'M621', 'F100', 'M21', 'M14', 'G01 X1', 'Y1', 'X-1', 'Y-1',
    'M20', 'M15', 'G40', 'M620', 'M30'];
  const r = inspectToolpath(lines, { dialect: 'auto' });
  assert.equal(r.issues.length, 0);
  assert.equal(r.moves.length, 5);
  assert.equal(r.contours[0].closure, 'closed');
  assert.equal(inspectToolpath(lines.filter(line => !line.includes('SETTING HPR')), { dialect: 'auto' }).issues[0].scope, 'program');
});

test('Phoenix transformed absolute motion is not guessed', () => {
  const r = inspectToolpath(['G99 X0.25 Y0 I0 J0', 'G20', 'G91', 'M07', 'G90', 'G01 X4', 'M08', 'M02'], { dialect: 'phoenix' });
  assert.equal(r.status, 'UNVERIFIABLE');
  assert.equal(r.moves.length, 0);
});
