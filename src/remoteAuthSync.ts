/** Remote SSH 远端官方登录态同步（~/.gemini/jetski-standalone-oauth-token） */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { IdeCredential } from './winCredential';
import { httpRequest } from './httpClient';
import { t } from './i18n';
import { logInfo, logWarn } from './logger';

export const STANDALONE_TOKEN_DIR = '.gemini', STANDALONE_TOKEN_FILE = 'jetski-standalone-oauth-token';
const SUPPORTED_REMOTE_NAMES = new Set(['ssh-remote']), SAFE_POSIX_USER_RE = /^[a-zA-Z0-9._-]+$/, HUB_DAEMON_FILE_RE = /^hub_\d+\.json$/;
const LOG_SLICE_BYTES = 16 * 1024, TOKEN_FRESH_MARGIN_MS = 60 * 1000, HUB_LOGOUT_TIMEOUT_MS = 2500;
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type RemoteTokenPreviousState = 'missing' | 'empty' | 'corrupt' | 'same-account' | 'mismatch';
export interface RemoteFsLike {
  readFile(uri: vscode.Uri): Thenable<Uint8Array>; writeFile(uri: vscode.Uri, content: Uint8Array): Thenable<void>;
  createDirectory(uri: vscode.Uri): Thenable<void>; stat(uri: vscode.Uri): Thenable<{ type: number }>;
  readDirectory?(uri: vscode.Uri): Thenable<[string, number][]>;
}
export interface RemoteHubDaemonInfo { httpPort: number; csrfToken: string; pid?: number; fileName: string; }
export type PostJsonFn = (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<number>;
type UriLike = { scheme?: string; authority?: string; path?: string };
export interface ResolveAuthorityInputs { workspaceFolders?: readonly { uri?: UriLike }[]; workspaceFile?: UriLike; activeEditorUri?: UriLike; tabGroupsAll?: readonly { tabs?: readonly { input?: unknown }[] }[]; logUriFsPath?: string; }
export interface RemoteHomeResult { ok: boolean; homeDir?: string; user?: string; source?: 'proc-environ' | 'etc-passwd' | 'posix-user-dir'; error?: string; }
export interface RemoteSyncResult { ok: boolean; wrote: boolean; skipped?: boolean; reason?: string; previousState?: RemoteTokenPreviousState; targetPath?: string; error?: string; }

export function isSupportedRemoteSession(remoteName?: string): boolean {
  const name = typeof remoteName === 'string' ? remoteName.trim() : (typeof vscode.env?.remoteName === 'string' ? vscode.env.remoteName.trim() : '');
  return SUPPORTED_REMOTE_NAMES.has(name);
}
export function isRemoteAuthSyncEnabled(): boolean {
  try { return vscode.workspace.getConfiguration('antigravityKite').get<boolean>('remote.syncAuth', true) !== false; }
  catch (e) { logWarn('remote.sync.readConfigFail', e); return true; }
}
const buildRemoteUri = (authority: string, posixPath: string) => vscode.Uri.from({ scheme: 'vscode-remote', authority, path: posixPath });

function posixJoin(base: string, ...parts: string[]): string {
  const norm = base === '/' ? '' : base.replace(/\/+$/, '');
  return `${norm}/${parts.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}` || '/';
}

export function parseSshAuthorityUser(authority: string): string | undefined {
  const plusIdx = authority.indexOf('+');
  const payload = plusIdx >= 0 ? authority.slice(plusIdx + 1).trim() : '';
  if (!payload) return undefined;
  if (/^[0-9a-fA-F]+$/.test(payload) && payload.length % 2 === 0) {
    try {
      const user = (JSON.parse(Buffer.from(payload, 'hex').toString('utf8')) as { user?: unknown })?.user;
      if (typeof user === 'string' && SAFE_POSIX_USER_RE.test(user.trim())) return user.trim();
    } catch {}
  }
  const atIdx = payload.indexOf('@');
  if (atIdx > 0) {
    const candidate = payload.slice(0, atIdx).trim();
    if (SAFE_POSIX_USER_RE.test(candidate)) return candidate;
  }
  return undefined;
}

function readLogHeadAndTail(filePath: string): string {
  const st = fs.statSync(filePath);
  if (st.size <= LOG_SLICE_BYTES * 2) return fs.readFileSync(filePath, 'utf8');
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(LOG_SLICE_BYTES), tail = Buffer.alloc(LOG_SLICE_BYTES);
    const hLen = fs.readSync(fd, head, 0, LOG_SLICE_BYTES, 0);
    const tLen = fs.readSync(fd, tail, 0, LOG_SLICE_BYTES, Math.max(0, st.size - LOG_SLICE_BYTES));
    return head.subarray(0, hLen).toString('utf8') + '\n' + tail.subarray(0, tLen).toString('utf8');
  } finally { fs.closeSync(fd); }
}

