import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutosaveStore, isValidDocId, RecoveryWriter } from '../src/main/autosave-store';
import { canonicalPath, FileHandles } from '../src/main/file-handles';
import { displayNameFor, FileTooLargeError, isOpenablePlanPath, isTextWithin, planPathFromArgv, readTextBounded, utf8Bytes, withPlanExtension, writeFileAtomic } from '../src/main/fs-utils';
import { MAX_RECENT, RecentFiles } from '../src/main/recent-files';

let dir: string;
beforeEach(() => {
  // Canonical, as the app stores paths: macOS links /var to /private/var, and Windows may give a short 8.3 name.
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'fw-main-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('fs-utils', () => {
  it('writes atomically, keeps a .bak of the previous version, and leaves no temp files', async () => {
    const file = join(dir, 'plan.fwplan');
    await writeFileAtomic(file, 'v1', { backup: true });
    await writeFileAtomic(file, 'v2', { backup: true });
    expect(readFileSync(file, 'utf8')).toBe('v2');
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('v1');
    expect(readdirSync(dir).sort()).toEqual(['plan.fwplan', 'plan.fwplan.bak']);
  });

  it('handles extensions and display names', () => {
    expect(withPlanExtension(join(dir, 'House'))).toBe(join(dir, 'House.fwplan'));
    expect(withPlanExtension(join(dir, 'House.FWPLAN'))).toBe(join(dir, 'House.FWPLAN'));
    expect(withPlanExtension(join(dir, 'House.plan'))).toBe(join(dir, 'House.plan.fwplan'));
    expect(displayNameFor(join(dir, 'Smith Residence.fwplan'))).toBe('Smith Residence');
    expect(isOpenablePlanPath('a.fwplan') && isOpenablePlanPath('b.PLAN') && !isOpenablePlanPath('c.json')).toBe(true);
  });

  it('finds a plan path in argv and ignores flags and the executable', () => {
    expect(planPathFromArgv(['Framewright.exe', '--flag', 'C:\\x\\House.fwplan'])).toBe('C:\\x\\House.fwplan');
    expect(planPathFromArgv(['Framewright.exe', '--allow-file-access-from-files'])).toBeNull();
    expect(planPathFromArgv(['C:\\weird.fwplan'])).toBeNull();
  });
});

describe('FileHandles', () => {
  it('issues one stable opaque handle per path and resolves only known handles', () => {
    const handles = new FileHandles();
    const a = handles.register(join(dir, 'a.fwplan'));
    expect(handles.register(join(dir, 'a.fwplan')).handle).toBe(a.handle);
    expect(a.handle).not.toContain('a.fwplan');
    expect(handles.resolve(a.handle)).toBe(join(dir, 'a.fwplan'));
    expect(handles.resolve('made-up')).toBeNull();
    expect(handles.resolve(42)).toBeNull();
  });
});

describe('RecentFiles', () => {
  it('keeps most recent first, de-duplicates, prunes missing files and caps the list', async () => {
    const recent = new RecentFiles(join(dir, 'recent.json'));
    const paths = Array.from({ length: MAX_RECENT + 2 }, (_, i) => join(dir, `p${i}.fwplan`));
    for (const p of paths) {
      writeFileSync(p, '{}');
      await recent.add(p);
    }
    await recent.add(paths[3]!);
    const list = await recent.list();
    expect(list).toHaveLength(MAX_RECENT);
    expect(list[0]).toBe(paths[3]);
    expect(new Set(list).size).toBe(list.length);

    rmSync(paths[3]!);
    expect(await recent.list()).not.toContain(paths[3]);
    await recent.clear();
    expect(await recent.list()).toEqual([]);
  });

  it('treats a corrupt store as empty', async () => {
    writeFileSync(join(dir, 'recent.json'), '{nope');
    expect(await new RecentFiles(join(dir, 'recent.json')).list()).toEqual([]);
  });
});

