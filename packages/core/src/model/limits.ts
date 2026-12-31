/**
 * Physical and workload limits shared by the file schema, the invariant checker and the commands.
 * A plan from disk must meet the same limits as one built by commands, so derived geometry
 * (studs, joists, mesh parts, PDF curves) stays bounded however the plan was made.
 */

/** Largest absolute plan coordinate, inches (about 15.8 miles). */
export const MAX_COORD = 1_000_000;
/** Longest single wall and widest foundation, roof or lot span, inches (about 1.6 miles). */
export const MAX_SPAN = 100_000;
/** Largest height, thickness or explicit length a plan may hold, inches. */
export const MAX_LENGTH = 100_000;
/** Largest door or window dimension, inches. */
export const MAX_OPENING = 10_000;
/** Most elements in one plan. */
export const MAX_ELEMENTS = 100_000;
/** Total wall centerline length in one plan, inches (200,000 feet). */
export const MAX_TOTAL_WALL_LENGTH = 2_400_000;
/** Most reference-drawing primitives across every imported DXF in a plan. */
export const MAX_CAD_PRIMS = 200_000;
/** Most centers one framing run (studs, joists, deck boards) may produce. */
export const MAX_RUN_CENTERS = 20_000;
/** Most Bézier segments one arc may be drawn with. */
export const MAX_ARC_SEGMENTS = 64;
/** Tolerance for a direction vector to count as unit length. */
export const UNIT_EPS = 1e-6;

/** Thrown when derived geometry would exceed a workload limit. Callers show the message instead of hanging. */
export class GeometryBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeometryBudgetError';
  }
}

/** Property names every plain object inherits. They can never be plan ids, so `record[id]` cannot find a prototype member. */
const INHERITED = new Set(Object.getOwnPropertyNames(Object.prototype));

export function isReservedId(id: string): boolean {
  return INHERITED.has(id);
}

/** Own-property lookup for id-keyed records. */
export function own<T>(record: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.hasOwn(record, id) ? record[id] : undefined;
}
