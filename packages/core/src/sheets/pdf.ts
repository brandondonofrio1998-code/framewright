import {
  appendBezierCurve,
  clip,
  closePath,
  endPath,
  fill,
  lineTo,
  moveTo,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  restoreDashPattern,
  rgb,
  radians,
  setDashPattern,
  setFillingRgbColor,
  setLineWidth,
  setStrokingRgbColor,
  StandardFonts,
  stroke,
  type PDFPage,
} from 'pdf-lib';
import { buildSection, pocheFill } from '../elevate/section';
import { buildElevation } from '../elevate/elevation';
import { buildPlanMeshes } from '../mesh/meshes';
import { boundsOf } from '../geometry/vec2';
import { buildPlanDisplayList } from '../display/plan';
import { MAX_ARC_SEGMENTS } from '../model/limits';
import type { FillId, PenId } from '../display/display-list';
import type { Id, PlanDocument, Vec2 } from '../model/schema';
import { fitDrawing, layoutElevationSheet, layoutScheduleSheets, layoutSheet, SCHEDULE_FIRST_ROW, SCHEDULE_ROW_PITCH, SHEET_HEIGHT, SHEET_WIDTH, type PaperRect, type SheetLayout } from './layout';
import { scheduleRowText, type ScheduleRow } from '../schedules/openings';

const PT = 72;

const PENS: Record<PenId, { width: number; color: [number, number, number]; dash?: number[] }> = {
  'wall.face': { width: 0.9, color: [0.12, 0.14, 0.16] },
  'wall.layer': { width: 0.45, color: [0.55, 0.53, 0.5] },
  dimension: { width: 0.5, color: [0.19, 0.2, 0.23] },
  reference: { width: 0.4, color: [0.73, 0.71, 0.68], dash: [4, 3] },
  opening: { width: 0.7, color: [0.12, 0.14, 0.16] },
  'opening.swing': { width: 0.4, color: [0.37, 0.4, 0.44] },
  'opening.hidden': { width: 0.4, color: [0.37, 0.4, 0.44], dash: [3, 2] },
  object: { width: 0.7, color: [0.12, 0.14, 0.16] },
  'object.detail': { width: 0.4, color: [0.37, 0.4, 0.44] },
  'object.hidden': { width: 0.45, color: [0.37, 0.4, 0.44], dash: [3, 2] },
  roof: { width: 0.8, color: [0.42, 0.31, 0.23] },
  foundation: { width: 0.6, color: [0.36, 0.4, 0.38] },
  stair: { width: 0.7, color: [0.14, 0.19, 0.27] },
  deck: { width: 0.7, color: [0.45, 0.32, 0.2] },
  electrical: { width: 0.7, color: [0.12, 0.32, 0.24] },
  plumbing: { width: 0.7, color: [0.11, 0.31, 0.54] },
  site: { width: 0.9, color: [0.18, 0.29, 0.2] },
  plant: { width: 0.7, color: [0.18, 0.42, 0.22] },
  road: { width: 0.9, color: [0.23, 0.24, 0.26] },
};

const FILLS: Record<FillId, string> = {
  'wall.structure': '#e4d7c3',
  'wall.sheathing': '#ede3d3',
  'wall.insulation': '#f1ecf4',
  'wall.finish': '#f7f5f2',
  'wall.air': '#ffffff',
};

type SheetFont = Awaited<ReturnType<PDFDocument['embedFont']>>;

/** Code points each embedded font can draw, and the characters it had to replace. */
const fontCoverage = new WeakMap<SheetFont, { supported: Set<number>; replaced: Set<string> }>();

/** Glyph drawn in place of a character the font cannot show. */
export const MISSING_GLYPH = '?';

/**
 * The text as the font can draw it. A character the font has no glyph for (the built-in Helvetica only
 * covers Western European text) becomes `?` and is recorded, instead of making pdf-lib throw.
 */
