import { describe, expect, it } from 'vitest';
import { checkInvariants, defaultWallHeight, loadDocument, materialsList, roofsOnLevel, serializeDocument, type PlanDocument, type RoofPlane } from '../../src';
import { roofRecipes } from '../../src/roofs/follow';
import { testHistory } from '../helpers';

const p = (x: number, y: number) => ({ x, y });

function house(points = [p(0, 0), p(240, 0), p(240, 144), p(0, 144)]) {
  const ctx = testHistory();
  const typeId = Object.values(ctx.history.doc.wallTypes).find((t) => t.name === 'Exterior 2x6')!.id;
  const drawn = ctx.history.dispatch('wall.draw', { levelId: ctx.baseLevelId, typeId, points, closed: true });
  if (!drawn.ok) throw new Error(drawn.error);
  const ok = <T>(result: { ok: true; value: T } | { ok: false; error: string }): T => {
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };
  const roofs = () => roofsOnLevel(ctx.history.doc, ctx.baseLevelId);
  const top = () => Math.max(...roofs().map((plane) => plane.eaveZ));
  return { ...ctx, ok, walls: drawn.value, roofs, top };
}

function wallOn(doc: PlanDocument, ax: number, ay: number, bx: number, by: number): string {
  const near = (u: { x: number; y: number }, x: number, y: number) => Math.abs(u.x - x) < 1 && Math.abs(u.y - y) < 1;
  const wall = Object.values(doc.elements).find((el) => {
    if (el.kind !== 'wall') return false;
    const a = doc.elements[el.a];
    const b = doc.elements[el.b];
    if (a?.kind !== 'wallNode' || b?.kind !== 'wallNode') return false;
    return (near(a.p, ax, ay) && near(b.p, bx, by)) || (near(a.p, bx, by) && near(b.p, ax, ay));
  });
  if (wall?.kind !== 'wall') throw new Error('missing wall');
  return wall.id;
}

const footprint = (planes: RoofPlane[]) => {
  const xs = planes.flatMap((plane) => plane.polygon.map((pt) => pt.x));
  return Math.max(...xs) - Math.min(...xs);
};

