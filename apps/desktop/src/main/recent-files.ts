import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { canonicalPath } from './file-handles';
import { exists, writeFileAtomic } from './fs-utils';

export const MAX_RECENT = 12;

/**
 * Paths are stored canonical (see `canonicalPath`): on a case-insensitive disk the OS gives one spelling
 * for a file, so equal files have equal paths, and case is never folded by hand.
 */
const samePath = (a: string, b: string) => a === b;

/** Most-recent-first list of plan paths, persisted as JSON in the app-data folder. */
export class RecentFiles {
  constructor(private readonly storePath: string) {}

  private async read(): Promise<string[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.storePath, 'utf8'));
      return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
    } catch {
      return [];
    }
  }

  private async write(paths: string[]): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true });
    await writeFileAtomic(this.storePath, JSON.stringify(paths, null, 2));
  }

  async add(path: string): Promise<void> {
    const canonical = await canonicalPath(path);
    const paths = (await this.read()).filter((p) => !samePath(p, canonical));
    await this.write([canonical, ...paths].slice(0, MAX_RECENT));
  }

  /** Existing files only, each once; missing ones and other spellings of the same file are pruned from the store. */
  async list(): Promise<string[]> {
    const paths = await this.read();
    const present: string[] = [];
    for (const p of paths) {
      if (!(await exists(p))) continue;
      const canonical = await canonicalPath(p);
      if (!present.some((q) => samePath(q, canonical))) present.push(canonical);
    }
    if (present.length !== paths.length || present.some((p, i) => p !== paths[i])) await this.write(present);
    return present;
  }

  async clear(): Promise<void> {
    await this.write([]);
  }
}