function fitText(font: SheetFont, text: string): string {
  const coverage = fontCoverage.get(font);
  if (!coverage) return text;
  let out = '';
  for (const ch of text) {
    if (ch === ' ' || coverage.supported.has(ch.codePointAt(0)!)) out += ch;
    else {
      coverage.replaced.add(ch);
      out += MISSING_GLYPH;
    }
  }
  return out;
}

/** The font engine pdf-lib needs to embed a TrueType or OpenType font, such as `@pdf-lib/fontkit`. */
export type SheetFontkit = Parameters<PDFDocument['registerFontkit']>[0];

export interface SheetPdfOptions {
  /**
   * A TrueType or OpenType font to draw text with, embedded as a subset, and the font engine to read it.
   * The engine is passed in so the core does not bundle it. Without a font, the sheet uses Helvetica.
   */
  font?: { bytes: Uint8Array; fontkit: SheetFontkit };
}

export interface SheetPdfResult {
  bytes: Uint8Array;
  /** Characters the font could not draw, each replaced by `?`. */
  replaced: string[];
}

/** One-page PDF of the ARCH D sheet for a level. Coordinates are PDF points, origin at the bottom left. */
export async function sheetPdf(doc: PlanDocument, levelId: Id, options: SheetPdfOptions = {}): Promise<Uint8Array> {
  return (await sheetPdfWithReport(doc, levelId, options)).bytes;
}

