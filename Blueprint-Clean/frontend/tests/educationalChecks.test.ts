import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { readHprSetup, readPhoenixSetup } from '../utils/checkerPresentation.ts';
import { checkEducationalRules, type EducationalOptions, type EducationalResult } from '../utils/educationalChecks.ts';
import { compare, mm } from '../utils/educationalMeasurements.ts';

const metric = (...lines: string[]) => ['G21 G90 G17', ...lines];
const inch = (value: number) => ({ unit: 'in' as const, value });
const millimeters = (value: number) => ({ unit: 'mm' as const, value });
const options: EducationalOptions = {
  geometry: { initialPositionMm: { x: 0, y: 0 } },
  boundaryReference: 'finished',
};

function square(x: number, y: number, size: number) {
  return ['G0 X' + x + ' Y' + y, 'G1 X' + (x + size), 'Y' + (y + size), 'X' + x, 'Y' + y];
}

function get(results: EducationalResult[], rule: EducationalResult['rule']) {
  const result = results.find(result => result.rule === rule);
  assert.ok(result, 'Missing rule ' + rule);
  assert.ok(result.explanation && result.suggestedCorrection);
  return result;
}

function near(actual: number | undefined, expected: number, tolerance = 1e-8) {
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= tolerance,
    'Expected ' + expected + ', received ' + actual);
}

function spacing(gap: number, thickness: EducationalOptions['thickness']) {
  return get(checkEducationalRules(metric(...square(0, 0, 10), ...square(10 + gap, 0, 10)), {
    ...options, thickness,
  }), 'part-spacing');
}

test('applies the cap below, at and above half an inch and propagates threshold uncertainty', () => {
  for (const [plate, threshold] of [[0.25, 6.35], [0.5, 12.7], [0.75, 12.7]]) {
    const above = spacing(threshold + 0.01, inch(plate));
    const below = spacing(threshold - 0.01, inch(plate));
    assert.equal(above.status, 'PASS');
    assert.equal(below.status, 'FLAG');
    assert.ok(below.sourceLines.every(line => line > 0));
    near(above.threshold?.min, threshold);
    near(below.measured?.value, threshold - 0.01);
  }
  assert.equal(spacing(12.7, inch(0.5)).status, 'UNVERIFIABLE');
  assert.equal(spacing(6.4, { ...millimeters(6.35), uncertainty: 0.1 }).status, 'UNVERIFIABLE');
  assert.equal(spacing(6.5, undefined).status, 'UNVERIFIABLE');
  assert.equal(compare(mm(12.7), { min: 12.7, unit: 'mm' }), 'PASS');
});

test('inch and metric measurements agree and the original input remains unchanged', () => {
  const inches = Object.freeze(['G20 G90', ...square(0, 0, 1), ...square(1.6, 0, 1), 'M30']);
  const mmLines = metric(...square(0, 0, 25.4), ...square(40.64, 0, 25.4), 'M30');
  const snapshot = inches.join('\r\n');
  const one = get(checkEducationalRules(inches, { ...options, thickness: inch(0.75) }), 'part-spacing');
  const two = get(checkEducationalRules(mmLines, { ...options, thickness: millimeters(19.05) }), 'part-spacing');
  assert.equal(one.status, two.status);
  near(one.measured?.value, two.measured!.value);
  near(one.threshold?.min, two.threshold!.min!);
  assert.equal(inches.join('\r\n'), snapshot);
});

test('distinguishes programmed centerline and finished spacing and offsets verified facing kerfs once', () => {
  const lines = metric(...square(0, 0, 10), ...square(15, 0, 10));
  const base = { ...options, thickness: millimeters(5.75), boundaryReference: 'centerline' as const };
  const unknown = get(checkEducationalRules(lines, base), 'part-spacing');
  assert.equal(unknown.status, 'UNVERIFIABLE');
  near(unknown.measured?.value, 5);
  const verified = get(checkEducationalRules(lines, {
    ...base, facingKerfs: [{ partIds: [2, 7], widths: [millimeters(1), millimeters(1)] }],
  }), 'part-spacing');
  assert.equal(verified.status, 'PASS');
  near(verified.measured?.value, 6);
});