describe('AutosaveStore', () => {
  it('writes, lists newest first, reads and clears', async () => {
    const store = new AutosaveStore(join(dir, 'autosave'));
    await store.write({ docId: 'doc-a', title: 'A', originalPath: null, text: '{"a":1}' }, '2026-01-01T00:00:00Z');
    await store.write({ docId: 'doc-b', title: 'B', originalPath: 'C:\\b.fwplan', text: '{"b":1}' }, '2026-01-02T00:00:00Z');
    expect((await store.list()).map((e) => e.docId)).toEqual(['doc-b', 'doc-a']);
    expect(await store.read('doc-b')).toMatchObject({ title: 'B', originalPath: 'C:\\b.fwplan', text: '{"b":1}' });
    await store.clear('doc-b');
    expect((await store.list()).map((e) => e.docId)).toEqual(['doc-a']);
  });

  it('rejects document ids that could escape the folder', async () => {
    expect(isValidDocId('../../evil')).toBe(false);
    expect(isValidDocId('3f0c2a4e-1b7d-4c55-9a51-0d6f3e2b9c01')).toBe(true);
    const store = new AutosaveStore(join(dir, 'autosave'));
    await expect(store.write({ docId: '..\\x', title: '', originalPath: null, text: '' })).rejects.toThrow('Invalid document id');
  });

  it('skips unreadable entries and returns [] for a missing folder', async () => {
    const store = new AutosaveStore(join(dir, 'autosave'));
    expect(await store.list()).toEqual([]);
    await store.write({ docId: 'ok', title: 'ok', originalPath: null, text: '{}' });
    writeFileSync(join(dir, 'autosave', 'broken.json'), 'not json');
    expect((await store.list()).map((e) => e.docId)).toEqual(['ok']);
  });
});

describe('FW-17: size limits count UTF-8 bytes on both write and read', () => {
  it('measures multi-byte text by its encoded size', () => {
    const text = '東'.repeat(100); // 100 UTF-16 units, 300 UTF-8 bytes
    expect(text.length).toBe(100);
    expect(utf8Bytes(text)).toBe(300);
    expect(isTextWithin(text, 200)).toBe(false);
    expect(isTextWithin(text, 300)).toBe(true);
    expect(isTextWithin(42, 300)).toBe(false);
  });

  it('agrees with the writer: what fits on write can be read back, what does not is refused on read', async () => {
    const file = join(dir, 'plan.fwplan');
    const fits = 'é'.repeat(50); // 100 bytes
    expect(isTextWithin(fits, 100)).toBe(true);
    await writeFileAtomic(file, fits);
    await expect(readTextBounded(file, 100)).resolves.toBe(fits);
    await writeFileAtomic(file, fits + 'é');
    await expect(readTextBounded(file, 100)).rejects.toBeInstanceOf(FileTooLargeError);
  });

  it('refuses an oversized recovery file instead of parsing it', async () => {
    const store = new AutosaveStore(dir, 50);
    await store.write({ docId: 'doc-1', title: 'T', originalPath: null, text: 'x'.repeat(200) });
    await expect(store.read('doc-1')).resolves.toBeNull();
    const roomy = new AutosaveStore(dir, 10_000);
    await expect(roomy.read('doc-1')).resolves.toMatchObject({ docId: 'doc-1' });
  });
});

