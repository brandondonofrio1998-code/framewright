# Framewright plan file format

A Framewright plan is one UTF-8 JSON file, normally with the extension `.fwplan`. The format is Framewright's own and is unrelated to any other program's files. The schema in code is `packages/core/src/model/schema.ts`, which is authoritative if this page and the code ever disagree.

## Recognising a plan

A file is a Framewright plan when its top-level object has `"format": "framewright-plan"`. Open accepts `.fwplan` and `.plan` files, but only loads them if that marker is present. Anything else is rejected with "This is not a Framewright plan file." The app only registers `.fwplan` with the operating system.

## Conventions

- **Lengths** are numbers in **inches**. Display units (ft-in, in, mm, cm, m) are a per-plan setting and never change stored values.
- **Coordinates** are plan-space inches with Z up. Elevations are absolute heights of the top of subfloor.
- **Numbers** are written rounded to 6 decimal places, with `-0` written as `0`. A nonzero value is never rounded to `0`, and a value that is not finite is never written.
- **Ids** are opaque strings of 1 to 64 characters (UUIDs in practice). Objects reference each other only by id. Names that JavaScript objects inherit (`__proto__`, `constructor`, `toString`, and the like) are not valid ids. `meta.id` is stricter: letters, digits, and hyphens only, because it names the plan's recovery file; a file with any other `meta.id` opens with a new one and a repair notice.
- **Limits** keep a plan drawable and its derived geometry bounded (`packages/core/src/model/limits.ts`): coordinates within ±1,000,000 in, a wall or span up to 100,000 in, all walls together up to 2,400,000 in, door and window sizes up to 10,000 in, up to 100,000 elements, and up to 200,000 imported reference primitives. Stair, deck, and landing directions are unit vectors (a near-unit direction is normalized on load). An arc's `start` is within ±4π and its sweep is nonzero and within ±2π.
- **Collections** are stored as id-keyed maps. Order is kept separately where it matters (`levelOrder`, bottom to top).

## Top level (schema version 2)

| Key | Contents |
| --- | --- |
| `format` | Always `"framewright-plan"` |
| `schemaVersion` | Integer, currently `2` |
| `meta` | `id`, `title`, `created` and `modified` (ISO 8601), and `appVersion` of the app that last saved |
| `settings` | `lengthFormat` (display units and precision), `gridSpacing`, and optional `sheetScale` (model inches per paper inch; omitted means the sheet chooses) |
| `levels` | Map of level id to `{ id, name, elevation, ceilingHeight, floorDepth, ceilingFinish }` |
| `levelOrder` | Level ids from the bottom level up; at least one |
| `wallTypes` | Map of wall type id to `{ id, name, layers[], coreIndex }`. Layers run from the wall's left side to its right (relative to its start and end points), each `{ materialId, thickness, fn }` |
| `materials` | Map of material id to `{ id, name, category, color, texture? }`. `texture`, when present, is `{ id, tile }`: `id` is a bundled set (`smooth-wall`, `softwood`, `wood-planks`, `oak-floor`) and `tile` is `[width, height]` in inches, the real size of one repeat. Sheathing has no texture. Plans saved before textures omit the field and still open |
| `catalogDefs` | Map of catalog definition id to the definition embedded when an object was placed. Empty when the plan has no catalog objects. See below |
| `elements` | Map of element id to an element, discriminated by `kind` (see below) |
| `layerSets` | Optional list of `{ id, name, hidden }`. `hidden` names plan layers (`walls`, `openings`, `objects`, `rooms`, `dimensions`, `text`, `roof`, `foundation`, `stairs`, `reference`). Omitted means every layer is shown. `activeLayerSet` is the id of the set the plan view uses. The sheet and DXF still draw every layer |

### Element kinds

Every element has `id`, `kind` and `levelId`, plus optional `name` and `locked`.

