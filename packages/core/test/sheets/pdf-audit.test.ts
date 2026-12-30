import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { layoutScheduleSheets, layoutSheet, openingSchedule, scheduleRowText, sheetPdfWithReport, type PlaceOpening, type Vec2 } from '../../src';
import { testHistory } from '../helpers';

const p = (x: number, y: number): Vec2 => ({ x, y });

function room(length = 240) {
  const ctx = testHistory();
  const typeId = Object.values(ctx.history.doc.wallTypes).find((t) => t.name === 'Exterior 2x6')!.id;
  const drawn = ctx.history.dispatch('wall.draw', { levelId: ctx.baseLevelId, typeId, points: [p(0, 0), p(length, 0)] });
  if (!drawn.ok) throw new Error(drawn.error);
  const ok = <T>(result: { ok: true; value: T } | { ok: false; error: string }): T => {
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };
  return { ...ctx, ok, wall: drawn.value[0]! };
}

describe('FW-13: PDF export survives any Unicode text', () => {
  it('reproduces the audit case: a non-Latin level name, title and note export instead of throwing', async () => {
    const s = room();
    s.ok(s.history.dispatch('level.update', { id: s.baseLevelId, changes: { name: '東京' } }));
    s.ok(s.history.dispatch('document.rename', { title: 'Café — Ελληνικά 東京' }));
    s.ok(s.history.dispatch('text.create', { levelId: s.baseLevelId, p: p(100, 100), text: 'Note: 東京 ✓', size: 120 }));
    const sheet = await sheetPdfWithReport(s.history.doc, s.baseLevelId);
    expect(sheet.bytes.byteLength).toBeGreaterThan(1000);
    expect(sheet.replaced).toEqual(expect.arrayContaining(['東', '京']));
    // Accented Western text is inside Helvetica's encoding and is not replaced.
    expect(sheet.replaced).not.toContain('é');
    await expect(PDFDocument.load(sheet.bytes)).resolves.toBeDefined();
  });

  it('reports nothing for plain text', async () => {
    const s = room();
    const sheet = await sheetPdfWithReport(s.history.doc, s.baseLevelId);
    expect(sheet.replaced).toEqual([]);
  });
});

describe('FW-18: every opening schedule row reaches the PDF', () => {
  function manyOpenings(count: number) {
    const s = room(7200);
    for (let i = 0; i < count; i++) {
      s.ok(s.history.dispatch('opening.place', { kind: 'door', wallId: s.wall, t: 40 + i * 75, width: 20 + i * 0.5, height: 80, side: 'left', hinge: 'start', style: 'hinged' } as PlaceOpening));
    }
    return s;
  }

  it('fits a short schedule on the plan sheet', () => {
    const s = manyOpenings(3);
    const layout = layoutSheet(s.history.doc, s.baseLevelId);
    expect(layout.scheduleRows).toHaveLength(3);
    expect(layout.scheduleNote).toBeNull();
    expect(layoutScheduleSheets(s.history.doc, s.baseLevelId)).toEqual([]);
  });

  it('continues an overflowing schedule onto more sheets without losing a row', async () => {
    const s = manyOpenings(90);
    const all = openingSchedule(s.history.doc, s.baseLevelId);
    const layout = layoutSheet(s.history.doc, s.baseLevelId);
    const more = layoutScheduleSheets(s.history.doc, s.baseLevelId);
    expect(layout.scheduleNote).toMatch(/Continued on sheet 3/);
    const printed = [...layout.scheduleRows, ...more.flatMap((sheet) => sheet.columns.flatMap((column) => column.rows))];
    expect(printed.map((row) => row.mark)).toEqual(all.map((row) => row.mark));
    expect(more[0]!.sheetNumber).toBe(3);
    expect(layout.sheetCount).toBe(2 + more.length);
  });

  it('labels windows that differ only by sill height', () => {
    const s = room(480);
    for (const [t, sill] of [[100, 24], [200, 36]] as const) {
      s.ok(s.history.dispatch('opening.place', { kind: 'window', wallId: s.wall, t, width: 36, height: 48, sill, side: 'left', hinge: 'start', style: 'double-hung' } as PlaceOpening));
    }
    const rows = openingSchedule(s.history.doc, s.baseLevelId);
    expect(rows).toHaveLength(2);
    const texts = rows.map(scheduleRowText);
    expect(texts[0]).toMatch(/sill 2'-0"/);
    expect(texts[1]).toMatch(/sill 3'-0"/);
  });
});