test('checks external pierce clearance in scrap and detects a pierce in retained material', () => {
  const check = (start: string, threshold: number, confirmed = true) => get(checkEducationalRules(metric(
    start, 'G1 X0 Y0', 'X10', 'Y10', 'X0', 'Y0',
  ), {
    ...options, thickness: millimeters(threshold),
    contours: { 2: { boundary: [3, 6], pierceAtRunStart: confirmed ? true : undefined } },
  }), 'external-pierce');

  assert.equal(check('G0 X-5 Y0', 4).status, 'PASS');
  const tooClose = check('G0 X-5 Y0', 6);
  assert.equal(tooClose.status, 'FLAG');
  near(tooClose.measured?.value, 5);
  assert.equal(tooClose.sourceLines[0], 3);
  const retained = check('G0 X5 Y5', 1);
  assert.equal(retained.status, 'FLAG');
  assert.match(retained.explanation, /retained material/);
  assert.equal(check('G0 X-5 Y0', 4, false).status, 'UNVERIFIABLE');
});

test('keeps internal cutouts exempt and applies circular guidance only to genuine circular geometry', () => {
  const circle = ['G0 X8 Y8', 'G3 I3'];
  const irregular = ['G0 X16 Y12', 'G1 X22', 'X20 Y18', 'X16 Y17', 'Y12'];
  const results = checkEducationalRules(metric(...circle, ...irregular, ...square(0, 0, 30)), {
    ...options, thickness: millimeters(5),
    process: { smallHoleFeedRatio: { min: 0.58, max: 0.62 } },
    contours: { 2: { programmedFeedRatio: { value: 0.6, uncertainty: 0.01 } } },
  });
  assert.equal(results.filter(result => result.rule === 'external-pierce').length, 1);
  assert.equal(results.filter(result => result.rule === 'internal-cutout').length, 2);
  assert.equal(results.filter(result => result.rule === 'circular-hole-size').length, 1);
  const hole = get(results, 'circular-hole-size');
  assert.equal(hole.status, 'PASS');
  assert.match(hole.explanation, /small-hole class/);
  near(hole.measured?.value, 1.2);
  assert.equal(get(results, 'small-hole-feed').status, 'PASS');
  assert.equal(get(results, 'internal-before-external').status, 'PASS');

  const wrongOrder = checkEducationalRules(metric(...square(0, 0, 30), ...circle), {
    ...options, thickness: millimeters(7),
  });
  assert.equal(get(wrongOrder, 'internal-before-external').status, 'FLAG');
  assert.equal(get(wrongOrder, 'circular-hole-size').status, 'FLAG');
});

test('measures straight and curved lead-ins and verifies signed overburn with profile evidence', () => {
  const lines = metric('G0 X-5 Y0', 'G1 X0 Y0', 'X10', 'Y10', 'X0', 'Y0', 'X2');
  const evidence = { boundary: [3, 6] as const, pierceAtRunStart: true as const, torchOffAfterLine: 7 };
  const results = checkEducationalRules(lines, {
    ...options, contours: { 2: evidence },
    process: { minLeadLength: millimeters(4), overburn: { min: millimeters(1), max: millimeters(3) } },
  });
  assert.equal(get(results, 'lead-in').status, 'PASS');
  near(get(results, 'lead-in').measured?.value, 5);
  near(get(results, 'lead-in-angle').measured?.value, 0);
  assert.equal(get(results, 'overburn').status, 'PASS');
  near(get(results, 'overburn').measured?.value, 2);

  const early = get(checkEducationalRules(lines, {
    ...options, contours: { 2: { ...evidence, torchOffAfterLine: 5 } },
  }), 'overburn');
  assert.equal(early.status, 'UNVERIFIABLE');
  near(early.measured?.value, -10);

  const detour = get(checkEducationalRules([...lines.slice(0, -1), 'X-2'], {
    ...options, contours: { 2: evidence },
  }), 'overburn');
  assert.equal(detour.status, 'UNVERIFIABLE');
  assert.equal(detour.measured, undefined);

  const curved = checkEducationalRules(metric(
    'G0 X-5 Y-5', 'G2 X0 Y0 I5 J0', 'G1 X10', 'Y10', 'X0', 'Y0',
  ), { ...options, contours: { 2: { boundary: [3, 6], pierceAtRunStart: true } } });
  near(get(curved, 'lead-in').measured?.value, 5 * Math.PI / 2);
});

