import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeTextDocument, interpretToolpath, parseTextDocument, patchSourceLine, serializeTextDocument } from '../utils/gcodeDocument.ts';
import { deleteSourceLine, insertSourceLine, replaceSourceLine } from '../utils/sourceLineEdit.ts';
import { inspectInsertion } from '../utils/insertionPlan.ts';

const source = 'G21 G90\r\nG00 X10 Y10\r\nM3\nG01 X20 Y20\r\nG01 X0 Y0\r\nM30';

test('delete removes exactly one physical source record, including its move, with BOM and mixed endings intact', () => {
  const doc = parseTextDocument(source, true);
  const result = deleteSourceLine(doc, 4);
  assert.equal(serializeTextDocument(result), source.replace('G01 X0 Y0\r\n', ''));
  assert.deepEqual(interpretToolpath(result.lines).filter(p => p.commandEnd).map(p => [p.x, p.y]), [[10, 10], [20, 20]]);
  assert.deepEqual(encodeTextDocument(result).slice(0, 3), Uint8Array.of(239, 187, 191));
  assert.equal(serializeTextDocument(doc), source, 'undo snapshot is unchanged');
  assert.equal(serializeTextDocument(deleteSourceLine(result, 4)), 'G21 G90\r\nG00 X10 Y10\r\nM3\nG01 X20 Y20\r\n');
  assert.equal(serializeTextDocument(deleteSourceLine(parseTextDocument('M3'), 0)), '');
});

test('manual lead-in insertion after unverified M3 retains source and recalculates preview', () => {
  const doc = parseTextDocument(source, true);
  assert.throws(() => inspectInsertion(doc, 2), /M3/);
  const result = insertSourceLine(doc, 2, '  G01 X15 Y15 (operator lead-in)');
  assert.equal(serializeTextDocument(result), source.replace('M3\n', 'M3\n  G01 X15 Y15 (operator lead-in)\n'));
  assert.deepEqual(interpretToolpath(result.lines).filter(p => p.commandEnd).map(p => [p.x, p.y]), [[10, 10], [15, 15], [20, 20], [0, 0]]);
  assert.equal(serializeTextDocument(doc), source);
  assert.equal(result.hasUtf8Bom, true);
});

test('manual insertion accepts opaque source, program-end anchors and final line without newline', () => {
  const doc = parseTextDocument('G91\r\nN123 M123*17\r\nM30');
  assert.equal(serializeTextDocument(insertSourceLine(doc, 1, 'N124 #100=2')), 'G91\r\nN123 M123*17\r\nN124 #100=2\r\nM30');
  assert.equal(serializeTextDocument(insertSourceLine(doc, 2, '(operator note)')), 'G91\r\nN123 M123*17\r\nM30\r\n(operator note)');
  assert.equal(serializeTextDocument(insertSourceLine(parseTextDocument('M30\n'), 0, 'M5')), 'M30\nM5\n');
});

test('direct edits are lossless and zero coordinates remain real coordinates', () => {
  const doc = parseTextDocument(source);
  const replacement = replaceSourceLine(doc, 2, 'M123 (custom)');
  assert.equal(serializeTextDocument(replacement), source.replace('M3\n', 'M123 (custom)\n'));
  const zero = replaceSourceLine(doc, 3, patchSourceLine(doc.lines[3], { X: '0', Y: '0' }));
  assert.equal(zero.lines[3], 'G01 X0 Y0');
  assert.equal(zero.lines.length, doc.lines.length);
});

test('invalid physical records, out-of-range anchors and preview-only DXF are rejected', () => {
  const doc = parseTextDocument(source);
  for (const line of ['', ' ', 'M3\nM5', 'G1 X1\rM30', '\x00']) {
    assert.throws(() => insertSourceLine(doc, 2, line));
    assert.throws(() => replaceSourceLine(doc, 2, line));
  }
  for (const line of [-1, doc.lines.length, 1.2]) {
    assert.throws(() => deleteSourceLine(doc, line));
    assert.throws(() => insertSourceLine(doc, line, 'M3'));
  }
  assert.throws(() => deleteSourceLine({ ...doc, sourceKind: 'dxf' }, 1), /preview-only/);
});
