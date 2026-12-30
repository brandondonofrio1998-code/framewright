import { describe, expect, it } from 'vitest';
import { checkInvariants, loadDocument, materialsList, openingFitError, openingSpan, packOpenings, serializeDocument, type Opening, type PlaceOpening, type Vec2 } from '../../src';
import { testHistory } from '../helpers';

const p = (x: number, y: number): Vec2 => ({ x, y });

function setup() {
  const ctx = testHistory();
  const typeId = Object.values(ctx.history.doc.wallTypes).find((t) => t.name === 'Exterior 2x6')!.id;
  const ok = <T>(result: { ok: true; value: T } | { ok: false; error: string }): T => {
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };
  const draw = (points: Vec2[]) => ok(ctx.history.dispatch('wall.draw', { levelId: ctx.baseLevelId, typeId, points }))[0]!;
  const place = (wallId: string, t: number, extra: Partial<PlaceOpening> = {}) =>
    ctx.history.dispatch('opening.place', { kind: 'door', wallId, t, width: 36, height: 80, side: 'left', hinge: 'start', style: 'hinged', ...extra } as PlaceOpening);
  const opening = (id: string) => ctx.history.doc.elements[id] as Opening;
  return { ...ctx, ok, draw, place, opening };
}

describe('FW-09: wall edits never leave doors and windows overlapping', () => {
  it('reproduces the audit case: shortening a 144-inch wall to 64 cannot overlap its two doors', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(144, 0)]);
    const first = s.ok(s.place(wall, 36));
    const second = s.ok(s.place(wall, 108));
    s.ok(s.history.dispatch('wall.setLength', { wallId: wall, length: 64 }));
    const left = s.history.doc.elements[first] as Opening | undefined;
    const right = s.history.doc.elements[second] as Opening | undefined;
    const remaining = [left, right].filter((o): o is Opening => o !== undefined);
    // 72 inches of doors cannot fit on 64 inches of wall: the one pushed off the end goes, as a too-wide door does.
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe(first);
    expect(checkInvariants(s.history.doc)).toEqual([]);
    s.history.undo();
    expect(s.opening(second).t).toBe(108);
  });

  it('slides openings apart when they still fit', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(144, 0)]);
    const a = s.ok(s.place(wall, 36));
    const b = s.ok(s.place(wall, 108));
    s.ok(s.history.dispatch('wall.setLength', { wallId: wall, length: 90 }));
    const [a0, a1] = openingSpan(s.opening(a));
    const [b0, b1] = openingSpan(s.opening(b));
    expect(a1).toBeLessThanOrEqual(b0 + 1e-6);
    expect(a0).toBeGreaterThanOrEqual(-1e-6);
    expect(b1).toBeLessThanOrEqual(90 + 1e-6);
    expect(checkInvariants(s.history.doc)).toEqual([]);
  });

  it('allows openings that exactly touch', () => {
    expect(packOpenings(72, [{ t: 18, width: 36 }, { t: 54, width: 36 }])).toEqual([18, 54]);
    expect(packOpenings(71, [{ t: 18, width: 36 }, { t: 54, width: 36 }])).toBeNull();
  });

  it('rejects a saved plan with overlapping openings after repairing what it can', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(144, 0)]);
    const a = s.ok(s.place(wall, 36));
    const b = s.ok(s.place(wall, 108));
    const raw = JSON.parse(serializeDocument(s.history.doc));
    raw.elements[b].t = 50;
    const loaded = loadDocument(JSON.stringify(raw));
    if (!loaded.ok) throw new Error(loaded.error);
    const [, a1] = openingSpan(loaded.doc.elements[a] as Opening);
    const [b0] = openingSpan(loaded.doc.elements[b] as Opening);
    expect(a1).toBeLessThanOrEqual(b0 + 1e-6);
    expect(loaded.repairs.join('\n')).toMatch(/overlapping opening/);
  });

  it('subtracts each opening once from the wall area', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(144, 0)]);
    s.ok(s.place(wall, 36));
    s.ok(s.place(wall, 108));
    s.ok(s.history.dispatch('wall.setLength', { wallId: wall, length: 90 }));
    expect(openingFitError(s.history.doc, s.history.doc.elements[wall] as never, 200, 10)).not.toBeNull();
    expect(() => materialsList(s.history.doc)).not.toThrow();
  });
});

describe('FW-10: doors and windows fit under the top of their wall', () => {
  it('refuses a door taller than its wall', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(240, 0)]);
    const door = s.ok(s.place(wall, 60));
    const taller = s.history.dispatch('opening.update', { ids: [door], changes: { height: 120 } });
    expect(taller.ok).toBe(false);
    expect(!taller.ok && taller.error).toMatch(/taller than its/);
    expect(s.place(wall, 160, { height: 200 }).ok).toBe(false);
  });

  it('refuses a window whose sill pushes its head above the wall', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(240, 0)]);
    expect(s.place(wall, 60, { kind: 'window', style: 'double-hung', sill: 60, height: 48 } as Partial<PlaceOpening>).ok).toBe(false);
    const ok = s.ok(s.place(wall, 60, { kind: 'window', style: 'double-hung', sill: 32, height: 48 } as Partial<PlaceOpening>));
    expect(s.history.dispatch('opening.update', { ids: [ok], changes: { sill: 60 } }).ok).toBe(false);
  });

  it('refuses lowering a wall or a ceiling below an existing door', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(240, 0)]);
    s.ok(s.place(wall, 60));
    expect(s.history.dispatch('wall.update', { wallIds: [wall], changes: { height: 72 } }).ok).toBe(false);
    expect(s.history.dispatch('level.update', { id: s.baseLevelId, changes: { ceilingHeight: 72 } }).ok).toBe(false);
    expect(s.history.dispatch('wall.update', { wallIds: [wall], changes: { height: 84 } }).ok).toBe(true);
  });

  it('lowers an oversized opening from an older file and says so', () => {
    const s = setup();
    const wall = s.draw([p(0, 0), p(240, 0)]);
    const door = s.ok(s.place(wall, 60));
    const raw = JSON.parse(serializeDocument(s.history.doc));
    raw.elements[door].height = 200;
    const loaded = loadDocument(JSON.stringify(raw));
    if (!loaded.ok) throw new Error(loaded.error);
    expect((loaded.doc.elements[door] as Opening).height).toBeLessThanOrEqual(97.125 + 1e-6);
    expect(loaded.repairs.join('\n')).toMatch(/Lowered door/);
    expect(checkInvariants(loaded.doc)).toEqual([]);
  });
});
