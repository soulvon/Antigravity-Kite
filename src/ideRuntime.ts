/** IDE 运行时探测：主程序路径、当前窗口进程快照、agy 引擎热重载 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as cp from 'child_process';
import { getAppDataDir } from './platformPaths';
import { ensureWinNativeHelper, reloadWinAgyNative } from './winNativeHelper';
import { logInfo, logWarn } from './logger';
import { t } from './i18n';

const isWindows = process.platform === 'win32', isMac = process.platform === 'darwin';
const NON_IDE_MAIN_EXECUTABLES = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'fish', 'ksh', 'csh', 'cmd', 'cmd.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'node', 'node.exe', 'env', 'sudo', 'su', 'ssh', 'ssh.exe']);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

let _effectiveUserDataDirOverride: string | null = null;
let _exePathCache: { path: string | null; ts: number } | null = null;
let _processCache: { entries: Array<[number, string | null]>; ts: number } | null = null;

export function getDefaultUserDataDir(): string {
  const base = getAppDataDir(), c1 = path.join(base, 'Antigravity IDE'), c2 = path.join(base, 'Antigravity IDE - Next');
  return fs.existsSync(c1) ? c1 : fs.existsSync(c2) ? c2 : c1;
}
export const normalizePath = (p: string): string => {
  const s = p.trim();
  return isWindows ? s.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '') : s.replace(/\\+/g, '/').replace(/\/+$/, '');
};
export const setEffectiveCurrentUserDataDir = (dir: string): void => { _effectiveUserDataDirOverride = dir && dir.trim() ? dir.trim() : null; };
export const getEffectiveCurrentUserDataDir = (): string => _effectiveUserDataDirOverride || getCurrentUserDataDir();
export const invalidateProcessCache = (): void => { _processCache = null; };
export const prepareAgyReload = async (): Promise<void> => { if (isWindows) await ensureWinNativeHelper(); };

export function getCurrentUserDataDir(): string {
  const args = process.argv;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--user-data-dir' && args[i + 1]) return args[i + 1];
    const m = args[i].match(/^--user-data-dir=(.+)$/);
    if (m) return m[1];
  }
  return getDefaultUserDataDir();
}

export async function detectExePath(): Promise<string | null> {
  if (_exePathCache && Date.now() - _exePathCache.ts < 10000 && (!_exePathCache.path || fs.existsSync(_exePathCache.path))) {
    return _exePathCache.path;
  }
  const found = isWindows ? await detectExeWindows() : await detectExeUnix();
  _exePathCache = { path: found, ts: Date.now() };
  return found;
}

async function detectExeWindows(): Promise<string | null> {
  const appRoot = vscode.env.appRoot;
  const exeNames = ['Antigravity IDE.exe', 'Antigravity.exe'];
  for (const name of exeNames) {
    const p = path.resolve(appRoot, '..', '..', name);
    if (fs.existsSync(p)) return p;
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates: string[] = [];
  for (const name of exeNames) {
    const dir = name.slice(0, -4);
    candidates.push(path.join(localAppData, 'Programs', dir, name), path.join(programFiles, dir, name));
    for (const drive of ['C', 'D', 'E', 'F']) {
      for (const root of ['Program Files', 'Program']) {
        const rootPath = path.join(`${drive}:\\`, root);
        if (!fs.existsSync(rootPath)) continue;
        try {
          for (const sub of fs.readdirSync(rootPath)) {
            if (sub.toLowerCase().startsWith('antigravity')) candidates.push(path.join(rootPath, sub, name));
          }
        } catch (e) {
          logWarn('ideRuntime.scanDir.fail', { rootPath, error: e instanceof Error ? e.message : String(e) });
        }
      }
    }
  }
  for (const c of candidates) if (c && fs.existsSync(c)) return c;

  for (const [pid] of await getRunningEntries()) {
    const psOut = await runPowerShellAsync(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`, 3000);
    const psPath = psOut?.replace(/^\uFEFF/, '').trim();
    if (psPath && fs.existsSync(psPath)) return psPath;
    const wmicOut = await runShellAsync(`wmic process where "ProcessId=${pid}" get ExecutablePath /FORMAT:LIST`, 3000);
    const exePath = wmicOut?.match(/ExecutablePath=(.+)/)?.[1]?.trim();
    if (exePath && fs.existsSync(exePath)) return exePath;
  }
  for (const name of exeNames) {
    try {
      const first = cp.execSync(`where "${name}"`, { encoding: 'utf8', timeout: 3000, windowsHide: true })
        .split('\n').map((l) => l.trim()).find((l) => l && fs.existsSync(l));
      if (first) return first;
    } catch { /* not on PATH */ }
  }
  return null;
}

