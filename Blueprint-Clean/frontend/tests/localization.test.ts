import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translate, languages, isLanguage, displayNumber } from '../utils/localization.ts';
import { formatFinding, decimal } from '../utils/checkerPresentation.ts';
import { checkEducationalRules } from '../utils/educationalChecks.ts';

test('interface translations retain English fallback and preserve technical values', () => {
  assert.equal(isLanguage('nl'), true);
  assert.equal(isLanguage('de'), false);
  assert.equal(translate('en', 'Run checks'), 'Run checks');
  assert.equal(translate('nl', 'Run checks'), 'Controles uitvoeren');
  assert.equal(translate('it', 'Run checks'), 'Esegui controlli');
  assert.equal(translate('fr', 'Run checks'), 'Lancer la vérification');
  for (const language of languages) {
    assert.equal(translate(language, 'G01 X1.25 Y2.5'), 'G01 X1.25 Y2.5');
    assert.match(translate(language, 'Go to line {0}', 42), /42/);
  }
  assert.equal(displayNumber('nl', 1.25), '1,25');
  assert.equal(decimal('1,25'), 1.25);
  assert.equal(decimal('1.25'), 1.25);
  assert.equal(decimal('1,2,3'), undefined);
});
test('localized findings use unchanged geometry and source line identifiers', () => {
  const lines = 'G21 G90\nG0 X0 Y0\nG1 X10\nY10\nX0\nY0\nG0 X14 Y0\nG1 X24\nY10\nX14\nY0\nM30'.split('\n');
  const result = checkEducationalRules(lines, { thickness: {value: 5, unit: 'mm'}, boundaryReference: 'finished' });
  const snapshot = JSON.stringify(result);
  const flag = result.find(r => r.status === 'FLAG' && r.rule === 'part-spacing');
  assert.ok(flag);
  for (const language of languages) {
    assert.ok(formatFinding(flag, 'mm', language).length > 0);
    assert.ok(translate(language, flag.suggestedCorrection).length > 0);
    if (language !== 'en') assert.notEqual(translate(language, flag.explanation), flag.explanation);
  }
  assert.equal(JSON.stringify(result), snapshot);
});