function extractFromRemoteLogs(logUriFsPath?: string): { authority?: string; user?: string } {
  if (!logUriFsPath) return {};
  const exthostDir = path.dirname(logUriFsPath);
  if (!fs.existsSync(exthostDir)) return {};
  const logs: { file: string; mtimeMs: number; priority: number }[] = [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(exthostDir, { withFileTypes: true }); }
  catch (e) { logWarn('remote.sync.readLogDirFail', { exthostDir, error: e instanceof Error ? e.message : String(e) }); return {}; }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const isSshDir = ent.name.includes('remote-openssh') || ent.name.includes('remote');
    const isOutputDir = ent.name.startsWith('output_logging_');
    if (!isSshDir && !isOutputDir) continue;
    const subDir = path.join(exthostDir, ent.name);
    let files: string[];
    try { files = fs.readdirSync(subDir); }
    catch (e) { logWarn('remote.sync.readSubLogDirFail', { subDir, error: e instanceof Error ? e.message : String(e) }); continue; }
    for (const f of files) {
      if (!f.endsWith('.log') || (isOutputDir && !/remote/i.test(f))) continue;
      const fp = path.join(subDir, f);
      try { const st = fs.statSync(fp); if (st.size > 0) logs.push({ file: fp, mtimeMs: st.mtimeMs, priority: isSshDir ? 0 : 1 }); }
      catch (e) { logWarn('remote.sync.statLogFail', { fp, error: e instanceof Error ? e.message : String(e) }); }
    }
  }
  logs.sort((a, b) => (a.priority - b.priority) || (b.mtimeMs - a.mtimeMs));

  let authority: string | undefined, user: string | undefined;
  for (const { file } of logs) {
    try {
      const content = readLogHeadAndTail(file);
      if (!authority) authority = [...content.matchAll(/Resolving\s+(?:ssh\s+)?remote\s+authority\s+'([^']+)'/gi)].at(-1)?.[1]?.trim() || undefined;
      if (!user) {
        const lastUser = [...content.matchAll(/Connecting to\s+([a-zA-Z0-9._-]+)@/g)].at(-1)?.[1]?.trim();
        if (lastUser && SAFE_POSIX_USER_RE.test(lastUser)) user = lastUser;
      }
      if (authority && user) break;
    } catch {}
  }
  return { authority, user };
}

export async function resolveRemoteAuthority(inputs?: ResolveAuthorityInputs): Promise<string | undefined> {
  const uris: Array<{ scheme?: string; authority?: string } | undefined> = [
    ...(inputs?.workspaceFolders ?? vscode.workspace.workspaceFolders ?? []).map((f) => f?.uri),
    inputs?.workspaceFile ?? vscode.workspace.workspaceFile,
    inputs?.activeEditorUri ?? vscode.window.activeTextEditor?.document?.uri,
  ];
  for (const group of inputs?.tabGroupsAll ?? vscode.window.tabGroups?.all ?? []) {
    for (const tab of group?.tabs || []) {
      const inp = tab?.input as { uri?: { scheme?: string; authority?: string }; modified?: { scheme?: string; authority?: string }; original?: { scheme?: string; authority?: string } } | undefined;
      if (inp?.uri) uris.push(inp.uri);
      if (inp?.modified) uris.push(inp.modified);
      if (inp?.original) uris.push(inp.original);
    }
  }
  for (const u of uris) {
    if (u?.scheme === 'vscode-remote' && typeof u.authority === 'string' && u.authority.trim()) return u.authority.trim();
  }
  return extractFromRemoteLogs(inputs?.logUriFsPath).authority;
}

