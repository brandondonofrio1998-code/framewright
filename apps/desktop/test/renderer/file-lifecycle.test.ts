import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileRef, IpcResult } from '../../src/shared/ipc';

vi.mock('../../src/renderer/src/view3d/textures', () => ({ TEXTURE_URLS: {} }));

/** A promise the test resolves by hand, so ordering is exact and nothing sleeps. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function ref(name: string): FileRef {
  return { handle: `h-${name}`, displayName: name, path: `/plans/${name}.fwplan` };
}

type Fw = ReturnType<typeof makeFw>;
function makeFw() {
  return {
    file: {
      save: vi.fn<(handle: string, text: string) => Promise<IpcResult<FileRef>>>(),
      saveAs: vi.fn<(name: string, text: string) => Promise<IpcResult<FileRef> | null>>(),
      openDialog: vi.fn(),
      openHandle: vi.fn(),
    },
    app: {
      showMessage: vi.fn(async () => undefined),
      confirmDiscard: vi.fn<(title: string) => Promise<'save' | 'discard' | 'cancel'>>(),
      closeWindow: vi.fn(),
    },
    autosave: {
      write: vi.fn(async () => ({ ok: true as const, value: { stale: false } })),
      clear: vi.fn(async () => ({ ok: true as const, value: null })),
      read: vi.fn(),
    },
  };
}

let fw: Fw;
let actions: typeof import('../../src/renderer/src/document/file-actions');
let store: typeof import('../../src/renderer/src/document/store');

let nextX = 0;
async function edit(): Promise<void> {
  const state = store.useDocument.getState();
  const typeId = Object.keys(state.doc.wallTypes)[0]!;
  const x = (nextX += 240);
  const result = store.dispatch('wall.draw', { levelId: state.activeLevelId, typeId, points: [{ x, y: 0 }, { x: x + 120, y: 0 }], closed: false });
  if (!result.ok) throw new Error(result.error);
}

beforeEach(async () => {
  vi.resetModules();
  fw = makeFw();
  vi.stubGlobal('window', { fw });
  vi.stubGlobal('document', { documentElement: { dataset: {}, classList: { toggle: () => undefined } } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  store = await import('../../src/renderer/src/document/store');
  actions = await import('../../src/renderer/src/document/file-actions');
  store.replaceDocument(store.blankDocument(), ref('A'));
});

describe('FW-04: saving and replacing the document never lose edits or cross wires', () => {
  it('Save and Close writes edits made while an earlier save was in flight', async () => {
    const first = deferred<IpcResult<FileRef>>();
    const texts: string[] = [];
    fw.file.save.mockImplementationOnce(async (_h, text) => (texts.push(text), first.promise));
    fw.file.save.mockImplementation(async (_h, text) => (texts.push(text), { ok: true, value: ref('A') }));

    await edit();
    const saving = actions.save();
    await flush();
    await edit();
    const revisionAfterEdit = store.history.doc;
    const closing = actions.saveAndClose();
    first.resolve({ ok: true, value: ref('A') });
    await expect(saving).resolves.toBe(false);
    await closing;

    expect(texts).toHaveLength(2);
    expect(JSON.parse(texts[1]!).elements).toEqual(JSON.parse(JSON.stringify(revisionAfterEdit.elements)));
    expect(store.useDocument.getState().dirty).toBe(false);
    expect(fw.app.closeWindow).toHaveBeenCalledTimes(1);
  });

  it('does not close when the follow-up save fails', async () => {
    fw.file.save.mockResolvedValue({ ok: false, error: 'disk full' });
    await edit();
    await actions.saveAndClose();
    expect(fw.app.closeWindow).not.toHaveBeenCalled();
    expect(store.useDocument.getState().dirty).toBe(true);
  });

  it('a save cannot attach its file to a document that replaced it', async () => {
    const pending = deferred<IpcResult<FileRef>>();
    fw.file.save.mockReturnValueOnce(pending.promise);
    await edit();
    const saving = actions.save();
    await flush();
    // Something outside the queue replaces the document while the save is pending.
    store.replaceDocument(store.blankDocument(), ref('B'));
    pending.resolve({ ok: true, value: ref('A') });
    await saving;
    expect(store.useDocument.getState().file).toEqual(ref('B'));
  });

  it('New waits for a pending save instead of discarding over it', async () => {
    const pending = deferred<IpcResult<FileRef>>();
    fw.file.save.mockReturnValueOnce(pending.promise);
    await edit();
    const saving = actions.save();
    const replacing = actions.newPlan();
    await flush();
    expect(fw.app.confirmDiscard).not.toHaveBeenCalled();
    pending.resolve({ ok: true, value: ref('A') });
    await saving;
    await replacing;
    expect(fw.app.confirmDiscard).not.toHaveBeenCalled();
    expect(store.useDocument.getState().file).toBeNull();
  });

  it('Save after Save As writes to the new file', async () => {
    fw.file.saveAs.mockResolvedValue({ ok: true, value: ref('B') });
    fw.file.save.mockResolvedValue({ ok: true, value: ref('B') });
    await edit();
    const a = actions.saveAs();
    await edit();
    const b = actions.save();
    await a;
    await b;
    expect(fw.file.save).toHaveBeenCalledWith('h-B', expect.any(String));
  });

  it('keeps recovery when edits happened during the save', async () => {
    const pending = deferred<IpcResult<FileRef>>();
    fw.file.save.mockReturnValueOnce(pending.promise);
    await edit();
    const saving = actions.save();
    await flush();
    await edit();
    pending.resolve({ ok: true, value: ref('A') });
    await saving;
    expect(fw.autosave.clear).not.toHaveBeenCalled();
    expect(store.useDocument.getState().dirty).toBe(true);
  });
});

describe('FW-05: recovery survives cancelled and failed opens', () => {
  it.each([
    ['the picker is cancelled', () => fw.file.openDialog.mockResolvedValue(null)],
    ['the file is not a plan', () => fw.file.openDialog.mockResolvedValue({ ok: true, value: { ...ref('X'), text: 'nope' } })],
    ['the read fails', () => fw.file.openDialog.mockResolvedValue({ ok: false, error: 'gone' })],
  ])('keeps the old recovery and document when %s', async (_label, arrange) => {
    arrange();
    fw.app.confirmDiscard.mockResolvedValue('discard');
    await edit();
    const before = store.history.doc;
    await actions.openPlan();
    expect(fw.autosave.clear).not.toHaveBeenCalled();
    expect(store.history.doc).toBe(before);
    expect(store.useDocument.getState().dirty).toBe(true);
  });

  it('clears the discarded recovery once the new plan is open', async () => {
    const blank = store.blankDocument();
    const { serializeDocument } = await import('@framewright/core');
    fw.file.openDialog.mockResolvedValue({ ok: true, value: { ...ref('X'), text: serializeDocument(blank) } });
    fw.app.confirmDiscard.mockResolvedValue('discard');
    await edit();
    const oldId = store.history.doc.meta.id;
    await actions.openPlan();
    expect(fw.autosave.clear).toHaveBeenCalledWith(oldId);
    expect(store.history.doc.meta.id).toBe(blank.meta.id);
  });
});

describe('FW-05: autosave is confirmed before it counts', () => {
  it('retries a failed write on the next tick without another edit', async () => {
    const { createAutosave } = await import('../../src/renderer/src/document/sync');
    fw.autosave.write.mockResolvedValueOnce({ ok: false, error: 'disk full' } as never);
    const problems: (string | null)[] = [];
    const autosave = createAutosave((p) => problems.push(p));
    await edit();
    await autosave();
    await autosave();
    expect(fw.autosave.write).toHaveBeenCalledTimes(2);
    expect(problems).toEqual([expect.stringMatching(/Recovery copy not saved/), null]);
    await autosave();
    expect(fw.autosave.write).toHaveBeenCalledTimes(2);
  });

  it('retries after a rejected IPC call', async () => {
    const { createAutosave } = await import('../../src/renderer/src/document/sync');
    fw.autosave.write.mockRejectedValueOnce(new Error('ipc gone'));
    const autosave = createAutosave(() => undefined);
    await edit();
    await autosave();
    await autosave();
    expect(fw.autosave.write).toHaveBeenCalledTimes(2);
  });

  it('sends the revision and runs one write at a time', async () => {
    const { createAutosave } = await import('../../src/renderer/src/document/sync');
    const pending = deferred<{ ok: true; value: { stale: boolean } }>();
    fw.autosave.write.mockReturnValueOnce(pending.promise);
    const autosave = createAutosave(() => undefined);
    await edit();
    const first = autosave();
    await autosave();
    expect(fw.autosave.write).toHaveBeenCalledTimes(1);
    expect(fw.autosave.write).toHaveBeenCalledWith(expect.objectContaining({ revision: store.useDocument.getState().revision }));
    pending.resolve({ ok: true, value: { stale: false } });
    await first;
  });
});
