import { insulationCavities } from '../framing/insulation';
import { distance, polygonArea } from '../geometry/vec2';
import { subtractConvex } from '../geometry/polygon';
import { frameLevel } from '../framing/members';
import { defaultWallHeight } from '../model/levels';
import type { PlanDocument, Stair, Vec2 } from '../model/schema';
import { openingsOnWall, wallLength } from '../openings/openings';
import { floorJoists } from '../foundations/joists';
import { FLOOR_FINISH, foundationsOnLevel } from '../foundations/slab';
import { roofsOnLevel } from '../roofs/gable';
import { roomFace, roomsOnLevel } from '../rooms/rooms';
import { deckBalusters, deckJoists, deckPosts, deckRailLength, deckStair, deckStairDrop, decksOnLevel } from '../decks/deck';
import { cableFeet, circuitWires, electricalOnLevel } from '../electrical/devices';
import { pipesOnLevel } from '../pipes/pipe';
import { plumbingOnLevel } from '../plumbing/fixtures';
import { lotArea, lotPerimeter, siteOnLevel } from '../site/marks';
import { plantsOnLevel } from '../plants/tree';
import { roadsOnLevel } from '../roads/drive';
import { handrails, placedFlights, stairOpenings, stairsOnLevel } from '../stairs/straight';
import { formatLength } from '../units/length';
import { wallsOnLevel } from '../walls/graph';
import { computeWallGeometry } from '../walls/joins';

export type TakeoffUnit = 'sq ft' | 'lin ft' | 'cu yd' | 'each';

export interface TakeoffLine {
  category: string;
  name: string;
  quantity: number;
  unit: TakeoffUnit;
}

const CATEGORY_ORDER = ['Walls', 'Framing', 'Floors', 'Ceilings', 'Roof', 'Foundation', 'Decks', 'Openings', 'Stairs', 'Electrical', 'Plumbing', 'Site', 'Roads'];
const SHEET = new Set(['finish', 'sheathing', 'insulation']);

/**
 * Quantities derived from the plan. Sheet areas are the wall face minus door and window holes.
 * Ceiling area is the room's inside face.
 * Roof area is the sloped area. Concrete is the slab plus the footings, in cubic yards.
 */
