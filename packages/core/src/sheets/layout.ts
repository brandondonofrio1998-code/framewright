import { buildPlanDisplayList } from '../display/plan';
import type { DisplayItem } from '../display/display-list';
import type { ElevationFacing } from '../elevate/elevation';
import type { Id, PlanDocument, Vec2 } from '../model/schema';
import { openingSchedule, type ScheduleRow } from '../schedules/openings';

/** ARCH D, landscape, in inches. */
export const SHEET_WIDTH = 36;
export const SHEET_HEIGHT = 24;
const MARGIN = 0.5;
const TITLE_HEIGHT = 1.5;
/** Paper inches kept for the opening schedule when the level has a door or a window. */
const SCHEDULE_WIDTH = 8;
/** Paper inches for the front elevation when the plan has walls. */
const ELEVATION_HEIGHT = 6.5;
/** Paper inches from the top of a schedule box to the first row's baseline, and between rows. */
export const SCHEDULE_FIRST_ROW = 0.62;
export const SCHEDULE_ROW_PITCH = 0.32;
/** Paper inches kept clear under the last row. */
const SCHEDULE_FOOT = 0.2;

/** How many schedule rows fit in a box of this height. */
export function scheduleCapacity(height: number): number {
  return Math.max(0, Math.floor((height - SCHEDULE_FIRST_ROW - SCHEDULE_FOOT) / SCHEDULE_ROW_PITCH) + 1);
}

/** A sheet that continues the opening schedule in columns. */
export interface ScheduleSheet {
  sheetNumber: number;
  border: PaperRect;
  title: PaperRect;
  columns: { box: PaperRect; rows: ScheduleRow[] }[];
  titleText: string;
  levelName: string;
  date: string;
}

/** Model inches represented by one paper inch, and the label printed in the title block. Largest drawing first. */
export const SHEET_SCALES: { modelPerPaper: number; label: string }[] = [
  { modelPerPaper: 4, label: '3" = 1\'-0"' },
  { modelPerPaper: 8, label: '1 1/2" = 1\'-0"' },
  { modelPerPaper: 12, label: '1" = 1\'-0"' },
  { modelPerPaper: 16, label: '3/4" = 1\'-0"' },
  { modelPerPaper: 24, label: '1/2" = 1\'-0"' },
  { modelPerPaper: 32, label: '3/8" = 1\'-0"' },
  { modelPerPaper: 48, label: '1/4" = 1\'-0"' },
  { modelPerPaper: 96, label: '1/8" = 1\'-0"' },
  { modelPerPaper: 192, label: '1/16" = 1\'-0"' },
];

export interface PaperRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SheetPanel {
  label: string;
  frame: PaperRect;
  facing: ElevationFacing;
  kind: 'elevation' | 'section';
}

/** One sheet of the plan. Paper coordinates are inches, origin at the bottom left, Y up. */
export interface SheetLayout {
  width: number;
  height: number;
  border: PaperRect;
  title: PaperRect;
  viewport: PaperRect;
  /** Model inches per paper inch. */
  modelPerPaper: number;
  scaleLabel: string;
  /** Model point drawn at the center of the viewport. */
  center: Vec2;
  /** Opening schedule, to the right of the plan. Null when the level has no doors or windows. */
  schedule: PaperRect | null;
  /** Rows printed on this sheet. Every row of the schedule is on this sheet or a continuation sheet. */
  scheduleRows: ScheduleRow[];
  /** Rows that did not fit, printed on continuation sheets after the elevations. */
  scheduleOverflow: ScheduleRow[];
  /** A line under the last printed row when the schedule continues, such as "Continued on sheet 3". */
  scheduleNote: string | null;
  /** Front elevation, the left half of the band above the title block. Null when the plan has no walls. */
  elevation: PaperRect | null;
  /** Section through the middle, the right half of that band. Null when the plan has no walls. */
  section: PaperRect | null;
  /** Drawings on an elevations sheet. Empty on the plan sheet. */
  panels: SheetPanel[];
  sheetNumber: number;
  sheetCount: number;
  titleText: string;
  levelName: string;
  date: string;
}

