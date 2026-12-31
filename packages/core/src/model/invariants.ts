import { produce } from 'immer';
import { hostWallHeight, openingHead, OPENING_EPS, openingsOnWall, overlappingOpenings, separateOpenings } from '../openings/openings';
import { fitStairsToLevels, stairConnectionProblem } from '../stairs/straight';
import { reconcileUtilities, utilityFitError } from '../walls/hosted';
import { lookLength, MIN_LOOK } from '../view/walk';
import { ELEVATION_EPS, restackLevels, stackedElevation } from './levels';
import { MAX_SPAN, MAX_TOTAL_WALL_LENGTH, own, UNIT_EPS } from './limits';
import type { Id, PlanDocument, Vec2, Wall, WallNode } from './schema';

export const LENGTH_EPS = 1e-4;

function wallLength(a: WallNode, b: WallNode): number {
  return Math.hypot(b.p.x - a.p.x, b.p.y - a.p.y);
}

function hostLength(doc: PlanDocument, wall: Wall): number {
  const a = own(doc.elements, wall.a);
  const b = own(doc.elements, wall.b);
  return a?.kind === 'wallNode' && b?.kind === 'wallNode' ? wallLength(a, b) : 0;
}

function span(points: readonly Vec2[]): number {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return Math.max(x1 - x0, y1 - y0, 0);
}

const isUnit = (v: Vec2) => Math.abs(Math.hypot(v.x, v.y) - 1) <= UNIT_EPS * 100;

/** Thrown by `repairInvariants` when a file is ambiguous in a way that cannot be fixed without guessing. */
export class UnrepairableError extends Error {}

