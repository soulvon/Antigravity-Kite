/** 扩展自动更新检查与新版发布说明展示 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { t } from './i18n';
import { logInfo, logWarn } from './logger';
import { notifyUi, askUi } from './uiChannel';
import { downloadToFile, httpRequest } from './httpClient';

interface GitHubReleaseAsset { name: string; browser_download_url: string; size: number; }
interface GitHubRelease { tag_name: string; name: string; body: string; html_url: string; assets: GitHubReleaseAsset[]; }
type LatestUpdateCheck =
  | { status: 'upToDate'; currentVersion: string }
  | { status: 'noVsix'; currentVersion: string; latestVersion: string }
  | { status: 'available'; currentVersion: string; latestVersion: string; release: GitHubRelease; vsixAsset: GitHubReleaseAsset };

const REPO_OWNER = 'soulvon';
const REPO_NAME = 'antigravity-kite';
let installInFlight = false;

const getUpdateConfig = () => {
  const c = vscode.workspace.getConfiguration('antigravityKite.update');
  return { autoCheck: c.get('autoCheck', true), autoInstall: c.get('autoInstall', true) };
};
const getCurrentVersion = (): string =>
  (JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')) as { version?: string }).version || '0.0.0';

const buildApiHeaders = (token: string): Record<string, string> =>
  ({ 'User-Agent': 'antigravity-kite-updater', ...(token ? { Authorization: `token ${token}` } : {}) });

async function fetchGitHubApi<T>(url: string, token: string): Promise<T> {
  const res = await httpRequest(url, { method: 'GET', headers: buildApiHeaders(token), timeoutMs: 10_000 });
  if (res.status === 200) {
    try { return JSON.parse(res.body) as T; } catch { throw new Error('JSON parse failed'); }
  }
  if (res.status === 404) throw new Error('Repository or release not found');
  if (res.status === 401) throw new Error('Invalid GitHub token or insufficient permissions');
  throw new Error(`GitHub API error: ${res.status}`);
}

export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const clean = v.trim().replace(/^v/i, '');
    const i = clean.indexOf('-');
    return { core: (i >= 0 ? clean.slice(0, i) : clean).split('.').map((s) => parseInt(s, 10) || 0), pre: i >= 0 ? clean.slice(i + 1) : '' };
  };
  const va = split(a), vb = split(b);
  for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) {
    const d = (va.core[i] || 0) - (vb.core[i] || 0);
    if (d !== 0) return d;
  }
  if (va.pre === vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  const pa = va.pre.split('.'), pb = vb.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]) ? Number(pa[i]) : NaN;
    const nb = /^\d+$/.test(pb[i]) ? Number(pb[i]) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    if (Number.isFinite(na)) return -1;
    if (Number.isFinite(nb)) return 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

async function queryLatestUpdate(): Promise<LatestUpdateCheck> {
  const currentVersion = getCurrentVersion();
  const release = await fetchGitHubApi<GitHubRelease>(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`, '');
  const latestVersion = release.tag_name.startsWith('v') ? release.tag_name.slice(1) : release.tag_name;
  if (compareVersions(latestVersion, currentVersion) <= 0) return { status: 'upToDate', currentVersion };
  const vsixAsset = Array.isArray(release.assets) ? release.assets.find((a) => a.name.endsWith('.vsix')) : undefined;
  return vsixAsset ? { status: 'available', currentVersion, latestVersion, release, vsixAsset } : { status: 'noVsix', currentVersion, latestVersion };
}

async function downloadVsixWithProgress(downloadUrl: string, token: string, version: string, expectedSize: number | undefined, title: string): Promise<string> {
  const safeVer = version.replace(/[^a-zA-Z0-9._-]/g, '_') || 'latest';
  const vsixPath = path.join(os.tmpdir(), `antigravity-kite-${safeVer}.vsix`);
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, () =>
    downloadToFile(downloadUrl, vsixPath, {
      headers: buildApiHeaders(token), timeoutMs: 60_000,
      expectedSize: typeof expectedSize === 'number' && expectedSize > 0 ? expectedSize : undefined,
    }));
  return vsixPath;
}

async function installOrDownload(downloadUrl: string, version: string, size: number | undefined, autoInstall: boolean): Promise<void> {
  if (installInFlight) return;
  installInFlight = true;
  try {
    if (!autoInstall) {
      const vsixPath = await downloadVsixWithProgress(downloadUrl, '', version, size, t('updDownloadingPlain'));
      if (await askUi({ title: t('updDownloadedTitle'), message: t('updDownloadDone', vsixPath), okText: t('updOpenFolder'), cancelText: t('updLater') })) {
        void vscode.env.openExternal(vscode.Uri.file(path.dirname(vsixPath)));
      }
      return;
    }
    const vsixPath = await downloadVsixWithProgress(downloadUrl, '', version, size, t('updDownloading'));
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('updInstalling'), cancellable: false }, async () => {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsixPath));
      });
      if (await askUi({ title: t('updInstalling'), message: t('updReloadPrompt'), okText: t('updReloadNow'), cancelText: t('updLater') })) {
        void vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    } finally {
      fs.unlink(vsixPath, (err) => { if (err && err.code !== 'ENOENT') logWarn('updater.cleanup', { path: vsixPath, error: err.message }); });
    }
  } finally {
    installInFlight = false;
  }
}

export async function checkForUpdates(silent = false): Promise<boolean> {
  const config = getUpdateConfig();
  try {
    const check = await queryLatestUpdate();
    if (check.status === 'upToDate') { if (!silent) notifyUi('info', t('updUpToDate', check.currentVersion)); return false; }
    if (check.status === 'noVsix') { if (!silent) notifyUi('warning', t('updNoVsix')); return false; }
    const { currentVersion, latestVersion, release, vsixAsset } = check;
    const accepted = await askUi({
      title: t('updFoundTitle', latestVersion), meta: `v${currentVersion} → v${latestVersion}`,
      message: t('updFound', latestVersion, currentVersion, release.body || ''),
      okText: config.autoInstall ? t('updInstallNow') : t('updDownload'), cancelText: t('updLater'),
    });
    if (accepted) await installOrDownload(vsixAsset.browser_download_url, latestVersion, vsixAsset.size, config.autoInstall);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('not found')) { logInfo('updater.noRelease', { reason: msg }); return false; }
    if (!silent) notifyUi('error', t('checkUpdateFailed', msg));
    return false;
  }
}

export function autoCheckOnStartup(): vscode.Disposable {
  if (!getUpdateConfig().autoCheck) return new vscode.Disposable(() => {});
  let disposed = false;
  const timer = setTimeout(async () => {
    if (disposed) return;
    const cfg = getUpdateConfig();
    if (!cfg.autoCheck) return;
    try {
      const check = await queryLatestUpdate();
      if (disposed || check.status !== 'available') return;
      const { currentVersion, latestVersion, vsixAsset } = check;
      if (cfg.autoInstall) {
        if (await askUi({ title: t('updFoundTitle', latestVersion), meta: `v${currentVersion} → v${latestVersion}`, message: t('updFoundAsk', latestVersion), okText: t('updInstallNow'), cancelText: t('updLater') })) {
          if (disposed) return;
          try { await installOrDownload(vsixAsset.browser_download_url, latestVersion, vsixAsset.size, true); }
          catch (err) { notifyUi('error', t('checkUpdateFailed', err instanceof Error ? err.message : String(err))); }
        }
      } else {
        void askUi({ title: t('updFoundTitle', latestVersion), meta: `v${currentVersion} → v${latestVersion}`, message: t('updUseCommand', latestVersion), okText: t('updOpenPalette'), cancelText: t('updLater') })
          .then((open) => { if (!disposed && open) void vscode.commands.executeCommand('workbench.action.showCommands', 'antigravityKite.checkForUpdates'); });
      }
    } catch (err) { logWarn('updater.autoCheck.fail', err instanceof Error ? err.message : String(err)); }
  }, 30_000);
  return new vscode.Disposable(() => { disposed = true; clearTimeout(timer); });
}

const releaseBodyToPlainText = (md: string): string => md
  .replace(/<!--[\s\S]*?-->/g, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/^#{1,6}\s*/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
  .replace(/^\s*[-*+]\s+/gm, '· ').replace(/^\s*>\s?/gm, '').replace(/\n{3,}/g, '\n\n').trim();