function isRegularFile(p: string): boolean {
  try { return fs.existsSync(p) && !fs.statSync(p).isDirectory(); }
  catch (e) { logWarn('ideRuntime.isRegularFile.fail', { path: p, error: errMsg(e) }); return false; }
}

async function detectExeUnix(): Promise<string | null> {
  const appRoot = vscode.env.appRoot || '';
  if (appRoot) {
    if (isMac) {
      for (const name of ['Electron', 'Antigravity IDE', 'Antigravity']) { const p = path.resolve(appRoot, '..', '..', 'MacOS', name); if (isRegularFile(p)) return p; }
    } else {
      for (const name of ['antigravity-ide', 'antigravity', 'Antigravity IDE', 'Antigravity']) { const p = path.resolve(appRoot, '..', '..', name); if (isRegularFile(p)) return p; }
    }
  }
  const home = os.homedir();
  const candidates = isMac
    ? ['/Applications/Antigravity IDE.app/Contents/MacOS/Electron', '/Applications/Antigravity.app/Contents/MacOS/Electron',
      path.join(home, 'Applications', 'Antigravity IDE.app', 'Contents', 'MacOS', 'Electron'), path.join(home, 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Electron')]
    : ['/usr/bin/antigravity-ide', '/usr/local/bin/antigravity-ide', '/opt/Antigravity IDE/antigravity-ide', '/usr/share/antigravity-ide/antigravity-ide',
      '/usr/bin/antigravity', '/usr/local/bin/antigravity', '/opt/Antigravity/antigravity', '/usr/share/antigravity/antigravity',
      path.join(home, '.local', 'bin', 'antigravity-ide'), path.join(home, '.local', 'bin', 'antigravity')];
  for (const c of candidates) if (isRegularFile(c)) return c;
  for (const binName of ['antigravity-ide', 'antigravity']) {
    try {
      const found = cp.execSync(`which ${binName}`, { encoding: 'utf8', timeout: 3000 }).trim().split(/\r?\n/)[0]?.trim();
      if (found && isRegularFile(found)) return found;
    } catch { /* not on PATH */ }
  }
  return null;
}

export async function getRunningEntries(forceFresh = false): Promise<Array<[number, string | null]>> {
  if (!forceFresh && _processCache && Date.now() - _processCache.ts < 3000) return _processCache.entries;
  const entries = (await listIdeProcesses()).map((p): [number, string | null] => [p.pid, parseUserDataDir(p.cmd)]);
  _processCache = { entries, ts: Date.now() };
  return entries;
}

export function parseUserDataDir(cmd: string): string {
  const m = cmd.match(/--user-data-dir[= ]+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  return (m ? (m[1] || m[2] || m[3] || '').trim() : '') || getDefaultUserDataDir();
}

export function tokenizeCommandLine(cmd: string): string[] {
  const out: string[] = [];
  let cur = '', quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { if (c === quote) quote = null; else cur += c; }
    else if (c === '"' || c === "'") quote = c;
    else if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } }
    else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function quoteCmdValue(val: string): string {
  if (!/[\s"']/.test(val)) return val;
  if (!val.includes('"')) return `"${val}"`;
  if (!val.includes("'")) return `'${val}'`;
  return val.split('"').map((seg) => (seg ? `"${seg}"` : '')).join('\'"\'');
}

export function formatUnixProcCmdline(raw: Buffer | string): string {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  if (!text.includes('\0')) return text.trim();
  return text.split('\0').filter(Boolean).map((tok) => {
    const eq = tok.match(/^(--?[A-Za-z0-9_-]+=)(.*)$/s);
    return eq ? eq[1] + quoteCmdValue(eq[2]) : quoteCmdValue(tok);
  }).join(' ').trim();
}

function readUnixProcCmdline(pid: number, fallback: string): string {
  try { return formatUnixProcCmdline(fs.readFileSync(`/proc/${pid}/cmdline`)); }
  catch { return formatUnixProcCmdline(fallback); }
}

export function isIdeMainProcessCmd(cmd: string): boolean {
  const trimmed = (cmd || '').trim();
  if (
    !trimmed || /--type=/i.test(trimmed) || /[\\/]resources[\\/]app[\\/]extensions[\\/]/i.test(trimmed) ||
    /--ms-enable-electron-run-as-node\b|--node-ipc\b|--clientprocessid=|--(?:start-server|enable-remote-auto-shutdown)\b/i.test(trimmed) ||
    /[\\/](?:crashpad|\.(?:antigravity(?:-ide)?|vscode|cursor)-server|out[\\/]server-main\.js\b)/i.test(trimmed)
  ) return false;
  const tokens = tokenizeCommandLine(trimmed);
  const exeBase = ((tokens[0] || '').replace(/\\/g, '/').split('/').pop() || '').toLowerCase();
  if (!exeBase || NON_IDE_MAIN_EXECUTABLES.has(exeBase) || /-reh$|^antigravity(?:-ide)?-server$/i.test(exeBase)) return false;
  return !/[\\/](?:resources[\\/]app|out|node_modules)[\\/].*\.js$/i.test(tokens[1] || '');
}

export interface LaunchInfo { pid: number | null; exePath: string | null; args: string[]; }
interface IdeProcessInfo { pid: number; cmd: string; }

function parsePsJsonArray(stdout: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(stdout.trim().replace(/^\uFEFF/, ''));
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
}

async function listIdeProcesses(): Promise<IdeProcessInfo[]> {
  const out: IdeProcessInfo[] = [];
  if (!isWindows) {
    try {
      const stdout = await runShellAsync('ps aux', 8000);
      if (!stdout) return out;
      for (const line of stdout.split('\n')) {
        if (!/antigravity/i.test(line) || /grep/i.test(line)) continue;
        const parts = line.trim().split(/\s+/);
        const pid = parseInt(parts[1], 10);
        if (!pid) continue;
        const cmd = readUnixProcCmdline(pid, parts.slice(10).join(' '));
        if (isIdeMainProcessCmd(cmd)) out.push({ pid, cmd });
      }
    } catch (e) { logWarn('ideRuntime.enumUnix', e); }
    return out;
  }
  try {
    const stdout = await runShellAsync(
      'wmic process where "name=\'Antigravity IDE.exe\' or name=\'Antigravity.exe\'" get ProcessId,CommandLine /FORMAT:LIST',
      10000,
    );
    if (stdout && stdout.trim()) {
      for (const block of stdout.split(/\r?\n\r?\n/)) {
        const pidMatch = block.match(/ProcessId=(\d+)/);
        if (!pidMatch) continue;
        const pid = parseInt(pidMatch[1], 10);
        const cmd = block.match(/CommandLine=(.*)/)?.[1] || '';
        if (pid && isIdeMainProcessCmd(cmd)) out.push({ pid, cmd });
      }
      if (out.length > 0) return out;
    }
  } catch (e) { logWarn('ideRuntime.enum.wmic', e); }
  try {
    const stdout = await runPowerShellAsync(
      `Get-CimInstance Win32_Process -Filter "name='Antigravity IDE.exe' or name='Antigravity.exe'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`,
      10000,
    );
    if (stdout && stdout.trim()) {
      for (const p of parsePsJsonArray(stdout)) {
        const pid = Number(p.ProcessId);
        const cmd = String(p.CommandLine || '');
        if (pid && isIdeMainProcessCmd(cmd)) out.push({ pid, cmd });
      }
    }
  } catch (e) { logWarn('ideRuntime.listIdeProcesses.fail', e); }
  return out;
}

function processMatchesCurrentWindow(cmd: string): boolean {
  return normalizePath(parseUserDataDir(cmd)) === normalizePath(getEffectiveCurrentUserDataDir());
}

export async function getCurrentLaunchInfo(): Promise<LaunchInfo> {
  for (const p of await listIdeProcesses()) {
    if (p.cmd.includes('--type=') || !processMatchesCurrentWindow(p.cmd)) continue;
    const tokens = tokenizeCommandLine(p.cmd);
    return { pid: p.pid, exePath: tokens[0] || null, args: tokens.slice(1) };
  }
  return { pid: null, exePath: null, args: [] };
}

export interface ProcSnapshot { name: string; pid: number; ppid: number; cmd: string; }

export function parseUnixAgyPidsFromPs(stdout: string): number[] {
  const pids: number[] = [];
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m && /(^|\/)agy$/i.test(m[2].trim())) pids.push(Number(m[1]));
  }
  return pids;
}

export function parseUnixProcessesFromPs(stdout: string): ProcSnapshot[] {
  const out: ProcSnapshot[] = [];
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    if (!pid) continue;
    const cmd = m[3];
    const exeTok = tokenizeCommandLine(cmd)[0] || cmd.split(/\s+/, 1)[0];
    const agyMatch = cmd.match(/^(?:.*\/)?(agy)(?:\s|$)/i);
    out.push({ name: agyMatch ? agyMatch[1] : (exeTok.split('/').pop() || ''), pid, ppid: parseInt(m[2], 10), cmd });
  }
  return out;
}

export function parseLinuxProcStat(pid: number, statText: string): { pid: number; ppid: number; name: string } | null {
  const lp = statText.indexOf('(');
  const rp = statText.lastIndexOf(')');
  if (lp < 0 || rp <= lp) return null;
  const rest = statText.slice(rp + 2).trim().split(/\s+/);
  const ppid = rest.length >= 2 ? parseInt(rest[1], 10) : NaN;
  return Number.isFinite(ppid) && ppid >= 0 ? { pid, ppid, name: statText.slice(lp + 1, rp) } : null;
}

export function readLinuxProcTree(): ProcSnapshot[] | null {
  try {
    if (!fs.existsSync('/proc')) return null;
    const out: ProcSnapshot[] = [];
    for (const ent of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = parseInt(ent, 10);
      if (!pid) continue;
      try {
        const parsed = parseLinuxProcStat(pid, fs.readFileSync(`/proc/${ent}/stat`, 'utf8'));
        if (!parsed) continue;
        let cmd = '';
        if (/antigravity|electron|agy/i.test(parsed.name)) {
          try { cmd = formatUnixProcCmdline(fs.readFileSync(`/proc/${ent}/cmdline`)); } catch {}
        }
        out.push({ name: parsed.name, pid: parsed.pid, ppid: parsed.ppid, cmd });
      } catch {}
    }
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function resolveAgyPidsFromTree(
  all: ProcSnapshot[],
  selfPid: number,
  windowsMode = isWindows,
): { rootPid: number | null; treeAgy: number[]; allAgy: number[] } {
  const byPid = new Map<number, ProcSnapshot>();
  const children = new Map<number, number[]>();
  const agyNameRe = windowsMode ? /(^|\\)agy\.exe$/i : /(^|\/)agy$/i;
  const allAgy: number[] = [];

  for (const p of all) {
    byPid.set(p.pid, p);
    let list = children.get(p.ppid);
    if (!list) { list = []; children.set(p.ppid, list); }
    list.push(p.pid);
    if (agyNameRe.test(p.name)) allAgy.push(p.pid);
  }

  let rootPid: number | null = null;
  const selfProc = selfPid > 0 ? byPid.get(selfPid) : undefined;
  if (selfProc) {
    let cur = selfPid;
    const selfBase = selfProc.name.toLowerCase();
    const seen = new Set<number>();
    while (byPid.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      const parent = byPid.get(byPid.get(cur)!.ppid);
      if (!parent) break;
      if (!((selfBase.length > 0 && parent.name.toLowerCase() === selfBase) || /antigravity|electron/i.test(parent.name))) break;
      cur = parent.pid;
    }
    rootPid = cur;
  }
  if (rootPid === null) {
    const mains = all.filter((p) => isIdeMainProcess(p));
    const matched = mains.filter((p) => processMatchesCurrentWindow(p.cmd));
    rootPid = matched[0]?.pid ?? (mains.length === 1 ? mains[0].pid : null);
  }

  const descendants = new Set<number>();
  if (rootPid !== null) {
    const queue = [rootPid];
    for (let head = 0; head < queue.length; head++) {
      for (const child of children.get(queue[head]) || []) {
        if (!descendants.has(child)) { descendants.add(child); queue.push(child); }
      }
    }
  }
  return { rootPid, treeAgy: allAgy.filter((pid) => descendants.has(pid)), allAgy };
}

async function listAllProcesses(): Promise<ProcSnapshot[]> {
  if (!isWindows) {
    if (process.platform === 'linux') {
      const fastProc = readLinuxProcTree();
      if (fastProc && fastProc.length > 0) return fastProc;
    }
    const stdout = await runShellAsync('ps -eo pid=,ppid=,command=', 15000);
    return stdout ? parseUnixProcessesFromPs(stdout) : [];
  }
  const stdout = await runPowerShellAsync(
    `Get-CimInstance Win32_Process | Select-Object Name,ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`,
    15000,
  );
  const out: ProcSnapshot[] = [];
  if (stdout && stdout.trim()) {
    try {
      for (const p of parsePsJsonArray(stdout)) {
        const pid = Number(p.ProcessId);
        if (pid) out.push({ name: String(p.Name || ''), pid, ppid: Number(p.ParentProcessId) || 0, cmd: String(p.CommandLine || '') });
      }
    } catch (e) {
      logWarn('agy.enum.parse', { stage: 'powershell-json', message: e instanceof Error ? e.message : String(e), bytes: stdout.length });
    }
  } else {
    logWarn('agy.enum.parse', { stage: 'powershell-empty', reason: 'runPowerShellAsync 返回空（命令失败或无输出）' });
  }
  if (out.length === 0) {
    const stdout2 = await runShellAsync('wmic process get Name,ProcessId,ParentProcessId,CommandLine /FORMAT:CSV', 15000);
    if (stdout2 && stdout2.trim()) {
      for (const line of stdout2.split(/\r?\n/)) {
        const m = line.match(/^[^,]*,(.*),([^,]+),(\d+),(\d+)\s*$/);
        const pid = m ? parseInt(m[4], 10) : 0;
        if (m && pid) out.push({ name: m[2], pid, ppid: parseInt(m[3], 10), cmd: m[1] || '' });
      }
    } else {
      logWarn('agy.enum.wmic', { reason: 'wmic 回退无输出或执行失败', empty: stdout2 === null });
    }
  }
  return out;
}

interface AgyPidProbe { ok: boolean; pids: number[]; reason?: string; }

async function listAgyPids(): Promise<AgyPidProbe> {
  const pids: number[] = [];
  if (process.platform === 'win32') {
    const stdout = await runShellAsync('tasklist /FI "IMAGENAME eq agy.exe" /FO CSV /NH', 8000);
    if (stdout === null) {
      logWarn('agy.enum.tasklist', { reason: 'tasklist 执行失败' });
      return { ok: false, pids, reason: 'tasklist 执行失败' };
    }
    if (!/INFO:\s*No tasks are running/i.test(stdout)) {
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/^"?agy\.exe"?\s*,\s*"?(\d+)"?/i);
        if (m) pids.push(Number(m[1]));
      }
    }
    return { ok: true, pids };
  }
  if (process.platform === 'linux') {
    const procTree = readLinuxProcTree();
    if (procTree) return { ok: true, pids: procTree.filter((p) => /^agy$/i.test(p.name)).map((p) => p.pid) };
  }
  const stdout = await runShellAsync('ps -eo pid=,comm=', 8000);
  if (stdout === null) {
    logWarn('agy.enum.tasklist', { reason: 'ps 执行失败' });
    return { ok: false, pids, reason: 'ps 执行失败' };
  }
  return { ok: true, pids: parseUnixAgyPidsFromPs(stdout) };
}

function isIdeMainProcess(p: ProcSnapshot): boolean {
  if (!isIdeMainProcessCmd(p.cmd)) return false;
  if (isWindows && !/antigravity(\s|\.)/i.test(p.name) && !/antigravity.*ide\.exe/i.test(p.name)) return false;
  return /antigravity/i.test(p.cmd);
}

export interface KillAgyResult { killed: number; error?: string; agyWasRunning: boolean; remoteSkipped?: boolean; }

export async function killAgyEngine(): Promise<KillAgyResult> {
  const remoteName = typeof vscode.env?.remoteName === 'string' ? vscode.env.remoteName.trim() : '';
  if (remoteName) {
    logInfo('agy.reload.remote-skip', { remoteName });
    return { killed: 0, agyWasRunning: false, remoteSkipped: true };
  }
  if (isWindows) {
    const winRes = await reloadWinAgyNative(process.pid);
    if (winRes && !winRes.needsDisambiguate) {
      if (winRes.allAgy.length === 0) {
        logWarn('agy.reload.no-engine', { reason: '切号时 agy 引擎未运行 (native)' });
        return { killed: 0, agyWasRunning: false, error: t('agyReloadNoEngine') };
      }
      if (winRes.killed.length > 0) return { killed: winRes.killed.length, agyWasRunning: true };
      logWarn('agy.reload.nativeKillZero', { tree: winRes.treeAgy, failed: winRes.failed });
    }
  }

  const probe = await listAgyPids();
  if (probe.ok === false) return { killed: 0, agyWasRunning: false, error: t('agyReloadEnumFail', probe.reason || '') };

  let agyPids: number[] = [];
  if (probe.pids.length === 1) {
    agyPids = probe.pids;
  } else if (probe.pids.length >= 2) {
    const all = await listAllProcesses();
    const resolved = resolveAgyPidsFromTree(all, process.pid, isWindows);
    const agyNameRe = isWindows ? /(^|\\)agy\.exe$/i : /(^|\/)agy$/i;
    const enumAgy = all.filter((p) => agyNameRe.test(p.name)).map((p) => p.pid);
    const enumSet = new Set(enumAgy);
    const probeSet = new Set(probe.pids);
    const onlyIndependent = probe.pids.filter((pid) => !enumSet.has(pid));
    const onlyEnum = enumAgy.filter((pid) => !probeSet.has(pid));
    if (onlyIndependent.length > 0 || onlyEnum.length > 0) {
      logWarn('agy.enum.mismatch', { stage: 'process-enum', onlyIndependent, onlyEnum });
    }
    if (resolved.treeAgy.length === 0 && enumAgy.length >= 2) {
      logWarn('agy.reload.ambiguous', { rootPid: resolved.rootPid, enumAgy, probe: probe.pids });
      return { killed: 0, agyWasRunning: true, error: t('agyReloadEnumFail', 'multiple agy instances, unable to isolate current window') };
    }
    const enumHit = resolved.treeAgy.length > 0 ? resolved.treeAgy : enumAgy;
    agyPids = enumHit.length > 0 ? enumHit : probe.pids;
  }

  if (agyPids.length === 0) {
    logWarn('agy.reload.no-engine', { reason: '切号时 agy 引擎未运行' });
    return { killed: 0, agyWasRunning: false, error: t('agyReloadNoEngine') };
  }

  let killed = 0;
  for (const pid of agyPids) {
    if (isWindows) {
      if ((await runShellAsync(`taskkill /PID ${pid} /T /F`, 5000)) === null) {
        logWarn('agy.reload.taskkill', { pid, reason: 'taskkill 执行失败' });
        continue;
      }
    } else {
      try { process.kill(pid, 'SIGKILL'); }
      catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ESRCH') {
          logWarn('agy.reload.sigkill', { pid, error: e instanceof Error ? e.message : String(e) });
          continue;
        }
      }
    }
    killed += 1;
  }
  return killed === 0
    ? { killed: 0, agyWasRunning: true, error: t('agyReloadEnumFail', 'agy 进程终止失败') }
    : { killed, agyWasRunning: true };
}

export function runShellAsync(cmd: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    try { cp.exec(cmd, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout)); }
    catch (e) { logWarn('ideRuntime.runShell.threw', { cmd: cmd.slice(0, 80), message: errMsg(e) }); resolve(null); }
  });
}

export function runPowerShellAsync(script: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      cp.exec(`powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err) { logWarn('powershell.exec.failed', { stage: script.slice(0, 80), message: err.message }); resolve(null); return; }
        resolve(stdout);
      });
    } catch (e) { logWarn('powershell.exec.threw', { stage: script.slice(0, 80), message: errMsg(e) }); resolve(null); }
  });
}
