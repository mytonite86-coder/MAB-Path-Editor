import type { TextDocument } from './gcodeDocument.ts';

function assertRecord(document: TextDocument, index: number) {
  if (document.sourceKind === 'dxf') throw new Error('DXF is preview-only.');
  if (!Number.isInteger(index) || index < 0 || index >= document.lines.length) {
    throw new Error('Select a source line.');
  }
}

function assertSingleRecord(source: string) {
  if (!source.trim() || /[\x00-\x08\x0a-\x1f\x7f]/.test(source)) {
    throw new Error('Enter one non-empty text line of G-code.');
  }
}

/** Raw source edits never infer controller semantics or rewrite untouched records. */
export function deleteSourceLine(document: TextDocument, index: number): TextDocument {
  assertRecord(document, index);
  const lines = [...document.lines];
  const endings = [...document.endings];
  lines.splice(index, 1);
  endings.splice(index, 1);
  return { ...document, lines, endings };
}

export function replaceSourceLine(document: TextDocument, index: number, source: string): TextDocument {
  assertRecord(document, index);
  assertSingleRecord(source);
  const lines = [...document.lines];
  lines[index] = source;
  return { ...document, lines };
}

export function insertSourceLine(document: TextDocument, after: number, source: string): TextDocument {
  assertRecord(document, after);
  assertSingleRecord(source);
  const lines = [...document.lines];
  const endings = [...document.endings];
  const ending = endings[after] || endings.slice(0, after).reverse().find(Boolean) || '\n';
  // At an unterminated final record, introduce only the separator needed for insertion.
  const insertedEnding = endings[after] ? ending : '';
  endings[after] = ending;
  lines.splice(after + 1, 0, source);
  endings.splice(after + 1, 0, insertedEnding);
  return { ...document, lines, endings };
}
