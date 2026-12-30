export interface ReleaseAsset {
  name: string;
  url: string;
  /** Bytes, as GitHub reports it. Absent when the listing leaves it out. */
  size?: number;
}

/** Name of the checksum list each release publishes: one `<sha256>  <file name>` line per installer. */
export const CHECKSUMS_ASSET = 'SHA256SUMS';
/** Largest installer the updater will download. */
export const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
/** Largest checksum list the updater will read. */
export const MAX_CHECKSUMS_BYTES = 64 * 1024;

const PLAIN_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

export interface ReleaseInfo {
  version: string;
  assets: ReleaseAsset[];
}

/** `v1.2.3` and `1.2.3` compare as numbers. A missing piece is zero. */
export function versionNewer(latest: string, current: string): boolean {
  const parse = (value: string) =>
    value
      .trim()
      .replace(/^v/i, '')
      .split('.')
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const a = parse(latest);
  const b = parse(current);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left !== right) return left > right;
  }
  return false;
}

export function parseRelease(body: unknown): ReleaseInfo | null {
  if (typeof body !== 'object' || body === null) return null;
  const record = body as { tag_name?: unknown; assets?: unknown };
  if (typeof record.tag_name !== 'string') return null;
  const assets: ReleaseAsset[] = [];
  if (Array.isArray(record.assets)) {
    for (const asset of record.assets) {
      if (typeof asset !== 'object' || asset === null) continue;
      const item = asset as { name?: unknown; browser_download_url?: unknown; size?: unknown };
      if (typeof item.name !== 'string' || typeof item.browser_download_url !== 'string') continue;
      const size = typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : undefined;
      assets.push({ name: item.name, url: item.browser_download_url, ...(size === undefined ? {} : { size }) });
    }
  }
  const version = record.tag_name.replace(/^v/i, '');
  // The version becomes part of a file name: only plain x.y.z is accepted.
  if (!PLAIN_VERSION.test(version)) return null;
  return { version, assets };
}

/** The installer file name electron-builder gives this platform and version. */
export function expectedAssetName(version: string, platform: string): string | null {
  if (!PLAIN_VERSION.test(version)) return null;
  if (platform === 'win32') return `Framewright-${version}-setup.exe`;
  if (platform === 'darwin') return `Framewright-${version}-universal.dmg`;
  return null;
}

/** The installer for this computer, by its exact expected name. Portable builds, block maps and look-alikes are left out. */
export function assetForPlatform(assets: readonly ReleaseAsset[], platform: string, version: string): ReleaseAsset | null {
  const name = expectedAssetName(version, platform);
  if (!name) return null;
  const matches = assets.filter((asset) => asset.name === name);
  return matches.length === 1 ? matches[0]! : null;
}

/** File name to lowercase hex SHA-256, from `sha256sum` output. Malformed lines are skipped; a name listed twice is dropped. */
export function parseChecksums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  const repeated = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *]([^\\/]+)$/.exec(line.trim());
    if (!match) continue;
    const name = match[2]!;
    if (sums.has(name)) repeated.add(name);
    sums.set(name, match[1]!.toLowerCase());
  }
  for (const name of repeated) sums.delete(name);
  return sums;
}