/** The sheet, and which characters had to be replaced because the font has no glyph for them. */
export async function sheetPdfWithReport(doc: PlanDocument, levelId: Id, options: SheetPdfOptions = {}): Promise<SheetPdfResult> {
  const layout = layoutSheet(doc, levelId);
  const items = buildPlanDisplayList(doc, levelId);
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([SHEET_WIDTH * PT, SHEET_HEIGHT * PT]);
  let font: SheetFont;
  if (options.font) {
    pdf.registerFontkit(options.font.fontkit);
    font = await pdf.embedFont(options.font.bytes, { subset: true });
  } else font = await pdf.embedFont(StandardFonts.Helvetica);
  const coverage = { supported: new Set(font.getCharacterSet()), replaced: new Set<string>() };
  fontCoverage.set(font, coverage);
  const ink = rgb(0.12, 0.14, 0.16);
  page.drawRectangle({ x: 0, y: 0, width: layout.width * PT, height: layout.height * PT, color: rgb(1, 1, 1), borderColor: ink, borderWidth: 1 });
  strokeRect(page, layout.border, 1.25, ink);
  const titleTop = (layout.title.y + layout.title.h) * PT;
  page.drawLine({ start: { x: layout.title.x * PT, y: titleTop }, end: { x: (layout.title.x + layout.title.w) * PT, y: titleTop }, thickness: 0.8, color: ink });
  const baseline = (layout.title.y + layout.title.h / 2 - 0.06) * PT;
  page.drawText(fitText(font, layout.titleText), { x: layout.title.x * PT + 10, y: baseline, size: 12, font, color: ink });
  const levelWidth = font.widthOfTextAtSize(fitText(font, layout.levelName), 12);
  page.drawText(fitText(font, layout.levelName), { x: (layout.title.x + layout.title.w / 2) * PT - levelWidth / 2, y: baseline, size: 12, font, color: ink });
  const right = `${layout.scaleLabel}    Sheet ${layout.sheetNumber}    ${layout.date}`;
  page.drawText(fitText(font, right), { x: (layout.title.x + layout.title.w) * PT - 10 - font.widthOfTextAtSize(fitText(font, right), 12), y: baseline, size: 12, font, color: ink });
  if (layout.schedule) {
    const box = layout.schedule;
    drawScheduleColumn(page, box, 'Openings', layout.scheduleRows, layout.scheduleNote, font, ink);
  }

  drawModel(page, layout, items, font, ink);
  const parts = layout.elevation ? buildPlanMeshes(doc) : [];
  if (layout.elevation) {
    const lines = buildElevation(parts, 'front');
    const points = lines.flatMap((item) => item.prims.flatMap((prim) => (prim.t === 'line' ? [prim.a, prim.b] : [])));
    const fitted = fitDrawing(boundsOf(points), layout.elevation);
    const view: SheetLayout = { ...layout, viewport: layout.elevation, modelPerPaper: fitted.modelPerPaper, center: fitted.center, scaleLabel: fitted.scaleLabel };
    drawModel(page, view, lines, font, ink);
    page.drawText(fitText(font, `Front    ${fitted.scaleLabel}`), { x: layout.elevation.x * PT + 8, y: (layout.elevation.y + layout.elevation.h - 0.32) * PT, size: 9, font, color: ink });
  }
  if (layout.section) {
    const cut = buildSection(parts, 'front', 0.5, (part) => pocheFill(part.role, part.materialId ? (doc.materials[part.materialId]?.category ?? null) : null));
    const points = cut.flatMap((item) => item.prims.flatMap((prim) => (prim.t === 'line' ? [prim.a, prim.b] : prim.t === 'poly' ? prim.rings.flat() : [])));
    const fitted = fitDrawing(boundsOf(points), layout.section);
    const view: SheetLayout = { ...layout, viewport: layout.section, modelPerPaper: fitted.modelPerPaper, center: fitted.center, scaleLabel: fitted.scaleLabel };
    drawModel(page, view, cut, font, ink);
    page.drawLine({
      start: { x: layout.section.x * PT, y: layout.section.y * PT },
      end: { x: layout.section.x * PT, y: (layout.section.y + layout.section.h) * PT },
      thickness: 0.6,
      color: ink,
    });
    page.drawText(fitText(font, `Section    ${fitted.scaleLabel}`), { x: layout.section.x * PT + 8, y: (layout.section.y + layout.section.h - 0.32) * PT, size: 9, font, color: ink });
  }
  const second = layoutElevationSheet(doc, levelId);
  if (second) {
    const page2 = pdf.addPage([SHEET_WIDTH * PT, SHEET_HEIGHT * PT]);
    page2.drawRectangle({ x: 0, y: 0, width: second.width * PT, height: second.height * PT, color: rgb(1, 1, 1), borderColor: ink, borderWidth: 1 });
    strokeRect(page2, second.border, 1.25, ink);
    const top = (second.title.y + second.title.h) * PT;
    page2.drawLine({ start: { x: second.title.x * PT, y: top }, end: { x: (second.title.x + second.title.w) * PT, y: top }, thickness: 0.8, color: ink });
    const base = (second.title.y + second.title.h / 2 - 0.06) * PT;
    page2.drawText(fitText(font, second.titleText), { x: second.title.x * PT + 10, y: base, size: 12, font, color: ink });
    const nameWidth = font.widthOfTextAtSize(fitText(font, second.levelName), 12);
    page2.drawText(fitText(font, second.levelName), { x: (second.title.x + second.title.w / 2) * PT - nameWidth / 2, y: base, size: 12, font, color: ink });
    const caption = `Sheet ${second.sheetNumber}    ${second.date}`;
    page2.drawText(fitText(font, caption), { x: (second.title.x + second.title.w) * PT - 10 - font.widthOfTextAtSize(fitText(font, caption), 12), y: base, size: 12, font, color: ink });
    for (const panel of second.panels) {
      const drawing =
        panel.kind === 'elevation'
          ? buildElevation(parts, panel.facing)
          : buildSection(parts, panel.facing, 0.5, (part) => pocheFill(part.role, part.materialId ? (doc.materials[part.materialId]?.category ?? null) : null));
      const points = drawing.flatMap((item) => item.prims.flatMap((prim) => (prim.t === 'line' ? [prim.a, prim.b] : prim.t === 'poly' ? prim.rings.flat() : [])));
      const fitted = fitDrawing(boundsOf(points), panel.frame);
      const view: SheetLayout = { ...second, viewport: panel.frame, modelPerPaper: fitted.modelPerPaper, center: fitted.center, scaleLabel: fitted.scaleLabel };
      drawModel(page2, view, drawing, font, ink);
      page2.drawText(fitText(font, `${panel.label}    ${fitted.scaleLabel}`), { x: panel.frame.x * PT + 8, y: (panel.frame.y + panel.frame.h - 0.32) * PT, size: 9, font, color: ink });
    }
  }
  for (const sheet of layoutScheduleSheets(doc, levelId)) {
    const more = pdf.addPage([SHEET_WIDTH * PT, SHEET_HEIGHT * PT]);
    more.drawRectangle({ x: 0, y: 0, width: SHEET_WIDTH * PT, height: SHEET_HEIGHT * PT, color: rgb(1, 1, 1), borderColor: ink, borderWidth: 1 });
    strokeRect(more, sheet.border, 1.25, ink);
    const top = (sheet.title.y + sheet.title.h) * PT;
    more.drawLine({ start: { x: sheet.title.x * PT, y: top }, end: { x: (sheet.title.x + sheet.title.w) * PT, y: top }, thickness: 0.8, color: ink });
    const base = (sheet.title.y + sheet.title.h / 2 - 0.06) * PT;
    more.drawText(fitText(font, sheet.titleText), { x: sheet.title.x * PT + 10, y: base, size: 12, font, color: ink });
    const nameWidth = font.widthOfTextAtSize(fitText(font, sheet.levelName), 12);
    more.drawText(fitText(font, sheet.levelName), { x: (sheet.title.x + sheet.title.w / 2) * PT - nameWidth / 2, y: base, size: 12, font, color: ink });
    const caption = `Sheet ${sheet.sheetNumber}    ${sheet.date}`;
    more.drawText(fitText(font, caption), { x: (sheet.title.x + sheet.title.w) * PT - 10 - font.widthOfTextAtSize(fitText(font, caption), 12), y: base, size: 12, font, color: ink });
    sheet.columns.forEach((column, i) => drawScheduleColumn(more, column.box, i === 0 ? 'Openings (continued)' : '', column.rows, null, font, ink));
  }
  return { bytes: await pdf.save(), replaced: [...coverage.replaced] };
}

