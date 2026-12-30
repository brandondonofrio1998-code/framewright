import type { Draft } from 'immer';
import { gableOnLevel, DEFAULT_OVERHANG, DEFAULT_PITCH, type GableSlope } from '../roofs/gable';
import { definedPitches, hipOnLevel, type HipPitches } from '../roofs/hip';
import type { RoofRecipe } from '../roofs/follow';
import type { Id, PlanDocument, RoofPlane } from '../model/schema';
import { CommandError, defineCommand, type CommandContext } from './history';

export interface BuildRoof {
  levelId: Id;
  pitch?: number;
  overhang?: number;
}

export interface BuildHip extends BuildRoof {
  /** Per-side pitch. A side left out uses `pitch`. */
  pitches?: HipPitches;
}

type StoredRecipe = NonNullable<RoofPlane['recipe']>;

function place(doc: Draft<PlanDocument>, levelId: Id, planes: readonly GableSlope[], recipe: StoredRecipe, ctx: CommandContext): Id[] {
  for (const el of Object.values(doc.elements)) {
    if (el.kind === 'roofPlane' && el.levelId === levelId) delete doc.elements[el.id];
  }
  const ids: Id[] = [];
  for (const plane of planes) {
    const id = ctx.newId();
    const roof: RoofPlane = { id, kind: 'roofPlane', levelId, ...plane, recipe: { ...recipe, ...(recipe.pitches ? { pitches: { ...recipe.pitches } } : {}) } };
    doc.elements[id] = roof;
    ids.push(id);
  }
  return ids;
}

export const buildRoof = defineCommand<BuildRoof, Id[]>({
  label: () => 'Build Roof',
  run: (doc, { levelId, pitch, overhang }, ctx) => {
    if (!doc.levels[levelId]) throw new CommandError('That level no longer exists.');
    const recipe: StoredRecipe = { kind: 'gable', pitch: pitch ?? DEFAULT_PITCH, overhang: overhang ?? DEFAULT_OVERHANG };
    const built = gableOnLevel(doc, levelId, recipe.pitch, recipe.overhang);
    if (!built.ok) throw new CommandError(built.error);
    return place(doc, levelId, built.roof.planes, recipe, ctx);
  },
});

export const buildHip = defineCommand<BuildHip, Id[]>({
  label: () => 'Build Hip Roof',
  run: (doc, { levelId, pitch, overhang, pitches }, ctx) => {
    if (!doc.levels[levelId]) throw new CommandError('That level no longer exists.');
    const recipe: StoredRecipe = { kind: 'hip', pitch: pitch ?? DEFAULT_PITCH, overhang: overhang ?? DEFAULT_OVERHANG, ...(pitches ? { pitches: { ...pitches } } : {}) };
    const built = hipOnLevel(doc, levelId, recipe.pitch, recipe.overhang, definedPitches(recipe.pitches));
    if (!built.ok) throw new CommandError(built.error);
    return place(doc, levelId, built.roof.planes, recipe, ctx);
  },
});

export const roofCommands = {
  'roof.build': buildRoof,
  'roof.hip': buildHip,
};

/**
 * Rebuilds roofs captured before a wall, level or assembly edit. When the walls no longer support the
 * roof, the old planes stay but are marked out of date (and keep their recipe, so a later edit that
 * closes the outline again rebuilds them).
 */
export function applyRoofRecipes(doc: Draft<PlanDocument>, recipes: readonly RoofRecipe[], ctx: CommandContext): void {
  for (const recipe of recipes) {
    const kind = recipe.kind;
    const built =
      kind === 'gable'
        ? gableOnLevel(doc, recipe.levelId, recipe.pitch, recipe.overhang)
        : kind === 'hip'
          ? hipOnLevel(doc, recipe.levelId, recipe.pitch, recipe.overhang, recipe.pitches)
          : null;
    if (kind && built?.ok) {
      const stored: StoredRecipe = { kind, pitch: recipe.pitch, overhang: recipe.overhang, ...(kind === 'hip' && Object.keys(recipe.pitches).length > 0 ? { pitches: { ...recipe.pitches } } : {}) };
      if (!sameRoof(doc, recipe.levelId, built.roof.planes, stored)) place(doc, recipe.levelId, built.roof.planes, stored, ctx);
      continue;
    }
    for (const el of Object.values(doc.elements)) if (el.kind === 'roofPlane' && el.levelId === recipe.levelId) el.stale = true;
  }
}

/** True when the level's roof already is exactly these planes, so an edit that does not move the roof leaves it alone. */
function sameRoof(doc: PlanDocument, levelId: Id, planes: readonly GableSlope[], recipe: StoredRecipe): boolean {
  const current = Object.values(doc.elements).filter((el): el is RoofPlane => el.kind === 'roofPlane' && el.levelId === levelId);
  if (current.length !== planes.length || current.some((plane) => plane.stale)) return false;
  const key = (plane: GableSlope) => JSON.stringify({ ...plane, recipe: undefined, id: undefined, levelId: undefined, kind: undefined, stale: undefined });
  const have = current.map((plane) => key(plane)).sort();
  const want = planes.map((plane) => key(plane)).sort();
  return have.every((k, i) => k === want[i]) && current.every((plane) => JSON.stringify(plane.recipe) === JSON.stringify(recipe));
}
export type RoofCommands = typeof roofCommands;
