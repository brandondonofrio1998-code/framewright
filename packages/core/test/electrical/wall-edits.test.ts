import { describe, expect, it } from 'vitest';
import { checkInvariants, electricalPose, loadDocument, serializeDocument, type Electrical, type Plumbing, type PlaceOpening, type Vec2 } from '../../src';
import { testHistory } from '../helpers';

const p = (x: number, y: number): Vec2 => ({ x, y });

function setup() {
  const ctx = testHistory();
  const typeId = Object.values(ctx.history.doc.wallTypes).find((t) => t.name === 'Exterior 2x6')!.id;
  const ok = <T>(result: { ok: true; value: T } | { ok: false; error: string }): T => {
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };
  const wall = ok(ctx.history.dispatch('wall.draw', { levelId: ctx.baseLevelId, typeId, points: [p(0, 0), p(144, 0)] }))[0]!;
  const receptacle = (hostT: number) =>
    ok(ctx.history.dispatch('electrical.create', { levelId: ctx.baseLevelId, device: 'receptacle', p: p(hostT, 0), hostWallId: wall, hostT, side: 'left' }));
  const supply = (hostT: number) =>
    ok(ctx.history.dispatch('plumbing.create', { levelId: ctx.baseLevelId, fixture: 'supply', p: p(hostT, 0), hostWallId: wall, hostT, side: 'right' }));
  const el = <T>(id: string) => ctx.history.doc.elements[id] as T | undefined;
  const wallLength = () => {
    const w = ctx.history.doc.elements[wall]!;
    if (w.kind !== 'wall') throw new Error('no wall');
    const a = ctx.history.doc.elements[w.a]!;
    const b = ctx.history.doc.elements[w.b]!;
    if (a.kind !== 'wallNode' || b.kind !== 'wallNode') throw new Error('no nodes');
    return Math.hypot(b.p.x - a.p.x, b.p.y - a.p.y);
  };
  return { ...ctx, ok, wall, receptacle, supply, el, wallLength };
}

describe('FW-11: wall devices and fixtures follow wall edits', () => {
  it.each(['electrical', 'plumbing'] as const)('a %s item never floats past the end of a shortened wall', (kind) => {
    const s = setup();
    const id = kind === 'electrical' ? s.receptacle(108) : s.supply(108);
    s.ok(s.history.dispatch('wall.setLength', { wallId: s.wall, length: 64 }));
    const item = s.el<Electrical | Plumbing>(id)!;
    expect(item.hostT).toBeLessThanOrEqual(s.wallLength() + 1e-6);
    expect(item.hostT).toBeGreaterThanOrEqual(0);
    expect(checkInvariants(s.history.doc)).toEqual([]);
  });

  it('a device goes to the piece of a split wall it sits on', () => {
    const s = setup();
    const id = s.receptacle(108);
    s.ok(s.history.dispatch('wall.split', { wallId: s.wall, at: p(72, 0) }));
    const device = s.el<Electrical>(id)!;
    const host = s.history.doc.elements[device.hostWallId!];
    expect(host?.kind).toBe('wall');
    const pose = electricalPose(s.history.doc, device);
    expect(pose.p.x).toBeCloseTo(108, 3);
    expect(device.hostT).toBeCloseTo(36, 3);
    expect(checkInvariants(s.history.doc)).toEqual([]);
  });

  it('deleting just the wall removes its devices as one undoable step', () => {
    const s = setup();
    const r = s.receptacle(40);
    const f = s.supply(100);
    s.ok(s.history.dispatch('elements.delete', { ids: [s.wall] }));
    expect(s.el(r)).toBeUndefined();
    expect(s.el(f)).toBeUndefined();
    s.history.undo();
    expect(s.el<Electrical>(r)?.hostWallId).toBe(s.wall);
    expect(s.el<Plumbing>(f)?.hostWallId).toBe(s.wall);
  });

  it('keeps the circuit and fixture type of a moved device', () => {
    const s = setup();
    const r = s.receptacle(108);
    s.ok(s.history.dispatch('electrical.setCircuit', { id: r, circuit: 7 }));
    const f = s.supply(120);
    s.ok(s.history.dispatch('wall.setLength', { wallId: s.wall, length: 100 }));
    expect(s.el<Electrical>(r)).toMatchObject({ circuit: 7, device: 'receptacle' });
    expect(s.el<Plumbing>(f)).toMatchObject({ fixture: 'supply' });
  });

  it('refuses a door placed over a receptacle', () => {
    const s = setup();
    s.receptacle(60);
    const placed = s.history.dispatch('opening.place', { kind: 'door', wallId: s.wall, t: 60, width: 36, height: 80, side: 'left', hinge: 'start', style: 'hinged' } as PlaceOpening);
    expect(placed.ok).toBe(false);
    expect(!placed.ok && placed.error).toMatch(/receptacle is in the way/);
  });

  it('slides a device clear of a door that a wall edit pushes over it', () => {
    const s = setup();
    s.ok(s.history.dispatch('opening.place', { kind: 'door', wallId: s.wall, t: 110, width: 36, height: 80, side: 'left', hinge: 'start', style: 'hinged' } as PlaceOpening));
    const r = s.receptacle(60);
    // At 90 inches the door is clamped back to 54..90, over the receptacle at 60.
    s.ok(s.history.dispatch('wall.setLength', { wallId: s.wall, length: 90 }));
    expect(s.el<Electrical>(r)!.hostT).toBeCloseTo(51, 6);
    expect(checkInvariants(s.history.doc)).toEqual([]);
  });

  it('repairs a saved device off the end of its wall', () => {
    const s = setup();
    const r = s.receptacle(100);
    const raw = JSON.parse(serializeDocument(s.history.doc));
    raw.elements[r].hostT = 500;
    const loaded = loadDocument(JSON.stringify(raw));
    if (!loaded.ok) throw new Error(loaded.error);
    expect((loaded.doc.elements[r] as Electrical).hostT).toBeLessThanOrEqual(144 + 1e-6);
    expect(checkInvariants(loaded.doc)).toEqual([]);
  });
});
