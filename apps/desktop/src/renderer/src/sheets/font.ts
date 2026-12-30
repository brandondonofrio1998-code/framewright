/**
 * The font the PDF sheet is drawn with. Null until a font is bundled: the sheet then uses the
 * built-in Helvetica, and characters it cannot draw appear as “?” with a warning.
 */
const SHEET_FONT_URL: string | null = null;

let cached: Promise<Uint8Array | null> | null = null;

/** Loads the bundled sheet font once. Resolves to null when there is none or it cannot be read. */
export function loadSheetFont(): Promise<Uint8Array | null> {
  if (!SHEET_FONT_URL) return Promise.resolve(null);
  const url = SHEET_FONT_URL;
  cached ??= fetch(url)
    .then(async (response) => (response.ok ? new Uint8Array(await response.arrayBuffer()) : null))
    .catch(() => null);
  return cached;
}