export function materialsList(doc: PlanDocument): TakeoffLine[] {
  const lines = new Map<string, TakeoffLine>();
  const add = (category: string, name: string, quantity: number, unit: TakeoffUnit) => {
    if (!(quantity > 1e-6)) return;
    const key = `${category}\0${name}\0${unit}`;
    const existing = lines.get(key);
    if (existing) existing.quantity += quantity;
    else lines.set(key, { category, name, quantity, unit });
  };

  for (const levelId of doc.levelOrder) {
    const level = doc.levels[levelId];
    if (!level) continue;
    const heightOf = defaultWallHeight(doc.levels, doc.levelOrder, levelId);
    for (const wall of wallsOnLevel(doc, levelId)) {
      const length = wallLength(doc, wall);
      const height = wall.height ?? heightOf;
      const holes = openingsOnWall(doc, wall.id).reduce((sum, opening) => sum + opening.width * opening.height, 0);
      const net = Math.max(0, length * height - holes) / 144;
      const type = doc.wallTypes[wall.typeId];
      if (!type) continue;
      for (const layer of type.layers) {
        if (!SHEET.has(layer.fn)) continue;
        const material = doc.materials[layer.materialId];
        if (material) add('Walls', material.name, net, 'sq ft');
      }
    }

    const framed = frameLevel(doc, levelId, computeWallGeometry(doc, levelId));
    let studs = 0;
    let plates = 0;
    let headers = 0;
    let extras = 0;
    for (const wall of framed) {
      const element = doc.elements[wall.wallId];
      if (element?.kind === 'wall' && element.insulationId) {
        const material = doc.materials[element.insulationId];
        const cavities = insulationCavities(wall, openingsOnWall(doc, element.id), level.elevation + element.baseOffset);
        const area = cavities.reduce((sum, c) => sum + (c.s1 - c.s0) * (c.z1 - c.z0), 0);
        if (material) add('Walls', material.name, area / 144, 'sq ft');
      }
      for (const member of wall.members) {
        const length = Math.abs(member.s1 - member.s0);
        if (member.kind === 'stud' || member.kind === 'king') studs += 1;
        else if (member.kind === 'bottom-plate' || member.kind === 'top-plate') plates += length;
        else if (member.kind === 'header') headers += length;
        else extras += 1;
      }
    }
    add('Framing', 'Studs', studs, 'each');
    add('Framing', 'Plates', plates / 12, 'lin ft');
    add('Framing', 'Headers', headers / 12, 'lin ft');
    add('Framing', 'Trimmers and cripples', extras, 'each');
    let joists = 0;
    for (const foundation of foundationsOnLevel(doc, levelId)) {
      for (const joist of floorJoists(foundation, (level?.elevation ?? 0) - FLOOR_FINISH)) joists += joist.length;
    }
    add('Framing', 'Floor joists', joists / 12, 'lin ft');

    const arriving = Object.values(doc.elements).filter((el): el is Stair => el.kind === 'stair' && el.toLevelId === levelId);
    const leaving = stairsOnLevel(doc, levelId);
    let floor = 0;
    let ceiling = 0;
    for (const room of roomsOnLevel(doc, levelId)) {
      const face = roomFace(doc, room);
      if (!face) continue;
      floor += openArea(face.polygon, arriving);
      if (level.ceilingFinish > 0) ceiling += openArea(face.polygon, leaving);
    }
    add('Floors', 'Finished floor', floor / 144, 'sq ft');
    const gypsum = Object.values(doc.materials).find((material) => material.category === 'drywall')?.name ?? 'Gypsum board 1/2"';
    add('Ceilings', gypsum, ceiling / 144, 'sq ft');

    for (const roof of roofsOnLevel(doc, levelId)) {
      const sheathing = Object.values(doc.materials).find((material) => material.category === 'sheathing')?.name ?? 'Roof sheathing';
      const sloped = Math.abs(polygonArea(roof.polygon)) * Math.hypot(1, roof.pitch / 12);
      add(roof.stale ? 'Roof (out of date: rebuild the roof)' : 'Roof', sheathing, sloped / 144, 'sq ft');
    }

    let concrete = 0;
    for (const foundation of foundationsOnLevel(doc, levelId)) {
      concrete += Math.abs(polygonArea(foundation.polygon)) * foundation.thickness;
      for (const stem of foundation.stems ?? []) concrete += Math.abs(polygonArea(stem)) * (foundation.thickness + (foundation.clearance ?? 0) + (foundation.stemRise ?? 0));
      for (const footing of foundation.footings) concrete += Math.abs(polygonArea(footing)) * foundation.footingDepth;
    }
    add('Foundation', 'Concrete', concrete / 46656, 'cu yd');

    let treads = 0;
    let rail = 0;
    for (const stair of stairsOnLevel(doc, levelId)) {
      for (const flight of placedFlights(stair)) {
        treads += Math.max(0, flight.risers - 1);
        for (const bar of handrails(flight, (level?.elevation ?? 0) + flight.rise0)) {
          rail += Math.hypot(bar.b.x - bar.a.x, bar.b.y - bar.a.y, bar.b.z - bar.a.z);
        }
      }
    }
    add('Stairs', 'Stair treads', treads, 'each');
    let decking = 0;
    let joistFeet = 0;
    let railFeet = 0;
    let posts = 0;
    let balusters = 0;
    for (const deck of decksOnLevel(doc, levelId)) {
      decking += (deck.width * deck.depth) / 144;
      const span = Math.min(deck.width, deck.depth);
      const gap = deckStair(deck, deckStairDrop(doc, deck))?.width ?? 0;
      joistFeet += (deckJoists(deck).length * span) / 12;
      railFeet += deckRailLength(deck, gap) / 12;
      posts += deckPosts(deck, gap).length;
      balusters += deckBalusters(deck, gap).length;
    }
    add('Decks', 'Decking', decking, 'sq ft');
    add('Decks', 'Deck joists', joistFeet, 'lin ft');
    add('Decks', 'Deck railing', railFeet, 'lin ft');
    add('Decks', 'Deck posts', posts, 'each');
    add('Decks', 'Deck balusters', balusters, 'each');
    let receptacles = 0;
    let switches = 0;
    let lights = 0;
    for (const device of electricalOnLevel(doc, levelId)) {
      if (device.device === 'receptacle') receptacles += 1;
      else if (device.device === 'switch') switches += 1;
      else lights += 1;
    }
    add('Electrical', 'Receptacles', receptacles, 'each');
    add('Electrical', 'Switches', switches, 'each');
    add('Electrical', 'Lights', lights, 'each');
    const byCircuit = new Map<number, number>();
    for (const device of electricalOnLevel(doc, levelId)) {
      if (device.circuit === undefined) continue;
      byCircuit.set(device.circuit, (byCircuit.get(device.circuit) ?? 0) + 1);
    }
    for (const number of [...byCircuit.keys()].sort((a, b) => a - b)) add('Electrical', `Circuit ${number}`, byCircuit.get(number) ?? 0, 'each');
    add('Electrical', 'Cable', cableFeet(circuitWires(doc, levelId)), 'lin ft');
    let supplies = 0;
    let drains = 0;
    for (const fixture of plumbingOnLevel(doc, levelId)) {
      if (fixture.fixture === 'supply') supplies += 1;
      else drains += 1;
    }
    add('Plumbing', 'Supplies', supplies, 'each');
    add('Plumbing', 'Drains', drains, 'each');
    let supplyPipe = 0;
    let drainPipe = 0;
    for (const pipe of pipesOnLevel(doc, levelId)) {
      const feet = distance(pipe.a, pipe.b) / 12;
      if (pipe.service === 'drain') drainPipe += feet;
      else supplyPipe += feet;
    }
    add('Plumbing', 'Supply pipe', supplyPipe, 'lin ft');
    add('Plumbing', 'Drain pipe', drainPipe, 'lin ft');
    let lotSqFt = 0;
    let lotFeet = 0;
    let norths = 0;
    let terrace = 0;
    for (const mark of siteOnLevel(doc, levelId)) {
      if (mark.role === 'lot' && mark.points) {
        lotSqFt += lotArea(mark.points) / 144;
        lotFeet += lotPerimeter(mark.points) / 12;
      } else if (mark.role === 'contour' && mark.points) terrace += lotArea(mark.points) / 144;
      else if (mark.role === 'north') norths += 1;
    }
    add('Site', 'Lot area', lotSqFt, 'sq ft');
    add('Site', 'Property line', lotFeet, 'lin ft');
    add('Site', 'Terraces', terrace, 'sq ft');
    add('Site', 'North arrows', norths, 'each');
    add('Site', 'Trees', plantsOnLevel(doc, levelId).length, 'each');
    let driveway = 0;
    for (const road of roadsOnLevel(doc, levelId)) driveway += (distance(road.a, road.b) * road.width) / 144;
    add('Roads', 'Driveway', driveway, 'sq ft');
    add('Stairs', 'Handrail', rail / 12, 'lin ft');
  }

  for (const el of Object.values(doc.elements)) {
    if (el.kind !== 'door' && el.kind !== 'window') continue;
    const name = `${el.kind === 'door' ? 'Door' : 'Window'} ${formatLength(el.width, doc.settings.lengthFormat)} × ${formatLength(el.height, doc.settings.lengthFormat)}`;
    add('Openings', name, 1, 'each');
  }

  return [...lines.values()].sort((a, b) => {
    const category = CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category);
    return category !== 0 ? category : a.name.localeCompare(b.name);
  });
}

