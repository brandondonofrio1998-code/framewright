import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FileRef } from '../shared/ipc';
import { displayNameFor } from './fs-utils';

/** The OS realpath, which also reports the stored letter case on macOS and Windows. */
const nativeRealpath = promisify(realpath.native);

/**
 * The path as the file system names it: symlinks resolved and, on case-insensitive volumes, the
 * stored letter case. A path that does not exist yet (a Save As target) is kept as given.
 */
export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await nativeRealpath(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Maps opaque handles to paths the user chose through a dialog, the recent list, or the OS.
 * Paths are compared exactly. Letter case is never folded: macOS and Windows can both host
 * case-sensitive folders where Plan.fwplan and plan.fwplan are different files. Callers pass
 * `canonicalPath()` results so the same file reached two ways shares one handle.
 */
export class FileHandles {
  private readonly byHandle = new Map<string, string>();
  private readonly byPath = new Map<string, string>();

  register(path: string): FileRef {
    const absolute = resolve(path);
    let handle = this.byPath.get(absolute);
    if (!handle) {
      handle = randomUUID();
      this.byPath.set(absolute, handle);
      this.byHandle.set(handle, absolute);
    }
    return { handle, displayName: displayNameFor(absolute), path: absolute };
  }

  resolve(handle: unknown): string | null {
    return typeof handle === 'string' ? (this.byHandle.get(handle) ?? null) : null;
  }
}