/** Returns human-readable descriptions of every broken invariant (empty = valid). */
export function checkInvariants(doc: PlanDocument): string[] {
  const problems: string[] = [];
  const levelIds = Object.keys(doc.levels);

  for (const [key, level] of Object.entries(doc.levels)) if (key !== level.id) problems.push(`level key ${key} != id ${level.id}`);
  for (const [key, type] of Object.entries(doc.wallTypes)) if (key !== type.id) problems.push(`wall type key ${key} != id ${type.id}`);
  for (const [key, mat] of Object.entries(doc.materials)) if (key !== mat.id) problems.push(`material key ${key} != id ${mat.id}`);
  for (const [key, def] of Object.entries(doc.catalogDefs)) if (key !== def.id) problems.push(`catalog def key ${key} != id ${def.id}`);
  for (const [key, el] of Object.entries(doc.elements)) if (key !== el.id) problems.push(`element key ${key} != id ${el.id}`);
  if (doc.layerSets) {
    const ids = doc.layerSets.map((set) => set.id);
    if (new Set(ids).size !== ids.length) problems.push('layer sets repeat an id');
    if (doc.activeLayerSet && !ids.includes(doc.activeLayerSet)) problems.push('the active layer set is missing');
  } else if (doc.activeLayerSet) problems.push('the active layer set is missing');

  if (doc.levelOrder.length === 0) problems.push('document has no levels');
  if (new Set(doc.levelOrder).size !== doc.levelOrder.length) problems.push('levelOrder has duplicates');
  if (doc.levelOrder.length !== levelIds.length || doc.levelOrder.some((id) => !own(doc.levels, id))) {
    problems.push('levelOrder does not match levels');
  }
  for (let i = 1; i < doc.levelOrder.length; i++) {
    const below = own(doc.levels, doc.levelOrder[i - 1] ?? '');
    const level = own(doc.levels, doc.levelOrder[i] ?? '');
    if (below && level && Math.abs(level.elevation - stackedElevation(below, level)) > ELEVATION_EPS) {
      problems.push(`level ${level.name} is not stacked on ${below.name}`);
    }
  }

  for (const type of Object.values(doc.wallTypes)) {
    for (const layer of type.layers) if (!own(doc.materials, layer.materialId)) problems.push(`wall type ${type.name} uses missing material`);
    const [first, last] = type.coreIndex;
    if (first > last || last >= type.layers.length) problems.push(`wall type ${type.name} has an invalid core range`);
  }

  const usedNodes = new Set<Id>();
  let totalWallLength = 0;
  for (const el of Object.values(doc.elements)) {
    if (!own(doc.levels, el.levelId)) problems.push(`${el.kind} ${el.id} is on missing level`);
    if (el.kind !== 'wall') continue;
    const a = own(doc.elements, el.a);
    const b = own(doc.elements, el.b);
    usedNodes.add(el.a).add(el.b);
    if (a?.kind !== 'wallNode' || b?.kind !== 'wallNode') {
      problems.push(`wall ${el.id} references a missing node`);
      continue;
    }
    if (el.a === el.b) problems.push(`wall ${el.id} starts and ends at the same node`);
    else if (wallLength(a, b) <= LENGTH_EPS) problems.push(`wall ${el.id} has zero length`);
    else if (wallLength(a, b) > MAX_SPAN) problems.push(`wall ${el.id} is longer than ${MAX_SPAN} inches`);
    totalWallLength += wallLength(a, b);
    if (a.levelId !== el.levelId || b.levelId !== el.levelId) problems.push(`wall ${el.id} uses nodes from another level`);
    if (el.insulationId && own(doc.materials, el.insulationId)?.category !== 'insulation') problems.push(`wall ${el.id} has invalid insulation`);
    if (!own(doc.wallTypes, el.typeId)) problems.push(`wall ${el.id} has missing wall type`);
  }
  if (totalWallLength > MAX_TOTAL_WALL_LENGTH) problems.push('the plan has more wall than Framewright can frame');
  for (const el of Object.values(doc.elements)) {
    if (el.kind !== 'wall') continue;
    for (const [x, y] of overlappingOpenings(openingsOnWall(doc, el.id))) problems.push(`${x.kind} ${x.id} overlaps ${y.kind} ${y.id}`);
  }
  for (const el of Object.values(doc.elements)) {
    if (el.kind === 'wallNode' && !usedNodes.has(el.id)) problems.push(`wall node ${el.id} is not used by any wall`);
    if (el.kind === 'dimension') {
      for (const end of [el.a, el.b]) {
        if (end.nodeId === undefined) continue;
        const node = own(doc.elements, end.nodeId);
        if (node?.kind !== 'wallNode' || node.levelId !== el.levelId) problems.push(`dimension ${el.id} references a missing node`);
      }
    }
    if (el.kind === 'door' || el.kind === 'window') {
      const wall = own(doc.elements, el.wallId);
      if (wall?.kind !== 'wall' || wall.levelId !== el.levelId) {
        problems.push(`${el.kind} ${el.id} references a missing wall`);
        continue;
      }
      const length = hostLength(doc, wall);
      if (el.t - el.width / 2 < -LENGTH_EPS * 10 || el.t + el.width / 2 > length + LENGTH_EPS * 10) {
        problems.push(`${el.kind} ${el.id} extends past its wall`);
      }
      if (openingHead(el) > hostWallHeight(doc, wall) + OPENING_EPS) problems.push(`${el.kind} ${el.id} is taller than its wall`);
    }
    if (el.kind === 'object') {
      if (!own(doc.catalogDefs, el.defId)) problems.push(`object ${el.id} references a missing catalog item`);
      if (el.hostWallId !== undefined) {
        const wall = own(doc.elements, el.hostWallId);
        if (wall?.kind !== 'wall' || wall.levelId !== el.levelId) problems.push(`object ${el.id} references a missing wall`);
      }
    }
    if (el.kind === 'camera' && lookLength(el.eye, el.target) < MIN_LOOK) problems.push(`camera ${el.id} has no look direction`);
    if (el.kind === 'roofPlane' && Math.hypot(el.up.x, el.up.y) < 0.5) problems.push(`roof ${el.id} has no slope direction`);
    if (el.kind === 'foundation' && !own(doc.materials, el.materialId)) problems.push(`foundation ${el.id} references a missing material`);
    if (el.kind === 'stair') {
      if (!isUnit(el.dir) || (el.landing && !isUnit(el.landing.dir))) problems.push(`stair ${el.id} has no direction`);
      const problem = stairConnectionProblem(doc, el);
      if (problem) problems.push(`stair ${el.id} ${problem}`);
    }
    if (el.kind === 'deck' && !isUnit(el.dir)) problems.push(`deck ${el.id} has no direction`);
    if (el.kind === 'roofPlane' && span(el.polygon) > MAX_SPAN) problems.push(`roof ${el.id} is too large`);
    if (el.kind === 'foundation' && span(el.polygon) > MAX_SPAN) problems.push(`foundation ${el.id} is too large`);
    if (el.kind === 'site' && el.points && span(el.points) > MAX_SPAN) problems.push(`site ${el.id} is too large`);
    if (el.kind === 'electrical' && el.hostWallId) {
      const wall = own(doc.elements, el.hostWallId);
      if (wall?.kind !== 'wall' || wall.levelId !== el.levelId) problems.push(`electrical ${el.id} references a missing wall`);
      else if (el.hostT === undefined || !el.side) problems.push(`electrical ${el.id} is missing its place on the wall`);
      else {
        const misfit = utilityFitError(doc, wall, el.hostT);
        if (misfit) problems.push(`electrical ${el.id} ${misfit}`);
      }
    }
    if (el.kind === 'plumbing' && el.hostWallId) {
      const wall = own(doc.elements, el.hostWallId);
      if (wall?.kind !== 'wall' || wall.levelId !== el.levelId) problems.push(`plumbing ${el.id} references a missing wall`);
      else if (el.hostT === undefined || !el.side) problems.push(`plumbing ${el.id} is missing its place on the wall`);
      else {
        const misfit = utilityFitError(doc, wall, el.hostT);
        if (misfit) problems.push(`plumbing ${el.id} ${misfit}`);
      }
    }
    if (el.kind === 'site' && (el.role === 'lot' || el.role === 'contour') && (el.points?.length ?? 0) < 3) problems.push(`lot ${el.id} needs corners`);
    if (el.kind === 'site' && el.role === 'contour' && el.grade === undefined) problems.push(`contour ${el.id} needs a grade`);
    if (el.kind === 'site' && el.role === 'north' && !el.p) problems.push(`north arrow ${el.id} needs a point`);
  }
  return problems;
}