/** A schedule heading and its rows, top down, with a divider on the left. Every row passed is drawn. */
function drawScheduleColumn(page: PDFPage, box: PaperRect, heading: string, rows: readonly ScheduleRow[], note: string | null, font: SheetFont, ink: ReturnType<typeof rgb>): void {
  page.drawLine({ start: { x: box.x * PT, y: box.y * PT }, end: { x: box.x * PT, y: (box.y + box.h) * PT }, thickness: 0.8, color: ink });
  if (heading) page.drawText(fitText(font, heading), { x: box.x * PT + 8, y: (box.y + box.h - 0.32) * PT, size: 9, font, color: ink });
  const lines = note ? [...rows.map(scheduleRowText), note] : rows.map(scheduleRowText);
  lines.forEach((text, index) => {
    const y = (box.y + box.h - SCHEDULE_FIRST_ROW - index * SCHEDULE_ROW_PITCH) * PT;
    page.drawText(fitText(font, text), { x: box.x * PT + 8, y, size: 8, font, color: ink });
  });
}

function drawModel(page: PDFPage, layout: SheetLayout, items: ReturnType<typeof buildPlanDisplayList>, font: Awaited<ReturnType<PDFDocument['embedFont']>>, ink: ReturnType<typeof rgb>): void {
  const vx = layout.viewport.x * PT;
  const vy = layout.viewport.y * PT;
  page.pushOperators(pushGraphicsState(), rectangle(vx, vy, layout.viewport.w * PT, layout.viewport.h * PT), clip(), endPath());
  for (const item of items) {
    for (const prim of item.prims) {
      if (prim.t !== 'poly') continue;
      const [r, g, b] = hex(FILLS[prim.fill]);
      page.pushOperators(setFillingRgbColor(r, g, b));
      for (const ring of prim.rings) trace(page, ring.map((point) => modelPoint(layout, point)), true);
      page.pushOperators(fill());
    }
  }
  for (const item of items) {
    for (const prim of item.prims) {
      if (prim.t === 'poly') {
        if (!prim.pen) continue;
        strokePen(page, prim.pen);
        for (const ring of prim.rings) trace(page, ring.map((point) => modelPoint(layout, point)), true);
        page.pushOperators(stroke(), restoreDashPattern());
      } else if (prim.t === 'line') {
        strokePen(page, prim.pen);
        trace(page, [modelPoint(layout, prim.a), modelPoint(layout, prim.b)], false);
        page.pushOperators(stroke(), restoreDashPattern());
      } else if (prim.t === 'polyline') {
        strokePen(page, prim.pen);
        trace(page, prim.pts.map((point) => modelPoint(layout, point)), prim.closed);
        page.pushOperators(stroke(), restoreDashPattern());
      } else if (prim.t === 'arc') {
        strokePen(page, prim.pen);
        page.pushOperators(...arcCurve(layout, prim.c, prim.r, prim.start, prim.sweep), stroke(), restoreDashPattern());
      } else if (prim.t === 'text') {
        const size = (prim.size / layout.modelPerPaper) * PT;
        if (size < 4) continue;
        const at = modelPoint(layout, prim.p);
        const width = font.widthOfTextAtSize(fitText(font, prim.s), size);
        const dx = prim.align === 'center' ? -width / 2 : prim.align === 'right' ? -width : 0;
        page.drawText(fitText(font, prim.s), { x: at.x + dx, y: at.y, size, font, color: ink, rotate: radians(prim.rot) });
      }
    }
  }
  page.pushOperators(popGraphicsState());
}

