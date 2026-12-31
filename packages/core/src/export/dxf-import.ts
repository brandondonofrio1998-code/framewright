import type { CadPrim, Vec2 } from '../model/schema';
import { MAX_COORD } from '../model/limits';

/** Inches per one DXF unit, for the $INSUNITS values architectural files use. */
const INCHES_PER_UNIT: Record<number, number> = {
  0: 1,
  1: 1,
  2: 12,
  4: 1 / 25.4,
  5: 1 / 2.54,
  6: 39.37007874015748,
};

const ENTITY = new Set(['LINE', 'LWPOLYLINE', 'ARC', 'CIRCLE', 'TEXT', 'MTEXT']);
const MAX_PRIMS = 20_000;


export type DxfParse = { ok: true; prims: CadPrim[] } | { ok: false; error: string };

interface Raw {
  type: string;
  x: number[];
  y: number[];
  x2: number[];
  y2: number[];
  n40: number | null;
  start: number | null;
  end: number | null;
  flag: number;
  text: string;
  /** LWPOLYLINE bulge per vertex index (group 42): tan of a quarter of the arc's included angle. */
  bulge: Map<number, number>;
}

/** Most points one bulged polyline segment is drawn with. */
const BULGE_SEGMENTS = 16;
/** Most points one polyline primitive may hold (the schema's limit). */
const MAX_POLY_POINTS = 500;

/**
 * Reads an ASCII DXF into reference geometry, in model inches, Y up.
 * Unitless drawings are read as inches. Blocks, hatches, and old POLYLINE entities are skipped.
 */
export function parseDxf(text: string): DxfParse {
  if (text.includes('\0')) return { ok: false, error: 'This DXF is binary. Save it as an ASCII DXF and import that.' };
  const lines = text.split(/\r\n|\n|\r/);
  let section = '';
  let headerVar = '';
  let units: number | null = null;
  let raw: Raw | null = null;
  const prims: CadPrim[] = [];
  const flush = (scale: number) => {
    if (!raw) return;
    const made = toPrims(raw, scale);
    raw = null;
    prims.push(...made);
  };

  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i]?.trim());
    const value = lines[i + 1]?.trim() ?? '';
    if (!Number.isFinite(code)) continue;
    if (code === 0 && value === 'SECTION') continue;
    if (code === 2 && (value === 'HEADER' || value === 'ENTITIES' || value === 'TABLES' || value === 'BLOCKS' || value === 'OBJECTS')) {
      section = value;
      continue;
    }
    if (code === 0 && value === 'ENDSEC') {
      section = '';
      continue;
    }
    if (section === 'HEADER' && code === 9) headerVar = value;
    if (section === 'HEADER' && headerVar === '$INSUNITS' && code === 70) {
      units = Number(value);
      headerVar = '';
    }
    if (section !== 'ENTITIES') continue;
    if (code === 0) {
      const scale = scaleOf(units);
      if (typeof scale !== 'number') return scale;
      flush(scale);
      if (prims.length > MAX_PRIMS) return { ok: false, error: 'The DXF is too large to import.' };
      raw = ENTITY.has(value) ? { type: value, x: [], y: [], x2: [], y2: [], n40: null, start: null, end: null, flag: 0, text: '', bulge: new Map() } : null;
      continue;
    }
    if (!raw) continue;
    if (code === 10) raw.x.push(Number(value));
    else if (code === 20) raw.y.push(Number(value));
    else if (code === 11) raw.x2.push(Number(value));
    else if (code === 21) raw.y2.push(Number(value));
    else if (code === 40 && (raw.type === 'ARC' || raw.type === 'CIRCLE' || raw.type === 'TEXT' || raw.type === 'MTEXT')) raw.n40 = Number(value);
    else if (code === 50) raw.start = Number(value);
    else if (code === 51) raw.end = Number(value);
    else if (code === 70) raw.flag = Number(value);
    else if (code === 42 && raw.type === 'LWPOLYLINE' && raw.x.length > 0) {
      const bulge = Number(value);
      if (Number.isFinite(bulge) && bulge !== 0) raw.bulge.set(raw.x.length - 1, bulge);
    }
    else if (code === 1 || code === 3) raw.text = raw.text.length > 0 ? `${raw.text} ${value}` : value;
  }
  const scale = scaleOf(units);
  if (typeof scale !== 'number') return scale;
  flush(scale);
  if (prims.length === 0) return { ok: false, error: 'The DXF has no lines to import.' };
  if (prims.length > MAX_PRIMS) return { ok: false, error: 'The DXF is too large to import.' };
  return { ok: true, prims };
}

function scaleOf(units: number | null): number | DxfParse {
  const scale = INCHES_PER_UNIT[units ?? 0];
  if (scale === undefined) return { ok: false, error: 'This DXF uses a unit Framewright does not read. Use inches, feet, millimeters, centimeters, or meters.' };
  return scale;
}