export interface RepairResult {
  doc: PlanDocument;
  repairs: string[];
}

/**
 * Fixes what can be fixed without guessing user intent, and reports each fix.
 * Used when loading files. Commands must never rely on this.
 */
export function repairInvariants(input: PlanDocument): RepairResult {
  const repairs: string[] = [];
  const doc = produce(input, (d) => {
    for (const table of [d.levels, d.wallTypes, d.materials, d.catalogDefs, d.elements] as Record<string, { id: string }>[]) {
      const entries = Object.entries(table);
      const claimed = new Map<string, string>();
      for (const [key, value] of entries) {
        const other = claimed.get(value.id);
        if (other !== undefined) throw new UnrepairableError(`Entries ${other} and ${key} both claim the id ${value.id}.`);
        claimed.set(value.id, key);
      }
      for (const [key, value] of entries) {
        if (key !== value.id) {
          delete table[key];
          repairs.push(`Re-keyed ${value.id}`);
        }
      }
      for (const [key, value] of entries) if (key !== value.id) table[value.id] = value;
    }

    const known = d.levelOrder.filter((id, i) => own(d.levels, id) && d.levelOrder.indexOf(id) === i);
    const missing = Object.values(d.levels)
      .filter((l) => !known.includes(l.id))
      .sort((x, y) => x.elevation - y.elevation)
      .map((l) => l.id);
    if (known.length !== d.levelOrder.length || missing.length > 0) {
      d.levelOrder = [...known, ...missing];
      repairs.push('Rebuilt level order');
    }
    const before = d.levelOrder.map((id) => own(d.levels, id)?.elevation);
    restackLevels(d.levels, d.levelOrder);
    if (d.levelOrder.some((id, i) => Math.abs((own(d.levels, id)?.elevation ?? 0) - (before[i] ?? 0)) > ELEVATION_EPS)) {
      repairs.push('Restacked level elevations');
    }

    for (const el of Object.values(d.elements)) {
      if (!own(d.levels, el.levelId)) {
        delete d.elements[el.id];
        repairs.push(`Removed ${el.kind} ${el.id} on a missing level`);
      }
    }
    const fallbackType = Object.keys(d.wallTypes)[0];
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'wall') continue;
      const wall = el as Wall;
      const a = own(d.elements, wall.a);
      const b = own(d.elements, wall.b);
      const broken =
        a?.kind !== 'wallNode' ||
        b?.kind !== 'wallNode' ||
        wall.a === wall.b ||
        a.levelId !== wall.levelId ||
        b.levelId !== wall.levelId ||
        wallLength(a, b) <= LENGTH_EPS;
      if (broken) {
        delete d.elements[wall.id];
        repairs.push(`Removed invalid wall ${wall.id}`);
      } else if (!own(d.wallTypes, wall.typeId)) {
        if (fallbackType === undefined) {
          delete d.elements[wall.id];
          repairs.push(`Removed wall ${wall.id} with no wall type available`);
        } else {
          wall.typeId = fallbackType;
          repairs.push(`Assigned a default wall type to wall ${wall.id}`);
        }
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind === 'wall' && el.insulationId !== undefined && own(d.materials, el.insulationId)?.category !== 'insulation') {
        delete el.insulationId;
        repairs.push(`Removed missing insulation from wall ${el.id}`);
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'deck') continue;
      const len = Math.hypot(el.dir.x, el.dir.y);
      if (len < 0.5) {
        delete d.elements[el.id];
        repairs.push(`Removed deck ${el.id} with no direction`);
      } else if (Math.abs(len - 1) > UNIT_EPS) {
        el.dir = { x: el.dir.x / len, y: el.dir.y / len };
        repairs.push(`Normalized the direction of deck ${el.id}`);
      }
    }
    const used = new Set<string>();
    for (const el of Object.values(d.elements)) if (el.kind === 'wall') used.add(el.a).add(el.b);
    for (const el of Object.values(d.elements)) {
      if (el.kind === 'wallNode' && !used.has(el.id)) {
        delete d.elements[el.id];
        repairs.push(`Removed unused wall node ${el.id}`);
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'dimension') continue;
      for (const end of [el.a, el.b]) {
        if (end.nodeId === undefined) continue;
        const node = own(d.elements, end.nodeId);
        if (node?.kind !== 'wallNode' || node.levelId !== el.levelId) {
          delete end.nodeId;
          repairs.push(`Detached dimension ${el.id} from a missing wall node`);
        }
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'door' && el.kind !== 'window') continue;
      const wall = own(d.elements, el.wallId);
      const length = wall?.kind === 'wall' && wall.levelId === el.levelId ? hostLength(d, wall) : 0;
      if (el.width > length + LENGTH_EPS) {
        delete d.elements[el.id];
        repairs.push(`Removed ${el.kind} ${el.id} that no longer fits a wall`);
        continue;
      }
      const t = Math.min(Math.max(el.t, el.width / 2), length - el.width / 2);
      if (Math.abs(t - el.t) > LENGTH_EPS) {
        el.t = t;
        repairs.push(`Moved ${el.kind} ${el.id} back within its wall`);
      }
      const top = wall?.kind === 'wall' ? hostWallHeight(d as PlanDocument, wall) : 0;
      if (openingHead(el) > top + OPENING_EPS) {
        if (el.kind === 'window' && el.height <= top) el.sill = top - el.height;
        else if (el.kind === 'window') {
          el.sill = 0;
          el.height = top;
        } else el.height = top;
        repairs.push(`Lowered ${el.kind} ${el.id} to fit under the top of its wall`);
      }
    }
    const placedAt = new Map(Object.values(d.elements).flatMap((el) => (el.kind === 'door' || el.kind === 'window' ? [[el.id, el.t] as const] : [])));
    for (const id of separateOpenings(d as PlanDocument)) repairs.push(`Removed opening ${id} that overlapped another on a wall too short for both`);
    for (const [id, t] of placedAt) {
      const el = own(d.elements, id);
      if (el && (el.kind === 'door' || el.kind === 'window') && Math.abs(el.t - t) > LENGTH_EPS) repairs.push(`Moved ${el.kind} ${id} off an overlapping opening`);
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'object') continue;
      if (!own(d.catalogDefs, el.defId)) {
        delete d.elements[el.id];
        repairs.push(`Removed object ${el.id} with a missing catalog item`);
        continue;
      }
      if (el.hostWallId !== undefined) {
        const wall = own(d.elements, el.hostWallId);
        if (wall?.kind !== 'wall' || wall.levelId !== el.levelId) {
          delete el.hostWallId;
          delete el.hostT;
          delete el.side;
          repairs.push(`Detached object ${el.id} from a missing wall`);
        }
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'electrical' || !el.hostWallId) continue;
      const wall = own(d.elements, el.hostWallId);
      if (wall?.kind !== 'wall' || wall.levelId !== el.levelId) {
        delete el.hostWallId;
        delete el.hostT;
        delete el.side;
        repairs.push(`Detached electrical ${el.id} from a missing wall`);
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'plumbing' || !el.hostWallId) continue;
      const wall = own(d.elements, el.hostWallId);
      if (wall?.kind !== 'wall' || wall.levelId !== el.levelId) {
        delete el.hostWallId;
        delete el.hostT;
        delete el.side;
        repairs.push(`Detached plumbing ${el.id} from a missing wall`);
      }
    }
    for (const el of Object.values(d.elements)) {
      if ((el.kind === 'electrical' || el.kind === 'plumbing') && el.hostWallId && (el.hostT === undefined || !el.side)) {
        delete el.hostWallId;
        delete el.hostT;
        delete el.side;
        repairs.push(`Detached ${el.kind} ${el.id} with no place on its wall`);
      }
    }
    for (const id of reconcileUtilities(d as PlanDocument, new Map())) repairs.push(`Removed a wall device or fixture (${id}) that no longer fit its wall`);
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'camera') continue;
      if (lookLength(el.eye, el.target) < MIN_LOOK) {
        delete d.elements[el.id];
        repairs.push(`Removed camera ${el.id} with no look direction`);
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'roofPlane') continue;
      const len = Math.hypot(el.up.x, el.up.y);
      if (len < 0.5) {
        delete d.elements[el.id];
        repairs.push(`Removed roof ${el.id} with no slope direction`);
      } else if (Math.abs(len - 1) > 1e-6) {
        el.up = { x: el.up.x / len, y: el.up.y / len };
        repairs.push(`Normalized the slope of roof ${el.id}`);
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'foundation') continue;
      if (el.polygon.length < 3 || !own(d.materials, el.materialId)) {
        delete d.elements[el.id];
        repairs.push(`Removed foundation ${el.id}`);
      }
    }
    for (const el of Object.values(d.elements)) {
      if (el.kind !== 'stair') continue;
      const len = Math.hypot(el.dir.x, el.dir.y);
      const target = own(d.levels, el.toLevelId);
      if (len < 0.5 || !target || target.id === el.levelId) {
        delete d.elements[el.id];
        repairs.push(`Removed stair ${el.id}`);
      } else {
        if (Math.abs(len - 1) > UNIT_EPS) {
          el.dir = { x: el.dir.x / len, y: el.dir.y / len };
          repairs.push(`Normalized the direction of stair ${el.id}`);
        }
        const landing = el.landing;
        if (landing) {
          const l = Math.hypot(landing.dir.x, landing.dir.y);
          if (l < 0.5) {
            delete d.elements[el.id];
            repairs.push(`Removed stair ${el.id}`);
          } else if (Math.abs(l - 1) > UNIT_EPS) landing.dir = { x: landing.dir.x / l, y: landing.dir.y / l };
        }
      }
    }
    // Stairs saved before levels changed (or by an older version) are fitted to the stack, or removed.
    const stairsBefore = new Map(Object.values(d.elements).flatMap((el) => (el.kind === 'stair' ? [[el.id, JSON.stringify(el)] as const] : [])));
    for (const { stair, error } of fitStairsToLevels(d as PlanDocument)) {
      delete d.elements[stair.id];
      stairsBefore.delete(stair.id);
      repairs.push(`Removed stair ${stair.id}: ${error}`);
    }
    for (const [id, before] of stairsBefore) if (JSON.stringify(own(d.elements, id)) !== before) repairs.push(`Refitted stair ${id} to the floor above`);
  });
  return { doc, repairs };
}