/** Characters that make a spreadsheet read a cell as a formula (OWASP CSV injection). */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * One text cell. Text a spreadsheet would run as a formula gets a leading apostrophe, so it opens as
 * the literal text. A cell with a comma, quote, carriage return or line break is quoted (RFC 4180).
 */
export function csvText(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** One number cell, left as a number so spreadsheets can total it. */
export function csvNumber(value: number): string {
  if (!Number.isFinite(value)) throw new Error('A CSV quantity must be a finite number.');
  return String(value);
}

/** CSV with a header row. Text is escaped and neutralized; quantities stay numeric. */
export function materialsCsv(list: readonly TakeoffLine[]): string {
  const header = ['Category', 'Item', 'Quantity', 'Unit'].map(csvText).join(',');
  const rows = list.map((line) => [csvText(line.category), csvText(line.name), csvNumber(line.quantity), csvText(line.unit)].join(','));
  return [header, ...rows].join('\n');
}

/** Area of a room face after each stair footprint is removed. */
function openArea(polygon: Vec2[], stairs: readonly Stair[]): number {
  let pieces = [polygon];
  for (const stair of stairs) {
    for (const hole of stairOpenings(stair)) pieces = pieces.flatMap((piece) => subtractConvex(piece, hole));
  }
  return pieces.reduce((sum, piece) => sum + Math.abs(polygonArea(piece)), 0);
}