function isFileNotFoundErr(e: unknown): boolean {
  const err = e as { code?: string; name?: string; message?: string } | undefined;
  return ['FileNotFound', 'ENOENT'].includes(String(err?.code || err?.name || '')) || /\b(?:FileNotFound|ENOENT)\b/i.test(String(err?.message || ''));
}

async function isRemoteDir(fsApi: Pick<RemoteFsLike, 'stat'>, authority: string, posixPath: string): Promise<boolean> {
  if (!posixPath.startsWith('/')) return false;
  try { return ((await fsApi.stat(buildRemoteUri(authority, posixPath))).type & vscode.FileType.Directory) !== 0; }
  catch (e) { if (!isFileNotFoundErr(e)) logWarn('remote.sync.statDirFail', { posixPath, error: errMsg(e) }); return false; }
}

export async function resolveRemoteHomeDir(authority: string, fsApi: Pick<RemoteFsLike, 'readFile' | 'stat'> = vscode.workspace.fs, opts?: { logUriFsPath?: string }): Promise<RemoteHomeResult> {
  let envUser: string | undefined;
  try {
    const envMap: Record<string, string> = {};
    for (const entry of Buffer.from(await fsApi.readFile(buildRemoteUri(authority, '/proc/self/environ'))).toString('utf8').split('\0')) {
      const eq = entry.indexOf('=');
      if (eq > 0) envMap[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    const u = (envMap.USER || envMap.LOGNAME || '').trim();
    if (u && SAFE_POSIX_USER_RE.test(u)) envUser = u;
    const home = envMap.HOME?.trim();
    if (home?.startsWith('/') && await isRemoteDir(fsApi, authority, home)) {
      return { ok: true, homeDir: home, user: envUser, source: 'proc-environ' };
    }
  } catch {}

  const user = envUser || parseSshAuthorityUser(authority) || extractFromRemoteLogs(opts?.logUriFsPath).user;
  if (user && SAFE_POSIX_USER_RE.test(user)) {
    try {
      for (const line of Buffer.from(await fsApi.readFile(buildRemoteUri(authority, '/etc/passwd'))).toString('utf8').split(/\r?\n/)) {
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(':');
        const home = parts[0] === user && parts.length >= 6 ? parts[5].trim() : '';
        if (home.startsWith('/') && await isRemoteDir(fsApi, authority, home)) {
          return { ok: true, homeDir: home, user, source: 'etc-passwd' };
        }
      }
    } catch {}
    for (const home of user === 'root' ? ['/root', '/var/root', '/Users/root'] : [`/Users/${user}`, `/home/${user}`]) {
      if (await isRemoteDir(fsApi, authority, home)) return { ok: true, homeDir: home, user, source: 'posix-user-dir' };
    }
  }
  return { ok: false, error: t('remoteHomeNotFound') };
}

const defaultPostJson: PostJsonFn = async (url, headers, body, timeoutMs) =>
  (await httpRequest(url, { method: 'POST', headers, body, timeoutMs, maxRedirects: 0, allowHttpRedirect: false })).status;

function formatMappedBaseUrl(extUri: unknown, fallback: string): string {
  const u = extUri as { scheme?: string; authority?: string; path?: string; toString?: () => string } | undefined;
  if (!u) return fallback;
  if (typeof u.toString === 'function' && u.toString !== Object.prototype.toString) {
    const str = String(u.toString()).trim();
    if (/^https?:\/\//i.test(str)) return str.replace(/\/+$/, '');
  }
  if (typeof u.scheme === 'string' && typeof u.authority === 'string' && u.authority.trim() && /^https?$/i.test(u.scheme.trim())) {
    const p = typeof u.path === 'string' && u.path !== '/' ? u.path : '';
    return `${u.scheme.trim()}://${u.authority.trim()}${p}`.replace(/\/+$/, '');
  }
  return fallback;
}

export async function discoverRemoteHubDaemons(
  remoteHome: string, authority: string, fsApi: RemoteFsLike = vscode.workspace.fs,
): Promise<RemoteHubDaemonInfo[]> {
  if (typeof fsApi.readDirectory !== 'function') return [];
  const daemonDirPath = posixJoin(remoteHome, STANDALONE_TOKEN_DIR, 'antigravity', 'daemon');
  let entries: [string, number][];
  try { entries = await fsApi.readDirectory(buildRemoteUri(authority, daemonDirPath)); }
  catch (e) {
    if (!isFileNotFoundErr(e)) logWarn('remote.sync.readDaemonDirFail', { daemonDirPath, error: e instanceof Error ? e.message : String(e) });
    return [];
  }
  const out: RemoteHubDaemonInfo[] = [];
  for (const [fileName] of entries) {
    if (!HUB_DAEMON_FILE_RE.test(fileName)) continue;
    const filePath = posixJoin(daemonDirPath, fileName);
    try {
      const parsed = JSON.parse(Buffer.from(await fsApi.readFile(buildRemoteUri(authority, filePath))).toString('utf8')) as Record<string, unknown>;
      const httpPort = Number(parsed?.httpPort);
      const csrfToken = typeof parsed?.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
      if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535 || !csrfToken) continue;
      const pidNum = Number(parsed?.pid);
      const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : undefined;
      if (pid !== undefined) {
        try {
          const cmdline = Buffer.from(await fsApi.readFile(buildRemoteUri(authority, `/proc/${pid}/cmdline`))).toString('utf8').replace(/\0/g, ' ').trim();
          if (cmdline && !cmdline.toLowerCase().includes('agy')) continue;
        } catch (err) {
          if (isFileNotFoundErr(err) && await isRemoteDir(fsApi, authority, '/proc')) continue;
        }
      }
      out.push({ httpPort, csrfToken, pid, fileName });
    } catch (e) { logWarn('remote.sync.daemonParseFail', { filePath, error: e instanceof Error ? e.message : String(e) }); }
  }
  return out;
}

export async function logoutRemoteHubSessions(
  remoteHome: string, authority: string, opts?: { fsApi?: RemoteFsLike; postJson?: PostJsonFn },
): Promise<{ attempted: number; succeeded: number }> {
  const fsApi = opts?.fsApi ?? vscode.workspace.fs;
  const postJson = opts?.postJson ?? defaultPostJson;
  const daemons = await discoverRemoteHubDaemons(remoteHome, authority, fsApi);
  let attempted = 0, succeeded = 0;

  for (const d of daemons) {
    attempted++;
    const rawBase = `http://127.0.0.1:${d.httpPort}`;
    let mappedBase = rawBase;
    try {
      if (typeof vscode.env?.asExternalUri === 'function') {
        mappedBase = formatMappedBaseUrl(await vscode.env.asExternalUri(vscode.Uri.parse(rawBase)), rawBase);
      }
    } catch (e) { logWarn('remote.sync.mapUriFail', { rawBase, error: e instanceof Error ? e.message : String(e) }); }

    const rpcPath = '/exa.language_server_pb.LanguageServerService/AuthLogout';
    const headers = { 'Content-Type': 'application/json', 'x-codeium-csrf-token': d.csrfToken };
    try {
      const status = await postJson(`${mappedBase}${rpcPath}`, headers, '{}', HUB_LOGOUT_TIMEOUT_MS);
      logInfo('remote.sync.hub-logout', { httpPort: d.httpPort, status });
      if (status >= 200 && status < 300) succeeded++;
    } catch (err) {
      logWarn('remote.sync.hub-logout-fail', { httpPort: d.httpPort, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { attempted, succeeded };
}

export async function syncCredentialToRemote(remoteHome: string, authority: string, credential: IdeCredential, opts?: { fsApi?: RemoteFsLike; forceOverwrite?: boolean; postJson?: PostJsonFn }): Promise<RemoteSyncResult> {
  const fsApi = opts?.fsApi ?? vscode.workspace.fs, forceOverwrite = opts?.forceOverwrite === true;
  const dirPath = posixJoin(remoteHome, STANDALONE_TOKEN_DIR), filePath = posixJoin(dirPath, STANDALONE_TOKEN_FILE);
  const dirUri = buildRemoteUri(authority, dirPath), fileUri = buildRemoteUri(authority, filePath);

  let previousState: RemoteTokenPreviousState = 'missing';
  let existingParsed: Partial<IdeCredential> | undefined;
  try {
    const text = Buffer.from(await fsApi.readFile(fileUri)).toString('utf8').trim();
    if (!text) {
      previousState = 'empty';
    } else {
      try {
        existingParsed = JSON.parse(text) as Partial<IdeCredential>;
        const existingEmail = typeof existingParsed?.id_token_email === 'string' ? existingParsed.id_token_email.trim() : '';
        previousState = !existingEmail ? 'empty'
          : existingEmail.toLowerCase() === credential.id_token_email.trim().toLowerCase() ? 'same-account' : 'mismatch';
      } catch { previousState = 'corrupt'; }
    }
  } catch (e) {
    if (!isFileNotFoundErr(e)) logWarn('remote.sync.read-existing-warn', { targetPath: filePath, error: e instanceof Error ? e.message : String(e) });
  }

  if (!forceOverwrite && previousState === 'same-account' && existingParsed?.token) {
    const existingRt = existingParsed.token.refresh_token || '';
    const existingAt = existingParsed.token.access_token || '';
    const existingExpMs = Date.parse(existingParsed.token.expiry || '');
    const sameRt = !credential.token.refresh_token || existingRt === credential.token.refresh_token;
    const tokenAlive = Boolean(existingAt) && (existingAt === credential.token.access_token || (Number.isFinite(existingExpMs) && existingExpMs > Date.now() + TOKEN_FRESH_MARGIN_MS));
    if (sameRt && tokenAlive) return { ok: true, wrote: false, skipped: true, reason: 'already-synced', previousState, targetPath: filePath };
  }

  const payload: IdeCredential = {
    token: { ...credential.token },
    auth_method: credential.auth_method || existingParsed?.auth_method || 'consumer',
    id_token_email: credential.id_token_email,
    writer_id: credential.writer_id || existingParsed?.writer_id || '',
  };

  if (forceOverwrite || previousState !== 'missing') {
    try { await logoutRemoteHubSessions(remoteHome, authority, { fsApi, postJson: opts?.postJson }); }
    catch (e) { logWarn('remote.sync.hub-logout-unexpected', e instanceof Error ? e.message : String(e)); }
  }

  try {
    try { await fsApi.createDirectory(dirUri); }
    catch (dirErr) { if (!(await isRemoteDir(fsApi, authority, dirPath))) throw dirErr; }
    await fsApi.writeFile(fileUri, Buffer.from(JSON.stringify(payload), 'utf8'));
    logInfo('remote.sync.write', { email: credential.id_token_email, previousState, targetPath: filePath, forceOverwrite });
    return { ok: true, wrote: true, skipped: false, previousState, targetPath: filePath };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logWarn('remote.sync.write-fail', { targetPath: filePath, error });
    return { ok: false, wrote: false, previousState, targetPath: filePath, error };
  }
}

export async function applyRemoteAuthRefresh(_context: vscode.ExtensionContext, opts: { previousState?: RemoteTokenPreviousState; email: string; authority: string; isExplicitSwitch: boolean }): Promise<{ refreshed: boolean; mode: 'reconnect'; error?: string }> {
  try {
    await vscode.commands.executeCommand('antigravity.reconnect');
    logInfo('remote.sync.refresh', { mode: 'reconnect', email: opts.email, isExplicitSwitch: opts.isExplicitSwitch, previousState: opts.previousState });
    return { refreshed: true, mode: 'reconnect' };
  } catch (e) { const error = errMsg(e); logWarn('remote.sync.reconnect-fail', { error }); return { refreshed: false, mode: 'reconnect', error }; }
}