/** Lays out an ARCH D sheet for one level. The plan is centered at the largest standard scale that fits. */
export function layoutSheet(doc: PlanDocument, levelId: Id): SheetLayout {
  const border: PaperRect = { x: MARGIN, y: MARGIN, w: SHEET_WIDTH - MARGIN * 2, h: SHEET_HEIGHT - MARGIN * 2 };
  const title: PaperRect = { x: border.x, y: border.y, w: border.w, h: TITLE_HEIGHT };
  const rows = openingSchedule(doc, levelId);
  const scheduleW = rows.length > 0 ? SCHEDULE_WIDTH : 0;
  const hasWalls = Object.values(doc.elements).some((el) => el.kind === 'wall');
  const elevationH = hasWalls ? ELEVATION_HEIGHT : 0;
  const bandY = border.y + TITLE_HEIGHT;
  const elevation: PaperRect | null = elevationH > 0 ? { x: border.x, y: bandY, w: border.w / 2, h: elevationH } : null;
  const section: PaperRect | null = elevationH > 0 ? { x: border.x + border.w / 2, y: bandY, w: border.w / 2, h: elevationH } : null;
  const viewport: PaperRect = {
    x: border.x,
    y: border.y + TITLE_HEIGHT + elevationH,
    w: border.w - scheduleW,
    h: border.h - TITLE_HEIGHT - elevationH,
  };
  const schedule: PaperRect | null = scheduleW > 0 ? { x: border.x + viewport.w, y: viewport.y, w: scheduleW, h: viewport.h } : null;
  const capacity = schedule ? scheduleCapacity(schedule.h) : 0;
  // When the schedule overflows, its last line on this sheet says where it continues.
  const shown = rows.length <= capacity ? rows : rows.slice(0, Math.max(0, capacity - 1));
  const overflow = rows.slice(shown.length);
  const baseSheets = hasWalls ? 2 : 1;
  const continuation = continuationSheetCount(overflow.length);
  const bounds = itemBounds(buildPlanDisplayList(doc, levelId));
  const auto = fitDrawing(bounds, viewport);
  const picked = SHEET_SCALES.find((scale) => scale.modelPerPaper === doc.settings.sheetScale);
  const level = doc.levels[levelId];
  const date = /^\d{4}-\d{2}-\d{2}/.test(doc.meta.modified) ? doc.meta.modified.slice(0, 10) : '';
  return {
    width: SHEET_WIDTH,
    height: SHEET_HEIGHT,
    border,
    title,
    viewport,
    modelPerPaper: picked?.modelPerPaper ?? auto.modelPerPaper,
    scaleLabel: picked?.label ?? auto.scaleLabel,
    center: auto.center,
    schedule,
    scheduleRows: shown,
    scheduleOverflow: overflow,
    scheduleNote: overflow.length > 0 ? `Continued on sheet ${baseSheets + 1} (${overflow.length} more)` : null,
    elevation,
    section,
    panels: [],
    sheetNumber: 1,
    sheetCount: baseSheets + continuation,
    titleText: doc.meta.title.trim() || 'Untitled',
    levelName: level?.name ?? '',
    date,
  };
}

/** Full-height schedule columns across one continuation sheet. */
function continuationColumns(): PaperRect[] {
  const border: PaperRect = { x: MARGIN, y: MARGIN, w: SHEET_WIDTH - MARGIN * 2, h: SHEET_HEIGHT - MARGIN * 2 };
  const count = Math.max(1, Math.floor(border.w / SCHEDULE_WIDTH));
  const y = border.y + TITLE_HEIGHT;
  return Array.from({ length: count }, (_, i) => ({ x: border.x + i * SCHEDULE_WIDTH, y, w: SCHEDULE_WIDTH, h: border.h - TITLE_HEIGHT }));
}

function continuationSheetCount(rows: number): number {
  if (rows === 0) return 0;
  const columns = continuationColumns();
  const perSheet = columns.reduce((sum, box) => sum + scheduleCapacity(box.h), 0);
  return Math.ceil(rows / perSheet);
}

