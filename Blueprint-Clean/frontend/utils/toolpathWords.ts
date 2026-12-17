export const PROGRAM_WORD = /([A-Z])\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))/gi;

export function executableCode(line: string): string {
  let depth = 0;
  let tail = false;
  return [...line].map(character => {
    if (character === ';' && depth === 0) tail = true;
    if (tail) return ' ';
    if (character === '(') { depth += 1; return ' '; }
    if (character === ')' && depth > 0) { depth -= 1; return ' '; }
    return depth > 0 ? ' ' : character;
  }).join('');
}