describe('FW-06: file handles never merge different files by letter case', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['darwin', 'win32', 'linux'] as const)('keeps Plan.fwplan and plan.fwplan apart on %s', (platform) => {
    vi.stubGlobal('process', { ...process, platform });
    const handles = new FileHandles();
    const upper = handles.register(join(dir, 'Plan.fwplan'));
    const lower = handles.register(join(dir, 'plan.fwplan'));
    expect(lower.handle).not.toBe(upper.handle);
    expect(handles.resolve(upper.handle)).toBe(join(dir, 'Plan.fwplan'));
    expect(handles.resolve(lower.handle)).toBe(join(dir, 'plan.fwplan'));
    expect(lower.path).toBe(handles.resolve(lower.handle));
  });

  it('gives the same file reached through a symlink one handle', async () => {
    const real = join(dir, 'real.fwplan');
    writeFileSync(real, '{}');
    symlinkSync(real, join(dir, 'link.fwplan'));
    const handles = new FileHandles();
    const a = handles.register(await canonicalPath(real));
    const b = handles.register(await canonicalPath(join(dir, 'link.fwplan')));
    expect(b.handle).toBe(a.handle);
  });

  it('keeps a not-yet-existing save target as given', async () => {
    expect(await canonicalPath(join(dir, 'New.fwplan'))).toBe(join(dir, 'New.fwplan'));
  });

  it('keeps recent files that differ only in case', async () => {
    const recent = new RecentFiles(join(dir, 'recent.json'));
    for (const name of ['Plan.fwplan', 'plan.fwplan']) {
      writeFileSync(join(dir, name), '{}');
      await recent.add(join(dir, name));
    }
    expect(await recent.list()).toHaveLength(readdirSync(dir).filter((n) => n.endsWith('.fwplan')).length);
  });
});

/** A store whose writes finish only when the test says so. */
function deferredStore() {
  const written: string[] = [];
  const cleared: string[] = [];
  const pending: (() => void)[] = [];
  const store = {
    write: (entry: { text: string }) =>
      new Promise<void>((resolve) => {
        pending.push(() => {
          written.push(entry.text);
          resolve();
        });
      }),
    clear: async (docId: string) => {
      cleared.push(docId);
      written.push(`<cleared ${docId}>`);
    },
  } as unknown as AutosaveStore;
  return { store, written, cleared, pending };
}

const entry = (text: string) => ({ docId: 'doc-1', title: 'T', originalPath: null, text });
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('FW-05: recovery writes and clears are ordered per document', () => {
  it('never replaces a newer snapshot with an older one', async () => {
    const { store, written, pending } = deferredStore();
    const writer = new RecoveryWriter(store);
    const newer = writer.write('w1', 6, entry('r6'));
    const older = writer.write('w1', 5, entry('r5'));
    await flush();
    pending.shift()?.();
    await expect(newer).resolves.toEqual({ stale: false });
    await expect(older).resolves.toEqual({ stale: true });
    expect(written).toEqual(['r6']);
  });

  it('runs a clear after the write queued before it, so the write cannot bring the entry back', async () => {
    const { store, written, pending } = deferredStore();
    const writer = new RecoveryWriter(store);
    const write = writer.write('w1', 1, entry('r1'));
    const clear = writer.clear('doc-1');
    await flush();
    pending.shift()?.();
    await write;
    await clear;
    expect(written).toEqual(['r1', '<cleared doc-1>']);
  });

  it('accepts newer writes after a clear', async () => {
    const { store, written, pending } = deferredStore();
    const writer = new RecoveryWriter(store);
    await writer.clear('doc-1');
    const next = writer.write('w1', 9, entry('r9'));
    await flush();
    pending.shift()?.();
    await expect(next).resolves.toEqual({ stale: false });
    expect(written).toEqual(['<cleared doc-1>', 'r9']);
  });

  it('rejects an unsafe document id instead of ignoring it', async () => {
    const writer = new RecoveryWriter(new AutosaveStore(dir));
    await expect(writer.write('w1', 1, { ...entry('x'), docId: 'doc with spaces' })).rejects.toThrow(/Invalid document id/);
    await expect(writer.clear('../x')).rejects.toThrow(/Invalid document id/);
  });

  it('reports a failed write and keeps the queue moving', async () => {
    const store = { write: vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined), clear: vi.fn() } as unknown as AutosaveStore;
    const writer = new RecoveryWriter(store);
    await expect(writer.write('w1', 1, entry('a'))).rejects.toThrow('disk full');
    await expect(writer.write('w1', 1, entry('a'))).resolves.toEqual({ stale: false });
  });
});
