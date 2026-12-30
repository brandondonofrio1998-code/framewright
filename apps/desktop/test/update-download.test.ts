import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { downloadVerified, UpdateDownloadError, type UpdateFetch } from '../src/main/update-download';
import { assetForPlatform, parseChecksums, parseRelease } from '../src/shared/release';
import { isUpdateDownloadUrl } from '../src/shared/network-policy';

const REPO = 'https://github.com/brandondonofrio1998-code/framewright/releases/download/v0.2.0';
const installer = new TextEncoder().encode('pretend installer bytes');
const sha = createHash('sha256').update(installer).digest('hex');

function stagedDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('framewright-update-'));
}

function fakeNet(routes: Record<string, () => Response>): UpdateFetch & { seen: string[] } {
  const seen: string[] = [];
  const fetcher: UpdateFetch = async (url) => {
    seen.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected request ${url}`);
    return route();
  };
  return Object.assign(fetcher, { seen });
}

const request = { url: `${REPO}/Framewright-0.2.0-setup.exe`, name: 'Framewright-0.2.0-setup.exe', sha256: sha, maxBytes: 1024, userAgent: 'test' };

describe('FW-14: the updater installs only the exact, verified release asset', () => {
  it('ignores look-alike asset names and requires the exact installer for this version', () => {
    const release = parseRelease({
      tag_name: 'v0.2.0',
      assets: [
        { name: 'evil-setup.exe', browser_download_url: `${REPO}/evil-setup.exe` },
        { name: 'Framewright-0.1.0-setup.exe', browser_download_url: `${REPO}/old.exe` },
        { name: 'payload.dmg', browser_download_url: `${REPO}/payload.dmg` },
      ],
    })!;
    expect(assetForPlatform(release.assets, 'win32', release.version)).toBeNull();
    expect(assetForPlatform(release.assets, 'darwin', release.version)).toBeNull();
  });

  it('rejects a release tag that is not a plain version', () => {
    expect(parseRelease({ tag_name: 'v1.0.0/../../x', assets: [] })).toBeNull();
    expect(parseRelease({ tag_name: 'v1.2.3', assets: [] })?.version).toBe('1.2.3');
  });

  it('reads sha256sum output and drops ambiguous entries', () => {
    const sums = parseChecksums(`${sha}  Framewright-0.2.0-setup.exe\n${'a'.repeat(64)} *Framewright-0.2.0-universal.dmg\n${'b'.repeat(64)}  dup\n${'c'.repeat(64)}  dup\ngarbage\n`);
    expect(sums.get('Framewright-0.2.0-setup.exe')).toBe(sha);
    expect(sums.get('Framewright-0.2.0-universal.dmg')).toBe('a'.repeat(64));
    expect(sums.has('dup')).toBe(false);
  });

  it('allows only GitHub release hosts for downloads and redirects', () => {
    expect(isUpdateDownloadUrl(`${REPO}/x.exe`)).toBe(true);
    expect(isUpdateDownloadUrl('https://objects.githubusercontent.com/abc')).toBe(true);
    expect(isUpdateDownloadUrl('http://objects.githubusercontent.com/abc')).toBe(false);
    expect(isUpdateDownloadUrl('https://evil.example/x.exe')).toBe(false);
    expect(isUpdateDownloadUrl('https://github.com/someone-else/framewright/releases/download/v1/x.exe')).toBe(false);
    expect(isUpdateDownloadUrl('https://user:pw@objects.githubusercontent.com/abc')).toBe(false);
  });

  it('follows an allowed redirect and stages a matching file in a private folder', async () => {
    const before = new Set(stagedDirs());
    const fetcher = fakeNet({
      [request.url]: () => new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/blob' } }),
      'https://objects.githubusercontent.com/blob': () => new Response(installer),
    });
    const staged = await downloadVerified(fetcher, { ...request, size: installer.byteLength });
    expect(readFileSync(staged.file)).toEqual(Buffer.from(installer));
    expect(dirname(staged.file)).toBe(staged.dir);
    expect(before.has(staged.dir)).toBe(false);
    expect(fetcher.seen).toHaveLength(2);
  });

  it('refuses a redirect to another host without requesting it', async () => {
    const before = stagedDirs().length;
    const fetcher = fakeNet({ [request.url]: () => new Response(null, { status: 302, headers: { location: 'https://evil.example/payload.exe' } }) });
    await expect(downloadVerified(fetcher, request)).rejects.toThrow(/Refused a download from evil\.example/);
    expect(fetcher.seen).toEqual([request.url]);
    expect(stagedDirs().length).toBe(before);
  });

  it('deletes a download whose checksum does not match', async () => {
    const before = stagedDirs().length;
    const fetcher = fakeNet({ [request.url]: () => new Response(new TextEncoder().encode('tampered')) });
    await expect(downloadVerified(fetcher, request)).rejects.toThrow(/does not match the release checksum/);
    expect(stagedDirs().length).toBe(before);
  });

  it('stops an oversized download and an incomplete one', async () => {
    const big = fakeNet({ [request.url]: () => new Response(new Uint8Array(4096)) });
    await expect(downloadVerified(big, request)).rejects.toBeInstanceOf(UpdateDownloadError);
    const short = fakeNet({ [request.url]: () => new Response(installer) });
    await expect(downloadVerified(short, { ...request, size: installer.byteLength + 10 })).rejects.toThrow(/incomplete/);
  });

  it('refuses a staged name that could escape the folder', async () => {
    const fetcher = fakeNet({});
    await expect(downloadVerified(fetcher, { ...request, name: '../evil.exe' })).rejects.toThrow(/unexpected name/);
    expect(existsSync(`${tmpdir()}/evil.exe`)).toBe(false);
  });
});
