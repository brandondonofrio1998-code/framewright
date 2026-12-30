import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { layoutSheet, sheetPdfWithReport, type PlaceOpening } from '../../src';
import { testHistory } from '../helpers';

// The hidden-line elevations are slow for a 90-door wall and are not what this test is about.
vi.mock('../../src/elevate/elevation', async (original) => ({ ...(await original<object>()), buildElevation: () => [] }));
vi.mock('../../src/elevate/section', async (original) => ({ ...(await original<object>()), buildSection: () => [] }));

describe('FW-18: the PDF has a page for every schedule continuation sheet', () => {
  it('writes as many pages as the layout counts', async () => {
    const ctx = testHistory();
    const typeId = Object.values(ctx.history.doc.wallTypes).find((t) => t.name === 'Exterior 2x6')!.id;
    const drawn = ctx.history.dispatch('wall.draw', { levelId: ctx.baseLevelId, typeId, points: [{ x: 0, y: 0 }, { x: 7200, y: 0 }] });
    if (!drawn.ok) throw new Error(drawn.error);
    for (let i = 0; i < 90; i++) {
      const placed = ctx.history.dispatch('opening.place', { kind: 'door', wallId: drawn.value[0]!, t: 40 + i * 75, width: 20 + i * 0.5, height: 80, side: 'left', hinge: 'start', style: 'hinged' } as PlaceOpening);
      if (!placed.ok) throw new Error(placed.error);
    }
    const layout = layoutSheet(ctx.history.doc, ctx.baseLevelId);
    expect(layout.sheetCount).toBeGreaterThan(2);
    const pdf = await PDFDocument.load((await sheetPdfWithReport(ctx.history.doc, ctx.baseLevelId)).bytes);
    expect(pdf.getPageCount()).toBe(layout.sheetCount);
  });
});
