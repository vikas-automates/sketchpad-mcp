/**
 * Text measurement without a canvas (the server has none). Diagrams drawn by the model use
 * Helvetica/Arial, whose glyph widths are predictable, so a per-character table with a small
 * safety margin gives box sizes that always fit the real rendered text.
 */

/** Approximate advance widths of Helvetica/Arial, in ems. */
function charWidthEm(ch: string): number {
  if (ch === " ") return 0.28;
  if ("il.,:;'|!".includes(ch)) return 0.28;
  if ("Ijft()[]{}/\\-r".includes(ch)) return 0.36;
  if ("mwMW".includes(ch)) return 0.88;
  if (ch >= "A" && ch <= "Z") return 0.7;
  if (ch >= "0" && ch <= "9") return 0.56;
  if (ch.charCodeAt(0) > 0x2e7f) return 1; // CJK and emoji are full width
  return 0.56;
}

/** Width of one line of text in px, with a margin so real rendering never overflows. */
export function textWidth(line: string, fontSize: number): number {
  let em = 0;
  for (const ch of line) em += charWidthEm(ch);
  return Math.ceil(em * fontSize * 1.08);
}

/**
 * Wrap text to `maxWidth` px. Explicit "\n" are kept; words are never cut, so a single word
 * wider than maxWidth gets its own (wider) line instead of being truncated.
 */
export function wrapText(text: string, fontSize: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r/g, "").split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && textWidth(candidate, fontSize) > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines;
}

export const LINE_HEIGHT = 1.25;

export interface TextBlock {
  lines: string[];
  width: number;
  height: number;
}

export function measureBlock(text: string, fontSize: number, maxWidth: number): TextBlock {
  const lines = wrapText(text, fontSize, maxWidth);
  const width = Math.max(1, ...lines.map((l) => textWidth(l, fontSize)));
  return { lines, width, height: Math.ceil(lines.length * fontSize * LINE_HEIGHT) };
}
