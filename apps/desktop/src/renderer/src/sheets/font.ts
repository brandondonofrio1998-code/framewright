import type { SheetPdfOptions } from '@framewright/core';

/**
 * The font the PDF sheet is drawn with. None is bundled yet, so the sheet uses the built-in Helvetica and
 * characters it cannot draw appear as “?” with a warning. To bundle one, return its bytes and a font engine
 * (`@pdf-lib/fontkit`) from here and list the font in ASSETS.md.
 */
export function loadSheetFont(): Promise<SheetPdfOptions['font'] | null> {
  return Promise.resolve(null);
}
