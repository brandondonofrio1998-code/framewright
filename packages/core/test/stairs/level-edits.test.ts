import { describe, expect, it } from 'vitest';
import { checkInvariants, loadDocument, serializeDocument, stairRise, type Stair } from '../../src';
import { testHistory } from '../helpers';

const p = (x: number, y: number) => ({ x, y });

function withStair(points: { start: { x: number; y: number }; end: { x: number; y: number }; corner?: { x: number; y: number } } = { start: p(0, 0), end: p(144, 0) }) {
  const ctx = testHistory();
  const added = ctx.history.dispatch('level.create', { position: 'above', referenceId: ctx.baseLevelId });
  if (!added.ok) throw new Error(added.error);
  const built = ctx.history.dispatch('stair.create', { levelId: ctx.baseLevelId, ...points });
  if (!built.ok) throw new Error(built.error);
  const stair = () => ctx.history.doc.elements[built.value] as Stair;
  const rise = () => {
    const doc = ctx.history.doc;
    return doc.levels[stair().toLevelId]!.elevation - doc.levels[stair().levelId]!.elevation;
  };
  return { ...ctx, upperId: added.value, stairId: built.value, stair, rise };
}

describe('FW-07: stairs follow level edits', () => {
  it('reproduces the audit case: a taller lower ceiling keeps the stair reaching the floor above', () => {
    const ctx = withStair();
    expect(ctx.rise()).toBeCloseTo(109.75, 6);
    expect(stairRise(ctx.stair())).toBeCloseTo(109.75, 6);
    const lower = ctx.history.doc.levels[ctx.baseLevelId]!;
    // 24 more inches needs more risers than a 144-inch run allows, so the edit is refused with the reason.
    const taller = ctx.history.dispatch('level.update', { id: ctx.baseLevelId, changes: { ceilingHeight: lower.ceilingHeight + 24 } });
    expect(taller.ok).toBe(false);
    expect(!taller.ok && taller.error).toMatch(/stair could not follow.*run is too short/i);
    expect(stairRise(ctx.stair())).toBeCloseTo(ctx.rise(), 6);
  });

  it('refits the risers when the rise changes and the run still fits', () => {
    const ctx = withStair({ start: p(0, 0), end: p(200, 0) });
    const lower = ctx.history.doc.levels[ctx.baseLevelId]!;
    const before = ctx.stair().risers;
    const taller = ctx.history.dispatch('level.update', { id: ctx.baseLevelId, changes: { ceilingHeight: lower.ceilingHeight + 12 } });
    if (!taller.ok) throw new Error(taller.error);
    expect(stairRise(ctx.stair())).toBeCloseTo(ctx.rise(), 6);
    expect(ctx.stair().risers).toBeGreaterThan(before);
    expect(ctx.stair().riser).toBeLessThanOrEqual(7.75);
    expect(checkInvariants(ctx.history.doc)).toEqual([]);

    ctx.history.undo();
    expect(ctx.stair().risers).toBe(before);
    ctx.history.redo();
    expect(stairRise(ctx.stair())).toBeCloseTo(ctx.rise(), 6);
  });

  it('follows a deeper upper floor', () => {
    const ctx = withStair({ start: p(0, 0), end: p(200, 0) });
    const changed = ctx.history.dispatch('level.update', { id: ctx.upperId, changes: { floorDepth: ctx.history.doc.levels[ctx.upperId]!.floorDepth + 4 } });
    if (!changed.ok) throw new Error(changed.error);
    expect(stairRise(ctx.stair())).toBeCloseTo(ctx.rise(), 6);
  });

  it('moves the top of the stair to a level inserted in between', () => {
    const ctx = withStair({ start: p(0, 0), end: p(200, 0) });
    const inserted = ctx.history.dispatch('level.create', { position: 'above', referenceId: ctx.baseLevelId });
    if (!inserted.ok) throw new Error(inserted.error);
    expect(ctx.stair().toLevelId).toBe(inserted.value);
    expect(stairRise(ctx.stair())).toBeCloseTo(ctx.rise(), 6);
    expect(checkInvariants(ctx.history.doc)).toEqual([]);
  });

  it('refits an L stair', () => {
    const ctx = withStair({ start: p(0, 0), corner: p(120, 0), end: p(120, 120) });
    const lower = ctx.history.doc.levels[ctx.baseLevelId]!;
    const changed = ctx.history.dispatch('level.update', { id: ctx.baseLevelId, changes: { ceilingHeight: lower.ceilingHeight + 6 } });
    if (!changed.ok) throw new Error(changed.error);
    expect(ctx.stair().landing).toBeDefined();
    expect(stairRise(ctx.stair())).toBeCloseTo(ctx.rise(), 6);
  });

  it('refuses a saved stair that targets a level below, and refits a stale one on open', () => {
    const ctx = withStair({ start: p(0, 0), end: p(200, 0) });
    const raw = JSON.parse(serializeDocument(ctx.history.doc));
    raw.elements[ctx.stairId].risers = 3;
    const refit = loadDocument(JSON.stringify(raw));
    if (!refit.ok) throw new Error(refit.error);
    expect(stairRise(refit.doc.elements[ctx.stairId] as Stair)).toBeCloseTo(ctx.rise(), 6);
    expect(refit.repairs.join('\n')).toMatch(/Refitted stair/);

    const flipped = JSON.parse(serializeDocument(ctx.history.doc));
    const stair = flipped.elements[ctx.stairId];
    stair.levelId = ctx.upperId;
    stair.toLevelId = ctx.baseLevelId;
    const reopened = loadDocument(JSON.stringify(flipped));
    if (!reopened.ok) throw new Error(reopened.error);
    expect(reopened.doc.elements[ctx.stairId]).toBeUndefined();
    expect(reopened.repairs.join('\n')).toMatch(/Removed stair/);
  });
});