function modelPoint(layout: SheetLayout, point: Vec2): Vec2 {
  const x = layout.viewport.x + layout.viewport.w / 2 + (point.x - layout.center.x) / layout.modelPerPaper;
  const y = layout.viewport.y + layout.viewport.h / 2 + (point.y - layout.center.y) / layout.modelPerPaper;
  return { x: x * PT, y: y * PT };
}

function strokeRect(page: PDFPage, box: PaperRect, width: number, color: ReturnType<typeof rgb>): void {
  page.drawRectangle({ x: box.x * PT, y: box.y * PT, width: box.w * PT, height: box.h * PT, borderColor: color, borderWidth: width });
}

function strokePen(page: PDFPage, pen: PenId): void {
  const style = PENS[pen];
  page.pushOperators(setLineWidth(style.width), setStrokingRgbColor(...style.color));
  if (style.dash) page.pushOperators(setDashPattern(style.dash, 0));
}

function trace(page: PDFPage, pts: Vec2[], closed: boolean): void {
  const first = pts[0];
  if (!first) return;
  page.pushOperators(moveTo(first.x, first.y));
  for (const point of pts.slice(1)) page.pushOperators(lineTo(point.x, point.y));
  if (closed) page.pushOperators(closePath());
}

/** A circular arc as cubic segments of at most 90 degrees. */
function arcCurve(layout: SheetLayout, center: Vec2, radius: number, start: number, sweep: number) {
  if (!(radius > 0) || !Number.isFinite(start) || !Number.isFinite(sweep) || sweep === 0) return [];
  // A sweep past a full turn only redraws the circle; clamp it so a hostile value cannot multiply the work.
  sweep = Math.max(-Math.PI * 2, Math.min(Math.PI * 2, sweep));
  const steps = Math.min(MAX_ARC_SEGMENTS, Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2))));
  const delta = sweep / steps;
  const at = (angle: number) => modelPoint(layout, { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) });
  let angle = start;
  let current = at(angle);
  const ops = [moveTo(current.x, current.y)];
  for (let i = 0; i < steps; i++) {
    const next = angle + delta;
    const p0 = current;
    const p1 = at(next);
    const k = ((4 / 3) * Math.tan(delta / 4) * radius) / layout.modelPerPaper * PT;
    const c1 = { x: p0.x + k * -Math.sin(angle), y: p0.y + k * Math.cos(angle) };
    const c2 = { x: p1.x - k * -Math.sin(next), y: p1.y - k * Math.cos(next) };
    ops.push(appendBezierCurve(c1.x, c1.y, c2.x, c2.y, p1.x, p1.y));
    angle = next;
    current = p1;
  }
  return ops;
}

function hex(color: string): [number, number, number] {
  const n = Number.parseInt(color.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
