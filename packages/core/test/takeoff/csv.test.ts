import { describe, expect, it } from 'vitest';
import { csvText, materialsCsv, type TakeoffLine } from '../../src';

const line = (name: string, quantity = 1): TakeoffLine => ({ category: 'Walls', name, quantity, unit: 'sq ft' }) as TakeoffLine;

/** A minimal RFC 4180 reader, to check what a spreadsheet would split the text into. */
function parse(csv: string): string[][] {
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (quoted) {
      if (ch === '"' && csv[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === '\n') {
      rows.at(-1)!.push(cell);
      cell = '';
      if (ch === '\n') rows.push([]);
    } else cell += ch;
  }
  rows.at(-1)!.push(cell);
  return rows;
}

describe('FW-12: CSV text never becomes a spreadsheet formula', () => {
  it('reproduces the audit case: =1+1 is written as literal text', () => {
    const csv = materialsCsv([line('=1+1')]);
    expect(csv).not.toContain('Walls,=1+1');
    expect(parse(csv)[1]).toEqual(['Walls', "'=1+1", '1', 'sq ft']);
  });

  it.each(['=HYPERLINK("http://x")', '+1', '-1+2', '@SUM(A1)', '\tTab', '\rReturn'])('neutralizes %j', (name) => {
    const cell = parse(materialsCsv([line(name)]))[1]![1]!;
    expect(cell.startsWith("'")).toBe(true);
    expect(cell.slice(1)).toBe(name);
  });

  it('keeps commas, quotes and line breaks inside one cell', () => {
    const name = 'Lap, "cedar"\nsiding\r2';
    const rows = parse(materialsCsv([line(name)]));
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(['Walls', name, '1', 'sq ft']);
  });

  it('leaves ordinary names and numeric quantities alone', () => {
    expect(materialsCsv([line('Lap siding', 12.5)])).toBe('Category,Item,Quantity,Unit\nWalls,Lap siding,12.5,sq ft');
    expect(csvText('2x4 stud')).toBe('2x4 stud');
  });
});
