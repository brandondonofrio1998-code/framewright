import { distance, projectOnSegment } from '../geometry/vec2';
import { deviceOnWall } from '../electrical/devices';
import type { Electrical, Element, Id, Opening, PlanDocument, Plumbing, Vec2, Wall } from '../model/schema';
import { isOpening } from '../openings/openings';

/** Electrical devices and plumbing fixtures that sit on a wall face. */
export type WallUtility = Electrical | Plumbing;

const EPS = 1e-3;
const ON_WALL = 1e-2;
/** Clear distance a wall device keeps from the side of a door or window, inches. */
export const UTILITY_OPENING_CLEARANCE = 3;

export function isHostedUtility(el: Element | undefined): el is WallUtility & { hostWallId: Id } {
  return (el?.kind === 'electrical' || el?.kind === 'plumbing') && typeof el.hostWallId === 'string';
}

function pointOf(doc: PlanDocument, id: Id): Vec2 | undefined {
  const node = Object.hasOwn(doc.elements, id) ? doc.elements[id] : undefined;
  return node?.kind === 'wallNode' ? node.p : undefined;
}

function hostLength(doc: PlanDocument, wall: Wall): number {
  const a = pointOf(doc, wall.a);
  const b = pointOf(doc, wall.b);
  return a && b ? distance(a, b) : 0;
}

/** The door or window a device at `t` along the wall would sit in, if any. */
export function openingAt(doc: PlanDocument, wallId: Id, t: number, ignore?: Id): Opening | undefined {
  for (const el of Object.values(doc.elements)) {
    if (!isOpening(el) || el.wallId !== wallId || el.id === ignore) continue;
    if (Math.abs(el.t - t) < el.width / 2 + UTILITY_OPENING_CLEARANCE - EPS) return el;
  }
  return undefined;
}

/** Why a utility at `hostT` cannot be on `wall`, or null when it fits. */
export function utilityFitError(doc: PlanDocument, wall: Wall, hostT: number): string | null {
  const length = hostLength(doc, wall);
  if (!(hostT >= -EPS && hostT <= length + EPS)) return 'is off the end of its wall';
  if (openingAt(doc, wall.id, hostT)) return 'is in a door or a window';
  return null;
}

/** Where each hosted utility sat before a wall edit. */
export interface UtilityAnchor {
  hostWallId: Id;
  a: Id;
  b: Id;
  pa: Vec2;
  pb: Vec2;
  hostT: number;
  /** The point on the centerline under the device, so a split wall can be found again. */
  at: Vec2;
}

export function snapshotUtilities(doc: PlanDocument): Map<Id, UtilityAnchor> {
  const anchors = new Map<Id, UtilityAnchor>();
  for (const el of Object.values(doc.elements)) {
    if (!isHostedUtility(el) || el.hostT === undefined) continue;
    const wall = Object.hasOwn(doc.elements, el.hostWallId) ? doc.elements[el.hostWallId] : undefined;
    if (wall?.kind !== 'wall') continue;
    const pa = pointOf(doc, wall.a);
    const pb = pointOf(doc, wall.b);
    if (!pa || !pb) continue;
    const len = distance(pa, pb);
    const k = len > 0 ? el.hostT / len : 0;
    anchors.set(el.id, { hostWallId: wall.id, a: wall.a, b: wall.b, pa: { ...pa }, pb: { ...pb }, hostT: el.hostT, at: { x: pa.x + (pb.x - pa.x) * k, y: pa.y + (pb.y - pa.y) * k } });
  }
  return anchors;
}

function wallThrough(doc: PlanDocument, levelId: Id, p: Vec2, prefer: Id): { wall: Wall; t: number } | null {
  const walls = Object.values(doc.elements).filter((el): el is Wall => el.kind === 'wall' && el.levelId === levelId);
  walls.sort((x, y) => Number(y.id === prefer) - Number(x.id === prefer));
  for (const wall of walls) {
    const a = pointOf(doc, wall.a);
    const b = pointOf(doc, wall.b);
    if (!a || !b) continue;
    const hit = projectOnSegment(p, a, b);
    if (hit.distance <= ON_WALL) return { wall, t: distance(a, hit.point) };
  }
  return null;
}

/** The nearest spot to `t` on the wall that is clear of its doors and windows, or null if there is none. */
function clearSpot(doc: PlanDocument, wall: Wall, t: number): number | null {
  const length = hostLength(doc, wall);
  let at = Math.min(Math.max(t, 0), length);
  for (let i = 0; i < 8; i++) {
    const blocking = openingAt(doc, wall.id, at);
    if (!blocking) return at;
    const reach = blocking.width / 2 + UTILITY_OPENING_CLEARANCE;
    const left = blocking.t - reach;
    const right = blocking.t + reach;
    const candidates = [left, right].filter((s) => s >= 0 && s <= length && !openingAt(doc, wall.id, s));
    if (candidates.length === 0) {
      at = at - left < right - at ? left : right;
      if (at < 0 || at > length) return null;
      continue;
    }
    return candidates.reduce((best, s) => (Math.abs(s - t) < Math.abs(best - t) ? s : best));
  }
  return null;
}

/**
 * Wall devices and fixtures follow their wall the way doors do: a moved wall carries them, a moved end
 * keeps their distance from the end that stayed, a split wall hands each to the piece under it, and they
 * slide clear of a door or window that now covers them. One whose wall is gone, or that no longer fits,
 * is removed with the wall (the whole edit is one undo step). Returns the ids removed.
 */
export function reconcileUtilities(doc: PlanDocument, before: Map<Id, UtilityAnchor>): Id[] {
  const removed: Id[] = [];
  for (const el of Object.values(doc.elements)) {
    if (!isHostedUtility(el)) continue;
    const anchor = before.get(el.id);
    const current = Object.hasOwn(doc.elements, el.hostWallId) ? doc.elements[el.hostWallId] : undefined;
    let wall = current?.kind === 'wall' ? current : undefined;
    let t = el.hostT ?? anchor?.hostT ?? 0;

    if (anchor && wall && wall.a === anchor.a && wall.b === anchor.b) {
      const pa = pointOf(doc, wall.a)!;
      const pb = pointOf(doc, wall.b)!;
      const len = distance(pa, pb);
      const movedA = distance(pa, anchor.pa) > EPS;
      const movedB = distance(pb, anchor.pb) > EPS;
      const oldLen = distance(anchor.pa, anchor.pb);
      if (movedA && !movedB) t = len - (oldLen - anchor.hostT);
      else if (movedA && movedB && Math.abs(len - oldLen) > EPS) t = oldLen > 0 ? (anchor.hostT / oldLen) * len : len / 2;
    } else if (anchor) {
      const found = wallThrough(doc, el.levelId, anchor.at, el.hostWallId);
      if (found) {
        wall = found.wall;
        t = found.t;
      } else wall = undefined;
    }

    const spot = wall && wall.levelId === el.levelId ? clearSpot(doc, wall, t) : null;
    const posed = wall && spot !== null ? deviceOnWall(doc, wall, spot, el.side ?? 'left') : null;
    if (!wall || spot === null || !posed) {
      delete doc.elements[el.id];
      removed.push(el.id);
      continue;
    }
    el.hostWallId = wall.id;
    el.hostT = spot;
    el.p = posed.p;
  }
  return removed;
}