test('distinguishes an incomplete contour from confirmed rip intent and missing inputs', () => {
  const lines = metric('G0 X0 Y0', 'G1 X10');
  const rules = (intent?: 'closed' | 'rip') => checkEducationalRules(lines, {
    geometry: { ...options.geometry, contourIntent: intent ? { 2: intent } : undefined },
  });
  assert.equal(get(rules('closed'), 'closure').status, 'FLAG');
  assert.equal(get(rules('rip'), 'closure').status, 'PASS');
  assert.equal(get(rules(), 'closure').status, 'UNVERIFIABLE');
  assert.equal(get(rules(), 'continuity').status, 'PASS');

  const bad = checkEducationalRules(metric('G0 X0 Y0', 'G91 G90', 'G1 X10'), options);
  assert.equal(get(bad, 'geometry').status, 'UNVERIFIABLE');
  assert.ok(bad.every(result => result.status === 'UNVERIFIABLE'));
});


test('actual HPR nest separates three closed boundaries from lead geometry and reads declared setup', () => {
  const lines = readFileSync(new URL('./fixtures/combined-nest.cnc.txt', import.meta.url), 'utf8').split(/\r?\n/);
  const setup = readHprSetup(lines);
  assert.deepEqual(setup?.settings, { amps: 130, gas: 'O2/Air', thickness: 0.188, unit: 'in' });
  assert.equal(readHprSetup([...lines, '(80Amp O2/Air 0.125 in Thick)'])?.mixed, true);
  const results = checkEducationalRules(lines, {
    geometry: { dialect: 'auto' }, boundaryReference: 'finished', thickness: inch(setup!.settings!.thickness),
  });
  assert.equal(results.filter(result => result.rule === 'closure' && result.status === 'PASS').length, 3);
  assert.equal(results.filter(result => result.rule === 'part-spacing' && result.status === 'PASS').length, 3);
  assert.equal(results.filter(result => result.rule === 'lead-in' && result.status === 'PASS').length, 3);
  assert.equal(results.filter(result => result.rule === 'external-pierce' && result.status === 'UNVERIFIABLE').length, 3);
  assert.deepEqual(results.filter(result => result.rule === 'closure').map(result => result.sourceLines), [[19, 39], [57, 77], [95, 115]]);
});

test('Hypertherm conventional hole feed compares actual modal F with verified chart feed under one inch', () => {
  const check = (feed: string, chart: number | undefined, radius = 3, mode = 'G94') => checkEducationalRules([
    'G21 G90 G17', mode, 'G0 X8 Y8', feed, 'G3 I' + radius, ...square(0, 0, 50),
  ], { ...options, thickness: millimeters(2), process: { hyperthermHole: { chartFeedMmPerMin: chart } } });
  const right = check('F60', 100);
  assert.equal(get(right, 'small-hole-feed').status, 'PASS');
  near(get(right, 'small-hole-feed').measured?.value, 0.6);
  assert.equal(get(check('F100', 100), 'small-hole-feed').status, 'FLAG');
  assert.equal(get(check('F60', undefined), 'small-hole-feed').status, 'UNVERIFIABLE');
  assert.equal(get(check('F60', 100, 3, ''), 'small-hole-feed').status, 'UNVERIFIABLE');
  assert.equal(check('F60', 100, 13).some(result => result.rule === 'small-hole-feed'), false);
});


test('Phoenix reads documented process declarations and kerf without applying commented settings', () => {
  const lines = ['M19', 'G20', 'G91', 'M36 T1', 'M37 T1',
    '(G59 V507 F44', 'G59 V504 F400)', 'G59 V507 F38', 'G59 V504 F400',
    'G59 V601 F0.9', 'G43 X0.148', 'G41', 'M07', 'F85',
    'G01 X1', 'Y1', 'X-1', 'Y-1', 'M08', 'G40', 'M02'];
  const setup = readPhoenixSetup(lines);
  assert.deepEqual(setup?.thickness, { value: 1, unit: 'in' });
  assert.equal(setup?.declarations.length, 3);
  assert.deepEqual(setup?.kerfs, [{ line: 11, value: 0.148, unit: 'in' }]);
  assert.deepEqual(setup?.feeds, [{ line: 14, value: 85, unit: 'in' }]);
  assert.equal(readPhoenixSetup(lines.map(line => line === 'G59 V507 F38' ? 'G59 V507 F999' : line))?.thickness, undefined);
});

test('bounded rounded closure stays advisory rather than incorrectly passing exact closure', () => {
  const lines = ['G20', 'G91', 'M07', 'G01 X1', 'Y1', 'X-1', 'Y-0.999', 'M08', 'M02'];
  const r = checkEducationalRules(lines, { geometry: { dialect: 'auto' }, boundaryReference: 'finished' });
  const closure = get(r, 'closure');
  assert.equal(closure.status, 'UNVERIFIABLE');
  near(closure.measured?.value, 0.0254);
  assert.match(closure.explanation, /file-rounding/);
});
