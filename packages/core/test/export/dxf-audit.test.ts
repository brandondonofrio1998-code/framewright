import { describe, expect, it } from 'vitest';
import { CadPrimSchema, dxfArcAngles, parseDxf, sheetPdf, type CadPrim } from '../../src';
import { testHistory } from '../helpers';

const dxf = (...entity: string[]) => ['0', 'SECTION', '2', 'ENTITIES', ...entity, '0', 'ENDSEC', '0', 'EOF', ''].join('\n');
const arc = (start: string, end: string) => dxf('0', 'ARC', '10', '0', '20', '0', '40', '10', '50', start, '51', end);

function prims(text: string): CadPrim[] {
  const parsed = parseDxf(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.prims;
}

describe('FW-02: DXF arc sweeps are normalized and bounded', () => {
  it('normalizes the audit reproduction to at most a full turn', () => {
    const [prim] = prims(arc('0', '360000000000'));
    expect(prim).toMatchObject({ t: 'arc' });
    if (prim?.t !== 'arc') return;
    expect(prim.sweep).toBeGreaterThan(0);
    expect(prim.sweep).toBeLessThanOrEqual(Math.PI * 2 + 1e-9);
  });

  it.each([
    ['crossing 0°', 350, 10, 20],
    ['a quarter', 0, 90, 90],
    ['equal angles as a full circle', 45, 45, 360],
    ['a negative start', -90, 0, 90],
    ['end before start', 270, 90, 180],
  ])('reads %s', (_label, start, end, degrees) => {
    const angles = dxfArcAngles(start, end);
    expect(angles).not.toBeNull();
    expect((angles!.sweep * 180) / Math.PI).toBeCloseTo(degrees, 6);
    expect(angles!.start).toBeGreaterThanOrEqual(0);
    expect(angles!.start).toBeLessThan(Math.PI * 2);
  });

  it('skips non-finite angles', () => {
    expect(dxfArcAngles(Number.NaN, 90)).toBeNull();
    expect(parseDxf(arc('abc', '90')).ok).toBe(false);
  });

  it('rejects an oversized sweep or start stored in a plan', () => {
    const base = { t: 'arc', c: { x: 0, y: 0 }, r: 10 } as const;
    expect(CadPrimSchema.safeParse({ ...base, start: 0, sweep: 6283185307.179585 }).success).toBe(false);
    expect(CadPrimSchema.safeParse({ ...base, start: 1e300, sweep: 1 }).success).toBe(false);
    expect(CadPrimSchema.safeParse({ ...base, start: 0, sweep: 0 }).success).toBe(false);
    expect(CadPrimSchema.safeParse({ ...base, start: 0, sweep: -Math.PI / 2 }).success).toBe(true);
    expect(CadPrimSchema.safeParse({ ...base, start: 0, sweep: Math.PI * 2 }).success).toBe(true);
  });

  it('exports a sheet with imported full and partial arcs quickly', async () => {
    const ctx = testHistory();
    const imported = ctx.history.dispatch('cad.import', { levelId: ctx.baseLevelId, name: 'arcs', prims: [...prims(arc('0', '360000000000')), ...prims(arc('350', '10'))] });
    if (!imported.ok) throw new Error(imported.error);
    const started = Date.now();
    const pdf = await sheetPdf(ctx.history.doc, ctx.baseLevelId);
    expect(pdf.byteLength).toBeGreaterThan(1000);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('FW-20: DXF polyline bulges become curves', () => {
  const poly = (closed: boolean, ...vertices: string[]) => dxf('0', 'LWPOLYLINE', '70', closed ? '1' : '0', ...vertices);

  it('draws a positive bulge as a counter-clockwise half circle', () => {
    const [prim] = prims(poly(false, '10', '0', '20', '0', '42', '1', '10', '2', '20', '0'));
    if (prim?.t !== 'polyline') throw new Error('expected a polyline');
    expect(prim.pts.length).toBeGreaterThan(3);
    expect(prim.pts.at(0)).toEqual({ x: 0, y: 0 });
    expect(prim.pts.at(-1)).toEqual({ x: 2, y: 0 });
    // Counter-clockwise from (0,0) to (2,0) around (1,0) passes below the chord.
    expect(Math.min(...prim.pts.map((p) => p.y))).toBeCloseTo(-1, 2);
    for (const p of prim.pts) expect(Math.hypot(p.x - 1, p.y)).toBeCloseTo(1, 6);
  });

  it('draws a negative bulge on the other side', () => {
    const [prim] = prims(poly(false, '10', '0', '20', '0', '42', '-1', '10', '2', '20', '0'));
    if (prim?.t !== 'polyline') throw new Error('expected a polyline');
    expect(Math.max(...prim.pts.map((p) => p.y))).toBeCloseTo(1, 2);
  });

  it('curves the closing edge of a closed polyline', () => {
    const [prim] = prims(poly(true, '10', '0', '20', '0', '10', '2', '20', '0', '42', '1'));
    if (prim?.t !== 'polyline') throw new Error('expected a polyline');
    expect(prim.closed).toBe(true);
    expect(Math.max(...prim.pts.map((p) => p.y))).toBeCloseTo(1, 2);
    expect(prim.pts.at(-1)).not.toEqual(prim.pts.at(0));
  });

  it('scales bulged polylines by the drawing units', () => {
    const text = ['0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', '2', '0', 'ENDSEC'].join('\n') + '\n' + poly(false, '10', '0', '20', '0', '42', '1', '10', '2', '20', '0');
    const [prim] = prims(text);
    if (prim?.t !== 'polyline') throw new Error('expected a polyline');
    expect(prim.pts.at(-1)).toEqual({ x: 24, y: 0 });
  });

  it('keeps straight polylines unchanged', () => {
    const [prim] = prims(poly(false, '10', '0', '20', '0', '10', '5', '20', '0', '10', '5', '20', '5'));
    expect(prim).toEqual({ t: 'polyline', pts: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }], closed: false });
  });
});
