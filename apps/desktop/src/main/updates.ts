import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, dialog, net, shell, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { assetForPlatform, CHECKSUMS_ASSET, MAX_CHECKSUMS_BYTES, MAX_INSTALLER_BYTES, parseChecksums, parseRelease, versionNewer, type ReleaseAsset } from '../shared/release';
import { downloadText, downloadVerified, UpdateDownloadError, type UpdateFetch, type VerifiedDownload } from './update-download';
import { latestReleaseUrl } from '../shared/network-policy';
import { setUpdatesEnabled } from './security';

interface UpdatePreference {
  enabled: boolean;
}

let enabled = false;

export function updatesEnabled(): boolean {
  return enabled;
}

export function loadUpdatePreference(): void {
  try {
    const parsed = JSON.parse(readFileSync(preferencePath(), 'utf8')) as UpdatePreference;
    enabled = parsed.enabled === true;
  } catch {
    enabled = false;
  }
  setUpdatesEnabled(enabled);
}

export async function setUpdateChecks(win: BrowserWindow | null, next: boolean): Promise<void> {
  enabled = next;
  setUpdatesEnabled(next);
  await writeFile(preferencePath(), JSON.stringify({ enabled: next } satisfies UpdatePreference), 'utf8');
  if (next) await checkForUpdates(win, { promptToEnable: false, quiet: false });
}

/** Looks at the newest GitHub release. Startup checks stay quiet when this copy is current or the network is down. */
export async function checkForUpdates(win: BrowserWindow | null, options: { promptToEnable: boolean; quiet: boolean }): Promise<void> {
  if (!enabled) {
    if (!options.promptToEnable) return;
    const choice = await ask(win, {
      type: 'question',
      buttons: ['Allow', 'Not Now'],
      defaultId: 1,
      cancelId: 1,
      message: 'Look for a newer Framewright on GitHub?',
      detail: 'This is the only internet connection the app makes. Plans stay on this computer. Turn it off later from Help.',
    });
    if (choice.response !== 0) return;
    enabled = true;
    setUpdatesEnabled(true);
    await writeFile(preferencePath(), JSON.stringify({ enabled: true } satisfies UpdatePreference), 'utf8');
  }

  let release;
  try {
    const response = await net.fetch(latestReleaseUrl(), {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `Framewright/${app.getVersion()}` },
    });
    if (response.status === 404) {
      if (!options.quiet) await info(win, 'No release has been published yet.', `This copy is ${app.getVersion()}.`);
      return;
    }
    if (!response.ok) throw new Error(`GitHub responded ${response.status}`);
    release = parseRelease(await response.json());
  } catch {
    if (!options.quiet) await info(win, 'Framewright could not reach GitHub.', 'The app keeps working offline.');
    return;
  }
  if (!release || !versionNewer(release.version, app.getVersion())) {
    if (!options.quiet) await info(win, `Framewright ${app.getVersion()} is the newest release.`, '');
    return;
  }
  const asset = assetForPlatform(release.assets, process.platform, release.version);
  if (!asset) {
    if (!options.quiet) await info(win, `Framewright ${release.version} is available.`, 'That release has no installer for this computer.');
    return;
  }
  const download = await ask(win, {
    type: 'info',
    buttons: ['Download', 'Later'],
    defaultId: 0,
    cancelId: 1,
    message: `Framewright ${release.version} is available.`,
    detail: `This copy is ${app.getVersion()}. The download comes from the GitHub release.`,
  });
  if (download.response !== 0) return;
  let staged: VerifiedDownload;
  try {
    staged = await downloadAsset(asset, release.assets);
  } catch (error) {
    console.error('Update download failed:', error);
    const detail = error instanceof UpdateDownloadError ? `${error.message} Nothing was installed.` : 'The app keeps working offline.';
    await info(win, 'The update could not be downloaded.', detail);
    return;
  }
  try {
    await installDownloaded(win, staged);
  } catch (error) {
    console.error('Update install failed:', error);
    await rm(staged.dir, { recursive: true, force: true }).catch(() => undefined);
    await info(win, 'The installer could not be opened.', `${error instanceof Error ? error.message : String(error)} Download it from the GitHub release instead.`);
  }
}

const fetchForUpdates: UpdateFetch = (url, init) => net.fetch(url, init);

/** Downloads the release's checksum list, then the installer, which must match its listed SHA-256. */
async function downloadAsset(asset: ReleaseAsset, assets: readonly ReleaseAsset[]): Promise<VerifiedDownload> {
  const userAgent = `Framewright/${app.getVersion()}`;
  const list = assets.filter((item) => item.name === CHECKSUMS_ASSET);
  if (list.length !== 1) throw new UpdateDownloadError('That release has no checksum list, so it cannot be verified.');
  const sums = parseChecksums(await downloadText(fetchForUpdates, list[0]!.url, userAgent, MAX_CHECKSUMS_BYTES));
  const sha256 = sums.get(asset.name);
  if (!sha256) throw new UpdateDownloadError('The checksum list does not cover this installer.');
  return downloadVerified(fetchForUpdates, {
    url: asset.url,
    name: asset.name,
    sha256,
    ...(asset.size === undefined ? {} : { size: asset.size }),
    maxBytes: MAX_INSTALLER_BYTES,
    userAgent,
  });
}

/** Starts the installer and resolves once it is running; rejects if it could not start. */
function launchInstaller(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function installDownloaded(win: BrowserWindow | null, staged: VerifiedDownload): Promise<void> {
  const file = staged.file;
  if (process.platform === 'win32') {
    const choice = await ask(win, {
      type: 'question',
      buttons: ['Quit and Install', 'Not Now'],
      defaultId: 0,
      cancelId: 1,
      message: 'The installer is ready.',
      detail: 'Framewright will quit and open it.',
    });
    if (choice.response !== 0) {
      await rm(staged.dir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    await launchInstaller(file);
    app.quit();
    return;
  }
  const failure = await shell.openPath(file);
  if (failure) throw new Error(failure);
  await info(win, 'The disk image is open.', 'Drag Framewright to Applications, then open the new copy.');
}

function preferencePath(): string {
  return join(app.getPath('userData'), 'updates.json');
}

function ask(win: BrowserWindow | null, options: MessageBoxOptions): ReturnType<typeof dialog.showMessageBox> {
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

async function info(win: BrowserWindow | null, message: string, detail: string): Promise<void> {
  await ask(win, { type: 'info', message, detail });
}