describe('FW-08: roofs are rebuilt from a stored recipe', () => {
  it('reproduces the audit case: repeated pitch edits on a per-wall-pitch gable keep rebuilding the roof', () => {
    const s = house();
    const south = wallOn(s.history.doc, 0, 0, 240, 0);
    s.ok(s.history.dispatch('wall.update', { wallIds: [south], changes: { roofPitch: 12 } }));
    s.ok(s.history.dispatch('roof.build', { levelId: s.baseLevelId }));
    expect(roofRecipes(s.history.doc)).toEqual([expect.objectContaining({ kind: 'gable' })]);
    const steep = s.roofs().map((plane) => plane.pitch).sort();
    s.ok(s.history.dispatch('wall.update', { wallIds: [south], changes: { roofPitch: 4 } }));
    const shallow = s.roofs().map((plane) => plane.pitch).sort();
    expect(shallow).not.toEqual(steep);
    expect(s.roofs().every((plane) => plane.pitch <= 6 && !plane.stale)).toBe(true);
  });

  it('follows a longer wall', () => {
    const s = house();
    s.ok(s.history.dispatch('roof.build', { levelId: s.baseLevelId }));
    const before = footprint(s.roofs());
    const east = wallOn(s.history.doc, 240, 0, 240, 144);
    s.ok(s.history.dispatch('wall.move', { wallIds: [east], delta: p(48, 0) }));
    expect(footprint(s.roofs())).toBeCloseTo(before + 48, 3);
  });

  it('rises with a taller ceiling', () => {
    const s = house();
    s.ok(s.history.dispatch('roof.hip', { levelId: s.baseLevelId }));
    const before = s.top();
    const level = s.history.doc.levels[s.baseLevelId]!;
    s.ok(s.history.dispatch('level.update', { id: s.baseLevelId, changes: { ceilingHeight: level.ceilingHeight + 12 } }));
    expect(s.top()).toBeCloseTo(before + 12, 3);
    expect(s.roofs().every((plane) => plane.recipe?.kind === 'hip')).toBe(true);
  });

  it('follows a thicker wall assembly', () => {
    const s = house();
    s.ok(s.history.dispatch('roof.build', { levelId: s.baseLevelId }));
    const before = footprint(s.roofs());
    const east = wallOn(s.history.doc, 240, 0, 240, 144);
    const type = s.history.doc.wallTypes[(s.history.doc.elements[east] as { typeId: string }).typeId]!;
    const layers = type.layers.map((layer, i) => (i === 0 ? { ...layer, thickness: layer.thickness + 4 } : layer));
    s.ok(s.history.dispatch('wall.assembly', { wallId: east, layers }));
    expect(footprint(s.roofs())).not.toBeCloseTo(before, 3);
  });

  it('marks the roof out of date when the outline opens, and rebuilds it when it closes again', () => {
    const s = house();
    s.ok(s.history.dispatch('roof.build', { levelId: s.baseLevelId }));
    const east = wallOn(s.history.doc, 240, 0, 240, 144);
    s.ok(s.history.dispatch('elements.delete', { ids: [east] }));
    expect(s.roofs().length).toBeGreaterThan(0);
    expect(s.roofs().every((plane) => plane.stale)).toBe(true);
    expect(materialsList(s.history.doc).some((line) => /out of date/.test(line.category))).toBe(true);
    expect(checkInvariants(s.history.doc)).toEqual([]);

    const typeId = Object.values(s.history.doc.wallTypes).find((t) => t.name === 'Exterior 2x6')!.id;
    s.ok(s.history.dispatch('wall.draw', { levelId: s.baseLevelId, typeId, points: [p(240, 0), p(240, 144)] }));
    expect(s.roofs().some((plane) => plane.stale)).toBe(false);
  });

  it('keeps its recipe through save, reopen and undo', () => {
    const s = house();
    s.ok(s.history.dispatch('roof.hip', { levelId: s.baseLevelId, pitches: { y0: 10 } }));
    const reopened = loadDocument(serializeDocument(s.history.doc));
    if (!reopened.ok) throw new Error(reopened.error);
    expect(roofRecipes(reopened.doc)).toEqual([expect.objectContaining({ kind: 'hip', pitches: { y0: 10 } })]);
    const east = wallOn(s.history.doc, 240, 0, 240, 144);
    const ids = s.roofs().map((plane) => plane.id).sort();
    s.ok(s.history.dispatch('wall.move', { wallIds: [east], delta: p(24, 0) }));
    s.history.undo();
    expect(s.roofs().map((plane) => plane.id).sort()).toEqual(ids);
  });

  it('leaves the roof alone when an edit does not change it', () => {
    const s = house();
    s.ok(s.history.dispatch('roof.build', { levelId: s.baseLevelId }));
    const ids = s.roofs().map((plane) => plane.id).sort();
    s.ok(s.history.dispatch('level.update', { id: s.baseLevelId, changes: { name: 'Main' } }));
    expect(s.roofs().map((plane) => plane.id).sort()).toEqual(ids);
  });

  it('reads the recipe back from an older roof saved without one', () => {
    const s = house();
    const south = wallOn(s.history.doc, 0, 0, 240, 0);
    s.ok(s.history.dispatch('wall.update', { wallIds: [south], changes: { roofPitch: 12 } }));
    s.ok(s.history.dispatch('roof.build', { levelId: s.baseLevelId }));
    const raw = JSON.parse(serializeDocument(s.history.doc));
    for (const el of Object.values(raw.elements) as { kind: string; recipe?: unknown }[]) if (el.kind === 'roofPlane') delete el.recipe;
    const old = loadDocument(JSON.stringify(raw));
    if (!old.ok) throw new Error(old.error);
    const [recipe] = roofRecipes(old.doc);
    expect(recipe?.kind).not.toBeNull();
    const plate = defaultWallHeight(old.doc.levels, old.doc.levelOrder, s.baseLevelId);
    expect(plate).toBeGreaterThan(0);
  });
});
