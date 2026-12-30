import { loadDocument, materialsCsv, materialsList, parseDxf, planDxf, planGlb, serializeDocument, sheetPdfWithReport } from '@framewright/core';
import type { FileHandle, FileRef, IpcResult, OpenedFile } from '../../../shared/ipc';
import { loadSheetFont } from '../sheets/font';
import { TEXTURE_URLS } from '../view3d/textures';
import { blankDocument, documentTitle, getAppVersion, history, markSaved, replaceDocument, useDocument } from './store';

/**
 * Every operation that writes the plan or replaces the document runs here, one at a time, in the
 * order it was asked for. A save therefore always sees the document as it is when its turn comes,
 * and nothing can replace the document while a save of it is still in flight.
 */
let lifecycle: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = lifecycle.then(task, task);
  lifecycle = run.catch(() => undefined);
  return run;
}

/** Waits for every queued save, open and replace to finish. For tests. */
export function settled(): Promise<void> {
  return lifecycle.then(() => undefined);
}

function serializeForSave(): { written: typeof history.doc; text: string } {
  const written = history.doc;
  const text = serializeDocument({
    ...written,
    meta: { ...written.meta, modified: new Date().toISOString(), appVersion: getAppVersion() },
  });
  return { written, text };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * `saved`: what was written is still the current document. `stale`: the write succeeded but the plan
 * changed while it was in flight, so it stays dirty. `failed`: cancelled, refused, or an error.
 */
type WriteOutcome = 'saved' | 'stale' | 'failed';

/** Writes the current document. Edits made while the write was in flight keep the plan dirty. */
async function writeWith(save: (text: string) => Promise<IpcResult<FileRef> | null>): Promise<WriteOutcome> {
  const { generation } = useDocument.getState();
  let snapshot: ReturnType<typeof serializeForSave>;
  try {
    snapshot = serializeForSave();
  } catch (error) {
    await window.fw.app.showMessage({ type: 'error', message: 'The plan could not be saved.', detail: errorText(error) });
    return 'failed';
  }
  const { written, text } = snapshot;
  const result = await save(text);
  if (result === null) return 'failed';
  if (!result.ok) {
    await window.fw.app.showMessage({ type: 'error', message: 'The plan could not be saved.', detail: result.error });
    return 'failed';
  }
  if (!markSaved(written, result.value, generation)) return 'failed';
  if (history.doc !== written) return 'stale';
  // Recovery is only obsolete when nothing changed after the snapshot; otherwise it may hold newer edits.
  await clearRecovery(written.meta.id);
  return 'saved';
}

async function clearRecovery(docId: string): Promise<void> {
  try {
    await window.fw.autosave.clear(docId);
  } catch (error) {
    console.error('Could not clear the recovery file:', error);
  }
}

function saveAsNow(): Promise<WriteOutcome> {
  return writeWith((text) => window.fw.file.saveAs(documentTitle(useDocument.getState()), text));
}

function saveNow(): Promise<WriteOutcome> {
  // Read the file at the moment the save runs, not when it was asked for: a Save As may have run first.
  const file = useDocument.getState().file;
  if (!file) return saveAsNow();
  return writeWith((text) => window.fw.file.save(file.handle, text));
}

/** Saves until the plan is clean, so edits made during one write are written by the next. */
async function saveUntilClean(): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const outcome = await saveNow();
    if (outcome !== 'stale') return outcome === 'saved';
  }
  return false;
}

export function saveAs(): Promise<boolean> {
  return enqueue(async () => (await saveAsNow()) === 'saved');
}

/** Runs an export and reports any failure, so a thrown error never leaves the user without an explanation. */
async function exporting(message: string, task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    console.error(`${message}:`, error);
    await window.fw.app.showMessage({ type: 'error', message, detail: errorText(error) });
  }
}

/** Writes the derived materials list. The plan file and its saved state stay as they are. */
export function exportMaterials(): Promise<void> {
  return exporting('The materials list could not be saved.', async () => {
    const state = useDocument.getState();
    const result = await window.fw.file.exportCsv(`${documentTitle(state)} materials`, materialsCsv(materialsList(state.doc)));
    if (result === null) return;
    if (!result.ok) await window.fw.app.showMessage({ type: 'error', message: 'The materials list could not be saved.', detail: result.error });
  });
}

/** Writes the architectural sheet. The plan file and its saved state stay as they are. */
export function exportSheet(): Promise<void> {
  return exporting('The sheet could not be saved.', async () => {
    const state = useDocument.getState();
    const font = await loadSheetFont();
    const sheet = await sheetPdfWithReport(state.doc, state.activeLevelId, font ? { font } : {});
    const result = await window.fw.file.exportPdf(`${documentTitle(state)} sheet`, sheet.bytes);
    if (result === null) return;
    if (!result.ok) {
      await window.fw.app.showMessage({ type: 'error', message: 'The sheet could not be saved.', detail: result.error });
      return;
    }
    if (sheet.replaced.length > 0) {
      await window.fw.app.showMessage({
        type: 'warning',
        message: 'Some characters could not be drawn on the sheet.',
        detail: `The sheet's font has no letters for ${sheet.replaced.slice(0, 20).join(' ')}. They appear as “?”.`,
      });
    }
  });
}

/** Writes the active level's plan. The plan file and its saved state stay as they are. */
export function exportDxf(): Promise<void> {
  return exporting('The drawing could not be saved.', async () => {
    const state = useDocument.getState();
    const result = await window.fw.file.exportDxf(`${documentTitle(state)} plan`, planDxf(state.doc, state.activeLevelId));
    if (result === null) return;
    if (!result.ok) await window.fw.app.showMessage({ type: 'error', message: 'The drawing could not be saved.', detail: result.error });
  });
}

