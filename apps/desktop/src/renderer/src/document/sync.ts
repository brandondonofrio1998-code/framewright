import { hiddenLayersOf, serializeDocument } from '@framewright/core';
import type { DocState } from '../../../shared/ipc';
import { useAppearance } from '../app/appearance';
import { notify } from '../editor/store';
import { documentTitle, useDocument, type DocumentState } from './store';

function docStateOf(state: DocumentState): DocState {
  const hidden = hiddenLayersOf(state.doc);
  document.documentElement.dataset.hidden = hidden.join(' ');
  return {
    docId: state.doc.meta.id,
    title: documentTitle(state),
    dirty: state.dirty,
    handle: state.file?.handle ?? null,
    undoLabel: state.undoLabel,
    redoLabel: state.redoLabel,
    dark: useAppearance.getState().dark,
    hiddenLayers: [...hidden],
    layerSets: (state.doc.layerSets ?? []).map((set) => ({ id: set.id, name: set.name })),
    activeLayerSet: state.doc.activeLayerSet ?? null,
  };
}

/** Mirrors title/dirty/undo labels to the main process and autosaves unsaved changes. */
export function startDocumentSync(autosaveIntervalMs: number): () => void {
  let lastSent = '';
  const push = (state: DocumentState) => {
    const docState = docStateOf(state);
    const key = JSON.stringify(docState);
    if (key === lastSent) return;
    lastSent = key;
    window.fw.app.setDocState(docState);
  };
  push(useDocument.getState());
  const unsubscribe = useDocument.subscribe(push);
  const unwatchAppearance = useAppearance.subscribe(() => push(useDocument.getState()));

  const autosave = createAutosave();
  const tick = () => void autosave();
  const timer = window.setInterval(tick, autosaveIntervalMs);
  window.addEventListener('blur', tick);

  return () => {
    unsubscribe();
    unwatchAppearance();
    window.clearInterval(timer);
    window.removeEventListener('blur', tick);
  };
}

const RECOVERY_PROBLEM = 'Recovery copy not saved. Framewright will keep trying.';

/**
 * Returns the autosave step. A revision counts as autosaved only once main confirms it is on disk,
 * so a failed write is retried on the next tick even if nothing changes. One write runs at a time.
 */
export function createAutosave(report: (problem: string | null) => void = notifyRecovery): () => Promise<void> {
  let autosavedRevision = -1;
  let skippedRevision = -1;
  let running = false;
  let reported = false;
  const setProblem = (problem: string | null) => {
    if (reported === (problem !== null)) return;
    reported = problem !== null;
    report(problem);
  };
  return async () => {
    if (running) return;
    const state = useDocument.getState();
    if (!state.dirty || state.revision === autosavedRevision || state.revision === skippedRevision) return;
    running = true;
    try {
      let text: string;
      try {
        text = serializeDocument(state.doc);
      } catch (error) {
        // The document cannot be written as it is; retrying the same revision would fail the same way.
        skippedRevision = state.revision;
        console.error('Autosave skipped:', error);
        setProblem(RECOVERY_PROBLEM);
        return;
      }
      const result = await window.fw.autosave.write({
        docId: state.doc.meta.id,
        title: documentTitle(state),
        handle: state.file?.handle ?? null,
        text,
        revision: state.revision,
      });
      if (result.ok) {
        autosavedRevision = state.revision;
        setProblem(null);
      } else {
        console.error('Autosave failed:', result.error);
        setProblem(RECOVERY_PROBLEM);
      }
    } catch (error) {
      console.error('Autosave failed:', error);
      setProblem(RECOVERY_PROBLEM);
    } finally {
      running = false;
    }
  };
}

function notifyRecovery(problem: string | null): void {
  notify(problem);
}
