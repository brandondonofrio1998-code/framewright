import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkInvariants, GeometryBudgetError, loadDocument, MAX_ELEMENTS, roundForFile, serializeDocument, studCenters } from '../../src';
import { testDocument } from '../helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw JSON is edited freely to build malformed files
type Raw = Record<string, any>;

/** The v1 two-level fixture, upgraded to v2 as the audit describes. */
function fixture(): Raw {
  const raw = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'v1', 'two-levels.fwplan'), 'utf8'));
  raw.schemaVersion = 2;
  raw.catalogDefs = {};
  return raw;
}

const load = (raw: unknown, newDocId = () => 'new-doc-id') => loadDocument(JSON.stringify(raw), { newDocId });

function mustLoad(raw: unknown) {
  const r = load(raw);
  if (!r.ok) throw new Error(r.error);
  return r;
}

describe('FW-01: plan geometry is bounded at the file boundary', () => {
  it('rejects a coordinate far beyond the plan limit', () => {
    const raw = fixture();
    raw.elements['n-2'].p.x = 1e12;
    expect(load(raw)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('rejects a wall longer than the span limit even with in-range coordinates', () => {
    const raw = fixture();
    raw.elements['n-1'].p = { x: -900_000, y: 0 };
    raw.elements['n-2'].p = { x: 900_000, y: 0 };
    const r = load(raw);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/longer than/);
  });

  it('rejects an absurd garage door height', () => {
    const raw = fixture();
    raw.elements['d-1'] = { id: 'd-1', levelId: 'lvl-1', kind: 'door', style: 'garage', wallId: 'w-1', t: 60, width: 96, height: 1e9, side: 'left', hinge: 'start' };
    expect(load(raw)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('normalizes a non-unit deck direction instead of generating from it', () => {
    const raw = fixture();
    raw.elements['k-1'] = { id: 'k-1', levelId: 'lvl-1', kind: 'deck', ledger: { x: 0, y: 0 }, dir: { x: 1e6, y: 0 }, width: 120, depth: 96, side: 1 };
    const r = mustLoad(raw);
    expect(r.doc.elements['k-1']).toMatchObject({ dir: { x: 1, y: 0 } });
    expect(r.repairs.some((line) => /deck k-1/.test(line))).toBe(true);
  });

  it('rejects more elements than the plan limit', () => {
    const raw = fixture();
    for (let i = 0; i <= MAX_ELEMENTS; i++) raw.elements[`t-${i}`] = { id: `t-${i}`, levelId: 'lvl-1', kind: 'text', p: { x: 0, y: 0 }, text: 'x', size: 6 };
    expect(load(raw)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('stops a single framing run before it allocates without bound', () => {
    expect(() => studCenters(1e12)).toThrow(GeometryBudgetError);
    expect(() => studCenters(100, 0)).toThrow(GeometryBudgetError);
    expect(studCenters(96)).toHaveLength(7);
  });

  it('still opens an ordinary plan', () => {
    expect(mustLoad(fixture()).repairs).toEqual([]);
  });
});

describe('FW-03: a successful load is always a valid document', () => {
  it('rejects a plan with no levels', () => {
    const raw = fixture();
    raw.levels = {};
    raw.levelOrder = ['lvl-1'];
    expect(load(raw)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('removes a missing insulation reference and says so', () => {
    const raw = fixture();
    raw.elements['w-1'].insulationId = 'missing';
    const r = mustLoad(raw);
    expect(r.doc.elements['w-1']).not.toHaveProperty('insulationId');
    expect(r.repairs.join('\n')).toMatch(/insulation/);
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('rejects the inherited name %s as an id', (name) => {
    const raw = fixture();
    raw.elements['w-1'].typeId = name;
    expect(load(raw)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('rejects an invalid core range', () => {
    const raw = fixture();
    const typeId = raw.elements['w-1'].typeId;
    raw.wallTypes[typeId].coreIndex = [0, 99];
    expect(load(raw)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('rejects two entries that claim the same id', () => {
    const raw = fixture();
    raw.elements['copy'] = { ...raw.elements['n-1'] };
    const r = load(raw);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/both claim the id n-1/);
  });

  it('every successful load passes the invariants and saves and reopens', () => {
    const raw = fixture();
    raw.elements['w-1'].insulationId = 'missing';
    const r = mustLoad(raw);
    expect(checkInvariants(r.doc)).toEqual([]);
    expect(mustLoad(JSON.parse(serializeDocument(r.doc))).doc).toEqual(r.doc);
  });
});

describe('FW-15: every opened document has an id the main process accepts', () => {
  it.each(['doc with spaces', 'doc_underscore', '../escape', 'a'.repeat(64) + '_'])('replaces the unsafe id %j', (id) => {
    const raw = fixture();
    raw.meta.id = id;
    const r = mustLoad(raw);
    expect(r.doc.meta.id).toBe('new-doc-id');
    expect(r.repairs.join('\n')).toMatch(/new document id/);
  });

  it('keeps a safe id', () => {
    expect(mustLoad(fixture()).doc.meta.id).toBe('3f0c2a4e-1b7d-4c55-9a51-0d6f3e2b9c01');
  });
});

describe('FW-16: serialization never turns a valid value into an invalid one', () => {
  it('keeps a tiny positive grid spacing instead of rounding it to zero', () => {
    const doc = testDocument();
    const tiny = { ...doc, settings: { ...doc.settings, gridSpacing: 0.0000001 } };
    const r = mustLoad(JSON.parse(serializeDocument(tiny)));
    expect(r.doc.settings.gridSpacing).toBeGreaterThan(0);
  });

  it('rounds ordinary values and normalizes -0', () => {
    expect(roundForFile(97.12500000042)).toBe(97.125);
    expect(Object.is(roundForFile(-0), 0)).toBe(true);
    expect(roundForFile(1e-7)).toBe(1e-7);
    expect(roundForFile(1e300)).toBe(1e300);
  });

  it('refuses to write a non-finite number', () => {
    expect(() => roundForFile(Number.POSITIVE_INFINITY)).toThrow(/non-finite/);
  });
});
