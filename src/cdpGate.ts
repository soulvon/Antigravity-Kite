/** CDP 门控：首次切号探测调试端口，未开启则一次性引导（改快捷方式 + 带端口重启） */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as cp from 'child_process';
import { logInfo, logWarn } from './logger';
import { probeCdpPort } from './declarationSuppressor';
import { t } from './i18n';
import { notifyUi, askUi } from './uiChannel';
import * as ideRuntime from './ideRuntime';

export type GateResult = 'ready' | 'manual' | 'relaunching';
const IDE_SHORTCUT_EXE_RE = /(?:^|[\\/])antigravity(?:\s+ide)?\.exe$/i;

export const isIdeShortcutTarget = (targetPath: string): boolean => IDE_SHORTCUT_EXE_RE.test(String(targetPath || '').trim());

const normalizeCdpPort = (port: unknown): number => {
  const n = Math.round(Number(port));
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : 9333;
};

async function patchShortcuts(port: number): Promise<{ patched: number; details: string[] }> {
  const safePort = normalizeCdpPort(port);
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$flag = '--remote-debugging-port=${safePort}'`,
    "$dirs = @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('CommonDesktopDirectory'),[Environment]::GetFolderPath('StartMenu')+'\\Programs',[Environment]::GetFolderPath('CommonStartMenu')+'\\Programs',\"$env:APPDATA\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar\")",
    "$ws = New-Object -ComObject WScript.Shell; $patched = 0; $details = @()",
    "$lnks = foreach ($d in $dirs) { if (Test-Path $d) { Get-ChildItem -Path $d -Filter *.lnk -Recurse -Force } }",
    "foreach ($lnk in $lnks) { try { $s = $ws.CreateShortcut($lnk.FullName); if ($s.TargetPath -and ($s.TargetPath.Trim() -match '(^|[\\\\/])antigravity(\\s+ide)?\\.exe$') -and ($s.Arguments -notmatch 'remote-debugging-port')) { $s.Arguments = ($s.Arguments + ' ' + $flag).Trim(); $s.Save(); $patched++; $details += $lnk.FullName } } catch {} }",
    "Write-Output ($patched.ToString() + '|' + ($details -join ';'))",
  ].join('\n');
  const tmp = path.join(os.tmpdir(), `kite-patch-lnk-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.ps1`);
  try { fs.writeFileSync(tmp, ps, 'utf8'); }
  catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logWarn('cdpGate.patchShortcuts.writeFail', { tmp, error });
    return { patched: 0, details: [error] };
  }
  return new Promise((resolve) => {
    cp.exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${tmp}"`, { timeout: 25000, windowsHide: true }, (err, stdout) => {
      try { fs.unlinkSync(tmp); } catch {}
      if (err) { resolve({ patched: 0, details: [String(err).slice(0, 120)] }); return; }
      const m = String(stdout).trim().match(/^(\d+)\|(.*)$/s);
      resolve({ patched: m ? Number(m[1]) : 0, details: m && m[2] ? m[2].split(';').filter(Boolean) : [] });
    });
  });
}

export function sanitizeCdpLaunchArgs(args: string[], port: number): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--remote-debugging-port') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
      continue;
    }
    if (!/^--remote-debugging-port=/i.test(args[i])) cleaned.push(args[i]);
  }
  cleaned.push(`--remote-debugging-port=${normalizeCdpPort(port)}`);
  return cleaned;
}

