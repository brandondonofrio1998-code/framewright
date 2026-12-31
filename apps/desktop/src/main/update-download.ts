import { createHash } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isUpdateDownloadUrl } from '../shared/network-policy';

/** The fetch the updater uses: Electron's net.fetch in the app, a fake in tests. */
export type UpdateFetch = (url: string, init: { headers: Record<string, string>; redirect: 'manual' }) => Promise<Response>;

const MAX_REDIRECTS = 5;

export class UpdateDownloadError extends Error {}

/** Follows redirects by hand so every hop is checked against the release hosts before it is requested. */
async function fetchRelease(fetcher: UpdateFetch, url: string, userAgent: string): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isUpdateDownloadUrl(current)) throw new UpdateDownloadError(`Refused a download from ${safeHost(current)}.`);
    const response = await fetcher(current, { headers: { 'User-Agent': userAgent }, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new UpdateDownloadError('The download redirected without a destination.');
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok || !response.body) throw new UpdateDownloadError(`The download failed (${response.status}).`);
    return response;
  }
  throw new UpdateDownloadError('The download redirected too many times.');
}

function safeHost(raw: string): string {
  try {
    return new URL(raw).host || 'an unknown address';
  } catch {
    return 'an unknown address';
  }
}

/** Reads a response body, failing as soon as it passes `limit` bytes. Each chunk goes to `sink`. */
async function readLimited(response: Response, limit: number, sink: (chunk: Uint8Array) => Promise<void>): Promise<number> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new UpdateDownloadError('The download is larger than expected.');
  let total = 0;
  const reader = response.body!.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > limit) throw new UpdateDownloadError('The download is larger than expected.');
      await sink(value);
    }
  } finally {
    reader.releaseLock();
    await response.body!.cancel().catch(() => undefined);
  }
}

/** Downloads a small text asset, such as the checksum list, with a byte limit. */
export async function downloadText(fetcher: UpdateFetch, url: string, userAgent: string, limit: number): Promise<string> {
  const response = await fetchRelease(fetcher, url, userAgent);
  const chunks: Uint8Array[] = [];
  await readLimited(response, limit, async (chunk) => {
    chunks.push(chunk);
  });
  return Buffer.concat(chunks).toString('utf8');
}

export interface VerifiedDownload {
  /** The staged installer. */
  file: string;
  /** Private folder holding it; remove it when done. */
  dir: string;
}

export interface DownloadRequest {
  url: string;
  /** File name to stage under; must be a plain name. */
  name: string;
  /** Lowercase hex SHA-256 the file must match. */
  sha256: string;
  /** Size GitHub reported, if any. */
  size?: number;
  maxBytes: number;
  userAgent: string;
}

/**
 * Streams the installer into a new private temporary folder, created exclusively, checking the size as it
 * goes and the SHA-256 at the end. On any failure the folder is removed and nothing is left to run.
 */
export async function downloadVerified(fetcher: UpdateFetch, request: DownloadRequest): Promise<VerifiedDownload> {
  if (!/^[A-Za-z0-9._-]+$/.test(request.name) || request.name.startsWith('.')) throw new UpdateDownloadError('The installer has an unexpected name.');
  if (!/^[0-9a-f]{64}$/.test(request.sha256)) throw new UpdateDownloadError('The release checksum is malformed.');
  const limit = request.size === undefined ? request.maxBytes : Math.min(request.size, request.maxBytes);
  const dir = await mkdtemp(join(tmpdir(), 'framewright-update-'));
  const file = join(dir, request.name);
  try {
    const response = await fetchRelease(fetcher, request.url, request.userAgent);
    const hash = createHash('sha256');
    const handle = await open(file, 'wx', 0o600);
    let total: number;
    try {
      total = await readLimited(response, limit, async (chunk) => {
        hash.update(chunk);
        await handle.write(chunk);
      });
    } finally {
      await handle.close();
    }
    if (request.size !== undefined && total !== request.size) throw new UpdateDownloadError('The download is incomplete.');
    if (hash.digest('hex') !== request.sha256) throw new UpdateDownloadError('The download does not match the release checksum.');
    return { file, dir };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