export function showUpdateNotesOnStartup(context: vscode.ExtensionContext): vscode.Disposable {
  const currentVersion = getCurrentVersion();
  const lastVersion = context.globalState.get<string>('lastInstalledVersion');
  if (!lastVersion || compareVersions(currentVersion, lastVersion) <= 0) {
    if (lastVersion !== currentVersion) void context.globalState.update('lastInstalledVersion', currentVersion);
    return new vscode.Disposable(() => {});
  }
  void context.globalState.update('lastInstalledVersion', currentVersion);

  let disposed = false;
  const timer = setTimeout(async () => {
    if (disposed) return;
    let releaseBody = '', gitHubUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;
    try {
      const release = await fetchGitHubApi<GitHubRelease>(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/tags/v${currentVersion}`, '');
      releaseBody = release.body ? releaseBodyToPlainText(release.body) : '';
      gitHubUrl = release.html_url || gitHubUrl;
    } catch (e) {
      logInfo('updateNotes.skip', { version: currentVersion, reason: 'release-unavailable: ' + (e instanceof Error ? e.message : String(e)) });
      return;
    }
    if (disposed) return;
    if (releaseBody.length < 10) { logInfo('updateNotes.skip', { version: currentVersion, reason: 'empty-body' }); return; }
    void askUi({
      title: t('updUpdatedTitle', currentVersion), meta: `v${lastVersion} → v${currentVersion}`,
      message: t('updNotesBody', releaseBody), okText: t('updViewRelease'), cancelText: t('updKnown'),
      linkUrl: gitHubUrl, silent: true,
    });
  }, 2000);
  return new vscode.Disposable(() => { disposed = true; clearTimeout(timer); });
}