export function buildRelaunchScript(launch: { exePath: string; args: string[]; pid: number }, port: number): string {
  const cleanArgs = sanitizeCdpLaunchArgs(launch.args, port);
  const logFile = path.join(os.tmpdir(), 'kite-cdp-relaunch.log');
  return [
    'const cp = require("child_process"), fs = require("fs");',
    `const pid = ${launch.pid}, exe = ${JSON.stringify(launch.exePath)}, args = ${JSON.stringify(cleanArgs)}, logFile = ${JSON.stringify(logFile)};`,
    'const logErr = (tag, err) => { try { fs.appendFileSync(logFile, new Date().toISOString() + " " + tag + ": " + String(err && err.stack || err) + "\\n"); } catch (e) { console.error(tag, err, e); } };',
    'const cleanEnv = Object.assign({}, process.env);',
    'for (const k of ["ELECTRON_RUN_AS_NODE","ELECTRON_NO_ATTACH_CONSOLE","VSCODE_IPC_HOOK","VSCODE_IPC_HOOK_CLI","VSCODE_PID","VSCODE_CWD","VSCODE_HANDLES_UNCAUGHT_ERRORS"]) delete cleanEnv[k];',
    'const isAlive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return !!(e && e.code === "EPERM"); } };',
    'const launchApp = () => { try { const c = cp.spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false, env: cleanEnv }); c.once("spawn", () => process.exit(0)); c.once("error", (err) => { logErr("spawn", err); process.exit(1); }); c.unref(); } catch (err) { logErr("spawnSync", err); process.exit(1); } };',
    'const forceKillAndLaunch = () => {',
    '  if (process.platform === "win32") { try { cp.execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 4000 }); } catch (err) { logErr("taskkillForce", err); } setTimeout(launchApp, 800); }',
    '  else { try { process.kill(pid, "SIGKILL"); } catch (err) { logErr("sigkill", err); } setTimeout(launchApp, 600); }',
    '};',
    'setTimeout(() => {',
    '  if (process.platform === "win32") { try { cp.execFileSync("taskkill", ["/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: 2500 }); } catch (err) { logErr("taskkillGraceful", err); } }',
    '  else { try { process.kill(pid, "SIGTERM"); } catch (err) { logErr("sigterm", err); } }',
    '  const deadline = Date.now() + 6000;',
    '  const waitExit = () => { if (!isAlive(pid)) { setTimeout(launchApp, 600); return; } if (Date.now() >= deadline) { forceKillAndLaunch(); return; } setTimeout(waitExit, 250); };',
    '  setTimeout(waitExit, 250);',
    '}, 1200);',
  ].join('\n');
}

export async function enableCdp(context: vscode.ExtensionContext): Promise<{ ok: boolean; error?: string }> {
  const p = normalizeCdpPort(vscode.workspace.getConfiguration('antigravityKite').get<number>('cdpPort', 9333));
  if (process.platform === 'win32') {
    const patched = await patchShortcuts(p);
    logInfo('cdpGate.shortcuts', { patched: patched.patched, details: patched.details.slice(0, 3) });
    if (patched.patched === 0) logWarn('cdpGate.shortcuts.none', {});
  } else {
    logWarn('cdpGate.shortcuts.unsupported', { platform: process.platform });
  }
  try {
    const launch = await ideRuntime.getCurrentLaunchInfo();
    const exePath = launch.exePath || (await ideRuntime.detectExePath());
    if (!exePath) throw new Error(t('gateNoExe'));
    if (!fs.existsSync(exePath)) throw new Error(`${t('gateNoExe')} ${exePath}`);
    if (!launch.pid) throw new Error(t('gateNoPid'));
    const child = cp.spawn(process.execPath, ['-e', buildRelaunchScript({ exePath, args: launch.args, pid: launch.pid }, p)], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => reject(err));
    });
    child.unref();
    await context.globalState.update('cdpGate.asked', true);
    await context.globalState.update('cdpGate.declineToastShown', true);
    return { ok: true };
  } catch (e) {
    logWarn('cdpGate.relaunch.fail', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function ensureCdpGate(context: vscode.ExtensionContext): Promise<GateResult> {
  if (!vscode.workspace.getConfiguration('antigravityKite').get<boolean>('autoConfirmDeclaration', true)) return 'manual';
  const port = await probeCdpPort();
  if (port) { logInfo('cdpGate.pass', { port }); return 'ready'; }

  if (context.globalState.get<boolean>('cdpGate.asked', false)) {
    if (!context.globalState.get<boolean>('cdpGate.declineToastShown', false)) {
      await context.globalState.update('cdpGate.declineToastShown', true);
      notifyUi('info', t('gateManualToast'));
    }
    logInfo('cdpGate.manual', { asked: true });
    return 'manual';
  }
  logInfo('cdpGate.firstAsk', {});
  const accepted = await askUi({ title: t('gateModalHeading'), message: t('gateModalTitle'), okText: t('gateEnable'), cancelText: t('gateLater') });
  await context.globalState.update('cdpGate.asked', true);
  if (accepted) {
    notifyUi('info', t('gateRelaunching'));
    const r = await enableCdp(context);
    if (!r.ok) { notifyUi('error', t('gateEnableFailed') + (r.error || '')); return 'manual'; }
    return 'relaunching';
  }
  notifyUi('info', t('gateDeclineInfo'));
  return 'manual';
}