/** Normalizes DXF degrees (counter-clockwise from start to end) to a start and a sweep in (0, 2π]. */
export function dxfArcAngles(startDeg: number, endDeg: number): { start: number; sweep: number } | null {
  if (!Number.isFinite(startDeg) || !Number.isFinite(endDeg)) return null;
  const start = ((startDeg % 360) + 360) % 360;
  let sweep = (((endDeg - startDeg) % 360) + 360) % 360;
  if (sweep < 1e-9) sweep = 360;
  return { start: (start * Math.PI) / 180, sweep: (sweep * Math.PI) / 180 };
}

/** Points along a bulged segment from `a` to `b`, excluding `a` and including `b`. */
function bulgePoints(a: Vec2, b: Vec2, bulge: number): Vec2[] {
  const chord = Math.hypot(b.x - a.x, b.y - a.y);
  if (chord < 1e-9 || !Number.isFinite(bulge) || Math.abs(bulge) > 1e6) return [b];
  const theta = 4 * Math.atan(bulge);
  const ux = (b.x - a.x) / chord;
  const uy = (b.y - a.y) / chord;
  // Signed distance from the chord midpoint to the center, toward the chord's left.
  const d = ((chord / 2) * (1 - bulge * bulge)) / (2 * bulge);
  const c = { x: (a.x + b.x) / 2 - uy * d, y: (a.y + b.y) / 2 + ux * d };
  const r = Math.hypot(a.x - c.x, a.y - c.y);
  const a0 = Math.atan2(a.y - c.y, a.x - c.x);
  const steps = Math.min(BULGE_SEGMENTS, Math.max(2, Math.ceil(Math.abs(theta) / (Math.PI / 16))));
  const pts: Vec2[] = [];
  for (let k = 1; k < steps; k++) {
    const angle = a0 + (theta * k) / steps;
    pts.push({ x: c.x + r * Math.cos(angle), y: c.y + r * Math.sin(angle) });
  }
  pts.push(b);
  return pts;
}

/** Splits a long point list into polylines of at most the schema's size, sharing their joints. */
function polylines(pts: Vec2[], closed: boolean): CadPrim[] {
  if (pts.length <= MAX_POLY_POINTS) return [{ t: 'polyline', pts, closed }];
  const out: CadPrim[] = [];
  const all = closed ? [...pts, pts[0]!] : pts;
  for (let i = 0; i < all.length - 1; i += MAX_POLY_POINTS - 1) out.push({ t: 'polyline', pts: all.slice(i, i + MAX_POLY_POINTS), closed: false });
  return out;
}

function toPrims(raw: Raw, scale: number): CadPrim[] {
  if (raw.type !== 'LWPOLYLINE') {
    const prim = toPrim(raw, scale);
    return prim ? [prim] : [];
  }
  const vertices: { p: Vec2; bulge: number }[] = [];
  for (let i = 0; i < Math.min(raw.x.length, raw.y.length); i++) {
    const p = point(raw.x[i]!, raw.y[i]!, scale);
    if (p) vertices.push({ p, bulge: raw.bulge.get(i) ?? 0 });
  }
  if (vertices.length < 2 || vertices.length > MAX_POLY_POINTS) return [];
  const closed = (raw.flag & 1) === 1;
  const pts: Vec2[] = [vertices[0]!.p];
  const last = closed ? vertices.length : vertices.length - 1;
  for (let i = 0; i < last; i++) {
    const from = vertices[i]!;
    const to = vertices[(i + 1) % vertices.length]!;
    const segment = from.bulge === 0 ? [to.p] : bulgePoints(from.p, to.p, from.bulge);
    // The closing edge returns to the first vertex, which the polyline already starts at.
    if (closed && i === vertices.length - 1) segment.pop();
    pts.push(...segment);
  }
  return polylines(pts, closed);
}

function point(x: number, y: number, scale: number): Vec2 | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const p = { x: x * scale, y: y * scale };
  if (Math.abs(p.x) > MAX_COORD || Math.abs(p.y) > MAX_COORD) return null;
  return p;
}

function toPrim(raw: Raw, scale: number): CadPrim | null {
  const at = (x: number, y: number): Vec2 | null => point(x, y, scale);
  if (raw.type === 'LINE') {
    const a = at(raw.x[0] ?? NaN, raw.y[0] ?? NaN);
    const b = at(raw.x2[0] ?? NaN, raw.y2[0] ?? NaN);
    if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) < 1e-6) return null;
    return { t: 'line', a, b };
  }
  if (raw.type === 'CIRCLE' || raw.type === 'ARC') {
    const c = at(raw.x[0] ?? NaN, raw.y[0] ?? NaN);
    const r = (raw.n40 ?? 0) * scale;
    if (!c || !(r > 0) || r > 100_000) return null;
    if (raw.type === 'CIRCLE') return { t: 'arc', c, r, start: 0, sweep: Math.PI * 2 };
    if (raw.start === null || raw.end === null) return null;
    const angles = dxfArcAngles(raw.start, raw.end);
    return angles ? { t: 'arc', c, r, ...angles } : null;
  }
  const p = at(raw.x[0] ?? NaN, raw.y[0] ?? NaN);
  const text = raw.text.replace(/\\P/g, ' ').slice(0, 250).trim();
  const size = raw.n40 === null ? 6 : raw.n40 * scale;
  if (!p || text.length === 0 || !(size > 0) || size > 1000) return null;
  return { t: 'text', p, s: text, size };
}
