import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RecoveryEntry } from '../shared/ipc';
import { AUTOSAVE_OVERHEAD_BYTES, MAX_PLAN_BYTES, readTextBounded, writeFileAtomic } from './fs-utils';

const DOC_ID = /^[A-Za-z0-9-]{1,64}$/;

interface StoredAutosave extends RecoveryEntry {
  text: string;
}

export function isValidDocId(docId: unknown): docId is string {
  return typeof docId === 'string' && DOC_ID.test(docId);
}

/** One autosave file per open document, in `<userData>/autosave`. Anything left at launch is recoverable. */
export class AutosaveStore {
  constructor(
    private readonly dir: string,
    private readonly limit = MAX_PLAN_BYTES + AUTOSAVE_OVERHEAD_BYTES,
  ) {}

  private fileFor(docId: string): string {
    if (!isValidDocId(docId)) throw new Error('Invalid document id');
    return join(this.dir, `${docId}.json`);
  }

  async write(entry: Omit<StoredAutosave, 'savedAt'>, savedAt = new Date().toISOString()): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const stored: StoredAutosave = { ...entry, savedAt };
    await writeFileAtomic(this.fileFor(entry.docId), JSON.stringify(stored));
  }

  async read(docId: string): Promise<StoredAutosave | null> {
    try {
      const parsed = JSON.parse(await readTextBounded(this.fileFor(docId), this.limit)) as Partial<StoredAutosave>;
      if (typeof parsed.text !== 'string' || parsed.docId !== docId) return null;
      return {
        docId,
        title: typeof parsed.title === 'string' ? parsed.title : 'Untitled',
        savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
        originalPath: typeof parsed.originalPath === 'string' ? parsed.originalPath : null,
        text: parsed.text,
      };
    } catch {
      return null;
    }
  }

  async list(): Promise<RecoveryEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const entries: RecoveryEntry[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const stored = await this.read(name.slice(0, -'.json'.length));
      if (stored) entries.push({ docId: stored.docId, title: stored.title, savedAt: stored.savedAt, originalPath: stored.originalPath });
    }
    return entries.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  async clear(docId: string): Promise<void> {
    await rm(this.fileFor(docId), { force: true });
  }
}

/**
 * Orders recovery writes and clears for each document so they never overlap on disk, and drops a
 * snapshot older than one already written for the same document by the same window. A clear queued
 * after a write always runs after it, so a slow write cannot bring back a cleared entry.
 */
export class RecoveryWriter {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly latest = new Map<string, number>();

  constructor(private readonly store: AutosaveStore) {}

  private run<T>(docId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(docId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => undefined);
    this.chains.set(docId, tail);
    void tail.then(() => {
      if (this.chains.get(docId) === tail) this.chains.delete(docId);
    });
    return next;
  }

  /** `source` identifies the window, whose revisions only grow. Returns whether the snapshot was older than one on disk. */
  write(source: string, revision: number, entry: Omit<StoredAutosave, 'savedAt'>): Promise<{ stale: boolean }> {
    if (!isValidDocId(entry.docId)) return Promise.reject(new Error('Invalid document id'));
    const key = `${source}\u0000${entry.docId}`;
    return this.run(entry.docId, async () => {
      if (revision <= (this.latest.get(key) ?? -Infinity)) return { stale: true };
      await this.store.write(entry);
      this.latest.set(key, revision);
      return { stale: false };
    });
  }

  clear(docId: string): Promise<void> {
    if (!isValidDocId(docId)) return Promise.reject(new Error('Invalid document id'));
    return this.run(docId, () => this.store.clear(docId));
  }

  /** Waits for every queued operation on a document. */
  idle(docId: string): Promise<void> {
    return (this.chains.get(docId) ?? Promise.resolve()).then(() => undefined);
  }
}