/** Sheets that carry the opening schedule rows the plan sheet had no room for. Empty when it all fit. */
export function layoutScheduleSheets(doc: PlanDocument, levelId: Id): ScheduleSheet[] {
  const plan = layoutSheet(doc, levelId);
  const rows = [...plan.scheduleOverflow];
  const first = plan.sheetCount - continuationSheetCount(rows.length) + 1;
  const border: PaperRect = { x: MARGIN, y: MARGIN, w: SHEET_WIDTH - MARGIN * 2, h: SHEET_HEIGHT - MARGIN * 2 };
  const title: PaperRect = { x: border.x, y: border.y, w: border.w, h: TITLE_HEIGHT };
  const sheets: ScheduleSheet[] = [];
  while (rows.length > 0) {
    const columns = continuationColumns().map((box) => ({ box, rows: rows.splice(0, scheduleCapacity(box.h)) })).filter((column) => column.rows.length > 0);
    sheets.push({ sheetNumber: first + sheets.length, border, title, columns, titleText: plan.titleText, levelName: plan.levelName, date: plan.date });
  }
  return sheets;
}

/** The second ARCH D sheet: back, left, and right elevations, plus a section from the left. Null when the plan has no walls. */
export function layoutElevationSheet(doc: PlanDocument, levelId: Id): SheetLayout | null {
  if (!Object.values(doc.elements).some((el) => el.kind === 'wall')) return null;
  const border: PaperRect = { x: MARGIN, y: MARGIN, w: SHEET_WIDTH - MARGIN * 2, h: SHEET_HEIGHT - MARGIN * 2 };
  const title: PaperRect = { x: border.x, y: border.y, w: border.w, h: TITLE_HEIGHT };
  const area: PaperRect = { x: border.x, y: border.y + TITLE_HEIGHT, w: border.w, h: border.h - TITLE_HEIGHT };
  const cell = (col: 0 | 1, row: 0 | 1): PaperRect => ({
    x: area.x + col * (area.w / 2),
    y: area.y + (1 - row) * (area.h / 2),
    w: area.w / 2,
    h: area.h / 2,
  });
  const level = doc.levels[levelId];
  const date = /^\d{4}-\d{2}-\d{2}/.test(doc.meta.modified) ? doc.meta.modified.slice(0, 10) : '';
  return {
    width: SHEET_WIDTH,
    height: SHEET_HEIGHT,
    border,
    title,
    viewport: area,
    modelPerPaper: 48,
    scaleLabel: '1/4" = 1\'-0"',
    center: { x: 0, y: 0 },
    schedule: null,
    scheduleRows: [],
    scheduleOverflow: [],
    scheduleNote: null,
    elevation: null,
    section: null,
    panels: [
      { label: 'Back', frame: cell(0, 0), facing: 'back', kind: 'elevation' },
      { label: 'Left', frame: cell(1, 0), facing: 'left', kind: 'elevation' },
      { label: 'Right', frame: cell(0, 1), facing: 'right', kind: 'elevation' },
      { label: 'Section', frame: cell(1, 1), facing: 'left', kind: 'section' },
    ],
    sheetNumber: 2,
    sheetCount: 2,
    titleText: doc.meta.title.trim() || 'Untitled',
    levelName: level?.name ?? '',
    date,
  };
}

/** The largest standard scale that fits `bounds` in `frame`, and the point drawn at the frame's center. */
export function fitDrawing(bounds: { minX: number; minY: number; maxX: number; maxY: number } | null, frame: PaperRect): { modelPerPaper: number; scaleLabel: string; center: Vec2 } {
  const pad = 12;
  const chosen = bounds
    ? (SHEET_SCALES.find((scale) => scale.modelPerPaper >= Math.max((Math.max(bounds.maxX - bounds.minX, 24) + pad * 2) / frame.w, (Math.max(bounds.maxY - bounds.minY, 24) + pad * 2) / frame.h) - 1e-6) ??
      SHEET_SCALES[SHEET_SCALES.length - 1]!)
    : { modelPerPaper: 48, label: '1/4" = 1\'-0"' };
  return {
    modelPerPaper: chosen.modelPerPaper,
    scaleLabel: chosen.label,
    center: bounds ? { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 } : { x: 0, y: 0 },
  };
}

function itemBounds(items: readonly DisplayItem[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const take = (p: Vec2) => {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  };
  for (const item of items) {
    for (const prim of item.prims) {
      if (prim.t === 'line') {
        take(prim.a);
        take(prim.b);
      } else if (prim.t === 'polyline') prim.pts.forEach(take);
      else if (prim.t === 'poly') prim.rings.forEach((ring) => ring.forEach(take));
      else if (prim.t === 'text' || prim.t === 'arc') take(prim.t === 'text' ? prim.p : prim.c);
    }
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}
