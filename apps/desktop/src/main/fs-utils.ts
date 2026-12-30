import { randomBytes } from 'node:crypto';
import { copyFile, open, rename, rm, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';

export const PLAN_EXTENSION = '.fwplan';
const OPENABLE_EXTENSIONS = new Set([PLAN_EXTENSION, '.plan']);
export const MAX_PLAN_BYTES = 256 * 1024 * 1024;
/** Room for the recovery wrapper's own fields (title, path, timestamps) around a plan. */
export const AUTOSAVE_OVERHEAD_BYTES = 64 * 1024;

/** Size of text as it will be written, in UTF-8 bytes (not UTF-16 code units). */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** True when `data` is a string that fits `limit` bytes once encoded. */
export function isTextWithin(data: unknown, limit = MAX_PLAN_BYTES): data is string {
  return typeof data === 'string' && utf8Bytes(data) <= limit;
}

export class FileTooLargeError extends Error {}

/**
 * Reads a whole text file, refusing anything over `limit` bytes. The size is checked on the
 * opened handle and the read stops at the limit, so a file that grows after the check cannot
 * make it read more.
 */
export async function readTextBounded(path: string, limit = MAX_PLAN_BYTES): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('That is not a file.');
    if (info.size > limit) throw new FileTooLargeError('The file is too large.');
    const buffer = Buffer.alloc(Math.min(info.size, limit) + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > limit) throw new FileTooLargeError('The file is too large.');
    return buffer.subarray(0, filled).toString('utf8');
  } finally {
    await handle.close();
  }
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Writes via a temp file + fsync + rename so a crash never leaves a half-written file. */
export async function writeFileAtomic(path: string, data: string | Uint8Array, { backup = false } = {}): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await open(tmp, 'w');
  try {
    if (typeof data === 'string') await handle.writeFile(data, 'utf8');
    else await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (backup && (await exists(path))) await copyFile(path, `${path}.bak`);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export function displayNameFor(path: string): string {
  return basename(path, extname(path));
}

export function withPlanExtension(path: string): string {
  return extname(path).toLowerCase() === PLAN_EXTENSION ? path : `${path}${PLAN_EXTENSION}`;
}

export function isOpenablePlanPath(path: string): boolean {
  return OPENABLE_EXTENSIONS.has(extname(path).toLowerCase());
}

/** Picks a plan file path out of a command line (Windows file association, second instance). */
export function planPathFromArgv(argv: readonly string[]): string | null {
  for (let i = argv.length - 1; i >= 1; i--) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('-') && isOpenablePlanPath(arg)) return arg;
  }
  return null;
}