| Kind | Fields |
| --- | --- |
| `wallNode` | `p`: a point where walls meet. Walls that join share a node |
| `wall` | `a`, `b`: node ids (the wall's centerline runs a → b); `typeId`; `height` (`null` = from the level); `baseOffset`. Optional `roofPitch` (rise per 12) and `gableEnd` (`true` when the roof runs into that wall) |
| `dimension` | `a`, `b`: ends `{ p, nodeId? }` (an end with `nodeId` follows that wall node; `p` is its last position); `offset`: distance of the dimension line, positive to the left of a → b |
| `door` | `wallId`; `t`: distance along the wall from node a to the door's center; `width`; `height`; `side` (`left`/`right` of a → b: the swing side); `hinge` (`start` = the jamb nearer node a, or `end`); `style` (`hinged`, `double`, `pocket`, `sliding`, `bifold`, `opening`) |
| `window` | Same as `door`, plus `sill` (height of the window's bottom above the wall's base). `side` is the exterior side. `style` is `double-hung`, `casement`, `slider`, `awning` or `fixed` |
| `room` | `name` (required); `roomType` (`unspecified`, `living`, `kitchen`, `dining`, `bedroom`, `bathroom`, `hall`, `closet`, `garage`, `utility`, `other`); `seed`: a point inside the room; `ceilingHeight` (`null` = the level's ceiling height). The polygon and area are not stored |
| `object` | `defId` (a key in `catalogDefs`); `p`: plan center; `z`: base height above the level; `rotation`: radians counter-clockwise from +x (local +y points at the back); `params`: overrides of the definition's defaults; optional `hostWallId`, `hostT` (distance from node a to the center), and `side` (`left`/`right` of a → b) when the object is hosted on a wall |
| `camera` | `name`; `mode` (`orbit` or `walk`); `eye` and `target`, each `{ x, y, z }` in inches (Z up). `target` is a point the camera looks at and must not be the same point as `eye`. Optional `projection: "orthographic"` and `zoom` remember a flat orbit; a walk camera omits both. Cameras are not drawn in the plan |
| `roofPlane` | `polygon` (the slope in plan); `pitch` (rise per 12 inches of run); `up` (a unit vector from the fascia toward the ridge); `eave` (a point on the fascia) and `eaveZ` (its height); `generatedFrom` (the wall ids the roof was built from). A gable is two of these and a hip is four. Sides of one hip can carry different pitches. Optional `recipe` (`{ kind: 'gable' \| 'hip', pitch, overhang, pitches? }`) is how the roof was built, so it can be rebuilt after a wall or level edit; files without it fall back to inferring the recipe. Optional `stale: true` marks a roof that could not be rebuilt after an edit: it is drawn as it was, flagged in the properties panel and the takeoff, and rebuilt when its walls close again. The file stays at schema 2 |
| `foundation` | `polygon` (the slab, at the inside face of the stem wall); `thickness`; `footingWidth` and `footingDepth`; `footings` (one quad per exterior wall); `stemThickness` and `stems` (an 8 inch stem wall, one quad per exterior wall, outside face on the wall's outside face; omitted on a foundation saved before stem walls); `materialId`; `generatedFrom`. The slab and the stem share the band from the underside of the 3/4 inch floor down through the slab thickness. The footing is entirely below that. The file stays at schema 2 |
| `stair` | `start`; `dir` (a unit vector toward the top); `run` (horizontal length of the treads); `width`; `toLevelId` (the level above); `risers`; `riser` (at most 7 3/4 inches); `tread` (at least 10 inches). Optional `landing` (`tread`, `risers`, optional `side` of 1 or -1 for a U, optional `winders`). A straight flight, an L, or a U under IRC 2021 R311.7. The floor and ceiling opening runs past the top of each flight for headroom. The file stays at schema 2 |
| `deck` | `ledger` (start of the edge against the house); `dir` (unit vector along that edge); `width`; `depth`; `side` (`1` extends to the left of `dir`). A rectangle at the level's floor. Joists, posts, and the rail are derived. The file stays at schema 2 |
| `electrical` | `device` (`receptacle`, `switch`, or `light`); `p`. A receptacle or switch also has `hostWallId`, `hostT`, and `side` (`left` or `right` of the wall). A light is a ceiling point and omits the wall fields. Optional `circuit` is a whole number from 1 to 20. Devices that share a circuit are joined by a derived cable, which is not stored. Heights are not stored. The file stays at schema 2 |
| `plumbing` | `fixture` (`supply` or `drain`); `p`. A wall fixture also has `hostWallId`, `hostT`, and `side`. A floor drain omits the wall fields. Heights are not stored. The file stays at schema 2 |
| `pipe` | `service` (`supply` or `drain`); `a` and `b` (the centerline ends). A supply is 3/4 inch square, centered 20 inches above the floor. A drain is 2 inches square, centered 12 inches above the floor. The file stays at schema 2 |
| `site` | `role` (`lot`, `north`, or `contour`). A lot has `points`, the corners in order, and optional `grade` (inches above the level floor; present when the lot is drawn as ground). A north arrow has `p`. A contour has `points` and `grade`. A new contour is a flat terrace 1 foot above the floor, 2 inches thick. When the lot has a grade, the ground between the lot and a terrace blends from one grade to the other. North is plan +Y. The file stays at schema 2 |
| `plant` | `p`; `radius` (canopy, inches); `height` (inches). A new tree is 8 feet in radius and 20 feet tall. The file stays at schema 2 |
| `road` | `a` and `b` (the centerline ends); `width` (inches, 8 feet to 40 feet). Optional `fall` is how many inches the end sits below the start, at most 8 feet either way. A new driveway is 12 feet wide and level. The near end's top is the level floor and the slab is 4 inches thick. The file stays at schema 2 |
| `cad` | `name`; `prims`: lines, polylines, arcs, and text imported from a DXF, already converted to model inches. A reference drawing. It is not walls, rooms, or framing. The file stays at schema 2 |

A door or window must lie entirely within its wall (`width/2 ≤ t ≤ length − width/2`), and openings on one wall don't overlap.

A catalog definition is `{ id, sourceId, name, category, generator, params, paramSchema, hostsToWall }`. `generator` is one of `cabinet.base`, `cabinet.wall`, `cabinet.tall`, `appliance.range`, `appliance.fridge`, `appliance.dishwasher`, `appliance.laundry`, `fixture.toilet`, `fixture.sink`, `fixture.tub`, `fixture.shower`, `furniture.bed`, `furniture.sofa`, `furniture.desk`. `params` holds the defaults (width, depth, height, and for wall cabinets an elevation). `paramSchema` lists the numeric fields the user can edit, each `{ key, label, min, max }`. The same definition is embedded once and shared by every object placed from it. `sourceId` is the starter catalog id (for example `starter.base-24`).

Level elevations are stacked: each level above the bottom one sits at `below.elevation + below.ceilingHeight + this.floorDepth`. Only the bottom level's elevation is free. The app recomputes the stack on load, so hand-edited elevations of upper levels are corrected.

## Validation and repair

Loading validates the whole file against the schema. A file that fails validation is not opened, and the user sees the first few problems with their JSON paths. A file that passes but breaks a cross-reference rule (for example, a wall pointing at a missing node, or an inconsistent level stack) is repaired. The user is told what was fixed, and the plan opens with unsaved changes so the original file is untouched until they save. Repairs include dropping a door or window that no longer fits its wall (they may not overlap, and the head may not pass the top of the wall), refitting stairs to the levels they connect, and detaching or removing an outlet or fixture whose wall is gone. After repair the plan is checked again; a file whose problems cannot be repaired (for example, two objects that would end up with the same id) is not opened. The app refuses to save a plan that breaks these rules, and every save re-reads what it is about to write.

## Versioning

- `schemaVersion` increases whenever the format changes incompatibly. Adding an element kind does not, because older apps never have to read a key they require. Adding a required top-level key does. The `camera` kind, the `roofPlane` kind, the `foundation` kind, the `stair` kind, the `cad` kind, the `text` kind, the `deck` kind, the `electrical` kind, the `plumbing` kind, the `site` kind, the `plant` kind, the `road` kind, the `pipe` kind, the optional material `texture`, the optional `layerSets` list, and the optional camera `projection`, the optional electrical `circuit`, and the optional text `rot`, the optional stair `landing.winders`, and the optional wall `roofPitch` and `gableEnd` were added at version 2 for that reason.
- Version 1 files upgrade to version 2 by adding `catalogDefs: {}`. The frozen fixture is `packages/core/test/fixtures/v1/two-levels.fwplan`.
- Older files are upgraded on load, and open with unsaved changes, by a chain of migrations, one per version step (`MIGRATIONS` in `packages/core/src/file/format.ts`). Each migration has a frozen fixture file under `packages/core/test/fixtures/v<N>/`.
- A file from a newer version of Framewright is not opened. The message tells the user to update rather than risk losing data the older app doesn't understand.

## Saving safety

Saves write to a temporary file in the same folder, flush it to disk, and rename it over the target. The previous version is kept next to it as `<name>.fwplan.bak`. Autosaves (see `ARCHITECTURE.md` §11) use the same format, wrapped in a small envelope in the app's data folder, and never touch the user's file.