/** Reads a DXF onto the active level as a reference drawing. The lines do not become walls. */
export function importDxf(): Promise<void> {
  return exporting('The DXF could not be imported.', async () => {
    const opened = await window.fw.file.importDxf();
    if (opened === null) return;
    if (!opened.ok) {
      await window.fw.app.showMessage({ type: 'error', message: 'The DXF could not be imported.', detail: opened.error });
      return;
    }
    const parsed = parseDxf(opened.value.text);
    if (!parsed.ok) {
      await window.fw.app.showMessage({ type: 'error', message: 'The DXF could not be imported.', detail: parsed.error });
      return;
    }
    const result = history.dispatch('cad.import', { levelId: useDocument.getState().activeLevelId, name: opened.value.name, prims: parsed.prims });
    if (!result.ok) await window.fw.app.showMessage({ type: 'error', message: 'The DXF could not be imported.', detail: result.error });
  });
}

/** Writes the 3D model. The plan file and its saved state stay as they are. */
export function exportGlb(): Promise<void> {
  return exporting('The model could not be saved.', async () => {
    const state = useDocument.getState();
    const images = new Map<string, Uint8Array>();
    await Promise.all(
      Object.entries(TEXTURE_URLS).map(async ([id, urls]) => {
        const response = await fetch(urls.color);
        if (response.ok) images.set(id, new Uint8Array(await response.arrayBuffer()));
      }),
    );
    const result = await window.fw.file.exportGlb(`${documentTitle(state)} model`, planGlb(state.doc, images));
    if (result === null) return;
    if (!result.ok) await window.fw.app.showMessage({ type: 'error', message: 'The model could not be saved.', detail: result.error });
  });
}

export function save(): Promise<boolean> {
  return enqueue(async () => (await saveNow()) === 'saved');
}

export function saveAndClose(): Promise<void> {
  return enqueue(async () => {
    if (await saveUntilClean()) window.fw.app.closeWindow();
  });
}

/** Outcome of asking about unsaved changes. `discarded` names recovery to clear once the replacement has happened. */
type DiscardDecision = { proceed: false } | { proceed: true; discarded: string | null };

/** Asks to save unsaved changes. Runs inside the lifecycle queue. */
async function decideDiscard(): Promise<DiscardDecision> {
  const state = useDocument.getState();
  if (!state.dirty) return { proceed: true, discarded: null };
  const choice = await window.fw.app.confirmDiscard(documentTitle(state));
  if (choice === 'cancel') return { proceed: false };
  if (choice === 'save') return (await saveUntilClean()) ? { proceed: true, discarded: null } : { proceed: false };
  return { proceed: true, discarded: state.doc.meta.id };
}

/** Asks to save unsaved changes. Returns false if the user cancelled. */
export function confirmDiscardChanges(): Promise<boolean> {
  return enqueue(async () => {
    const decision = await decideDiscard();
    if (decision.proceed && decision.discarded) await clearRecovery(decision.discarded);
    return decision.proceed;
  });
}

/**
 * Replaces the current document after asking about unsaved changes. `load` returns the new document,
 * or null when it was cancelled or failed; the old document and its recovery are then left untouched.
 */
function replaceWith(load: () => Promise<(() => void) | null>): Promise<void> {
  return enqueue(async () => {
    const decision = await decideDiscard();
    if (!decision.proceed) return;
    const commit = await load();
    if (!commit) return;
    commit();
    if (decision.discarded) await clearRecovery(decision.discarded);
  });
}

export function newPlan(): Promise<void> {
  return replaceWith(async () => () => replaceDocument(blankDocument(), null));
}

/** Parses an opened file. Returns how to show it, or null after telling the user why it could not be opened. */
async function prepareOpened(opened: OpenedFile): Promise<(() => void) | null> {
  const result = loadDocument(opened.text);
  if (!result.ok) {
    await window.fw.app.showMessage({ type: 'error', message: `“${opened.displayName}” could not be opened.`, detail: result.error });
    return null;
  }
  const changedOnLoad = result.repairs.length > 0 || result.migratedFrom !== null;
  return () => {
    replaceDocument(result.doc, { handle: opened.handle, displayName: opened.displayName, path: opened.path }, { dirty: changedOnLoad });
    if (result.repairs.length > 0) {
      void window.fw.app.showMessage({
        type: 'warning',
        message: `“${opened.displayName}” had problems that were fixed automatically.`,
        detail: `${result.repairs.join('\n')}\n\nSave the plan to keep these fixes.`,
      });
    }
  };
}

export function openPlan(): Promise<void> {
  return replaceWith(async () => {
    const result = await window.fw.file.openDialog();
    if (result === null) return null;
    if (!result.ok) {
      await window.fw.app.showMessage({ type: 'error', message: 'The file could not be opened.', detail: result.error });
      return null;
    }
    return prepareOpened(result.value);
  });
}

export function openHandle(handle: FileHandle): Promise<void> {
  return replaceWith(async () => {
    const result = await window.fw.file.openHandle(handle);
    if (!result.ok) {
      await window.fw.app.showMessage({ type: 'error', message: 'The file could not be opened.', detail: result.error });
      return null;
    }
    return prepareOpened(result.value);
  });
}

export function restoreRecovered(docId: string): Promise<void> {
  return replaceWith(async () => {
    const result = await window.fw.autosave.read(docId);
    if (!result.ok) {
      await window.fw.app.showMessage({ type: 'error', message: 'The recovered plan could not be read.', detail: result.error });
      return null;
    }
    const loaded = loadDocument(result.value.text);
    if (!loaded.ok) {
      await window.fw.app.showMessage({ type: 'error', message: 'The recovered plan is damaged.', detail: loaded.error });
      return null;
    }
    return () => replaceDocument(loaded.doc, result.value.file, { dirty: true });
  });
}
