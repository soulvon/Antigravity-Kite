/** Windows 凭据管理器读写（gemini:antigravity；优先原生 Helper，回退 PowerShell + 预编译 DLL） */
import * as cp from 'child_process';
import { createHash } from 'crypto';
import * as path from 'path';
import { getAppDataDir } from './platformPaths';
import { ensureWinNativeHelper, runWinCredRead, runWinCredWrite, WIN32_CREDENTIAL_CS_STRUCT } from './winNativeHelper';
import { logWarn } from './logger';
import { t } from './i18n';

export const IDE_CRED_TARGET = 'gemini:antigravity';

function assertWindowsCredAvailable(): void {
  if (process.platform !== 'win32') throw new Error(t('credWindowsOnly'));
}

export interface IdeCredential {
  token: { access_token: string; token_type: string; refresh_token: string; expiry: string; expires_in?: number };
  auth_method: string;
  id_token_email: string;
  writer_id: string;
}
export interface PsCredJsonResponse { ok?: boolean; error?: string; user?: string; blobBase64?: string; oldBlobBase64?: string; oldUser?: string; }
export interface IdeCredentialReadResult { ok: boolean; user?: string; blobBase64?: string; parsed?: IdeCredential; error?: string; }
export interface IdeCredentialSwapResult { ok: boolean; error?: string; previous?: IdeCredential; previousUser?: string; }

const CS_SOURCE_LINES = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class KiteWinCred {',
  ...WIN32_CREDENTIAL_CS_STRUCT,
  '}',
];

export const WIN_CRED_DLL_NAME = `KiteWinCred_${createHash('sha1').update(CS_SOURCE_LINES.join('\n')).digest('hex').slice(0, 8)}.dll`;

const PS_TEMPLATE = [
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$DllDir = '<DLLDIR>'; if (-not (Test-Path $DllDir)) { New-Item -ItemType Directory -Path $DllDir -Force | Out-Null }",
  "$Dll = Join-Path $DllDir '<DLLNAME>'; $Mode = '<MODE>'; $Target = '<TARGET>'; $User = '<USER>'; $BlobBase64 = '<BLOB>'",
  "$src = @'",
  ...CS_SOURCE_LINES,
  "'@",
  'if (Test-Path $Dll) { try { Add-Type -Path $Dll | Out-Null } catch { Add-Type -TypeDefinition $src | Out-Null } } else {',
  '  Add-Type -TypeDefinition $src | Out-Null',
  '  try { $csc = Join-Path $env:WINDIR "Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"; if (Test-Path $csc) { $sf = [System.IO.Path]::ChangeExtension($Dll, ".cs"); Set-Content -Path $sf -Value $src -Encoding UTF8; & $csc /nologo /target:library /out:$Dll $sf | Out-Null; Remove-Item -Force $sf -ErrorAction SilentlyContinue } } catch {}',
  '}',
  'function Read-KiteCred([string]$target) {',
  '  $ptr = [IntPtr]::Zero; if (-not [KiteWinCred]::CredReadW($target, 1, 0, [ref]$ptr)) { throw ("CredReadW failed err=" + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }',
  '  try { $c = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][KiteWinCred+CREDENTIAL]); $b = New-Object byte[] $c.CredentialBlobSize; if ($c.CredentialBlobSize -gt 0) { [Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $b, 0, $c.CredentialBlobSize) }; return @{ user = $c.UserName; blob = [Convert]::ToBase64String($b) } } finally { [KiteWinCred]::CredFree($ptr) }',
  '}',
  'function Write-KiteCred([string]$target, [string]$user, [byte[]]$bytes) {',
  '  $ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal([Math]::Max(1, $bytes.Length))',
  '  try { [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $ptr, $bytes.Length); $c = New-Object KiteWinCred+CREDENTIAL; $c.Flags = 0; $c.Type = 1; $c.TargetName = $target; $c.CredentialBlobSize = $bytes.Length; $c.CredentialBlob = $ptr; $c.Persist = 2; $c.UserName = $user; if (-not [KiteWinCred]::CredWriteW([ref]$c, 0)) { throw ("CredWriteW failed err=" + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) } } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($ptr) }',
  '}',
  "if ($Mode -eq 'Read') { $r = Read-KiteCred $Target; [Console]::Out.Write((ConvertTo-Json @{ ok = $true; user = $r.user; blobBase64 = $r.blob } -Compress)) }",
  "elseif ($Mode -eq 'Write') { Write-KiteCred $Target $User ([Convert]::FromBase64String($BlobBase64)); [Console]::Out.Write((ConvertTo-Json @{ ok = $true } -Compress)) }",
  "elseif ($Mode -eq 'Swap') {",
  '  $oldB64 = ""; $oldUser = $User; $oldJson = ""',
  '  try { $r = Read-KiteCred $Target; $oldB64 = $r.blob; $oldUser = $r.user; $oldJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($oldB64)) } catch {}',
  '  $newText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($BlobBase64))',
  '  if ($oldJson -ne "") { try { $o = $oldJson | ConvertFrom-Json; $n = $newText | ConvertFrom-Json; if ($o.writer_id) { $n.writer_id = $o.writer_id }; if ($o.auth_method) { $n.auth_method = $o.auth_method }; $newText = $n | ConvertTo-Json -Depth 8 -Compress } catch {} }',
  '  Write-KiteCred $Target $oldUser ([Text.Encoding]::UTF8.GetBytes($newText))',
  '  [Console]::Out.Write((ConvertTo-Json @{ ok = $true; oldBlobBase64 = $oldB64; oldUser = $oldUser } -Compress))',
  '} else { throw "unknown mode" }',
].join('\n');

function runPs(script: string, timeoutMs = 45000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    const outChunks: Buffer[] = [], errChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; try { child.kill(); } catch {} reject(new Error('powershell timeout')); } }, timeoutMs);
    child.stdout.on('data', (d: Buffer | string) => outChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.stderr.on('data', (d: Buffer | string) => errChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.stdin.on('error', () => {});
    child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    child.on('close', (code) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) reject(new Error(`powershell exit ${code}: ${stderr.slice(-400)}`));
      else resolve(stdout);
    });
  });
}

export function normalizePsCredResponse(action: 'Read' | 'Write' | 'Swap', rawOut: string): { ok: true; json: PsCredJsonResponse } | { ok: false; error: string } {
  let json: PsCredJsonResponse;
  try { json = JSON.parse((rawOut || '').trim()) as PsCredJsonResponse; }
  catch (e) { return { ok: false, error: `PowerShell ${action} invalid JSON: ${e instanceof Error ? e.message : String(e)}` }; }
  if (!json || typeof json !== 'object' || json.ok !== true) {
    const errMsg = typeof json?.error === 'string' && json.error.trim() ? json.error.trim() : `PowerShell ${action} failed (ok=${String(json?.ok)})`;
    return { ok: false, error: errMsg };
  }
  if (action === 'Read' && (typeof json.blobBase64 !== 'string' || !json.blobBase64)) {
    return { ok: false, error: 'PowerShell Read returned empty credential blob' };
  }
  return { ok: true, json };
}

function renderPs(mode: 'Read' | 'Write' | 'Swap', target: string, user: string, blob: string): string {
  if (blob && !/^[A-Za-z0-9+/=]+$/.test(blob)) throw new Error('Invalid base64 credential blob');
  const dllDir = path.join(getAppDataDir(), '.antigravity-kite', 'dll').replace(/'/g, "''");
  return PS_TEMPLATE.replace('<MODE>', () => mode).replace('<TARGET>', () => target.replace(/'/g, "''"))
    .replace('<USER>', () => user.replace(/'/g, "''")).replace('<BLOB>', () => blob)
    .replace('<DLLDIR>', () => dllDir).replace('<DLLNAME>', () => WIN_CRED_DLL_NAME);
}

const parseBlob = (b64: string): IdeCredential => JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as IdeCredential;

export async function readIdeCredential(targetOverride?: string): Promise<IdeCredentialReadResult> {
  try {
    assertWindowsCredAvailable();
    const target = targetOverride || IDE_CRED_TARGET;
    if (await ensureWinNativeHelper()) {
      try {
        const res = await runWinCredRead(target);
        if (!res.ok || !res.blobBase64) return { ok: false, error: res.error || 'CredReadW failed' };
        return { ok: true, user: res.user, blobBase64: res.blobBase64, parsed: parseBlob(res.blobBase64) };
      } catch (e) { logWarn('winCred.nativeRead.fallback', e instanceof Error ? e.message : String(e)); }
    }
    const res = normalizePsCredResponse('Read', await runPs(renderPs('Read', target, '', '')));
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, user: res.json.user, blobBase64: res.json.blobBase64, parsed: parseBlob(res.json.blobBase64!) };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

export async function writeIdeCredentialBlob(blobBase64: string, user: string, targetOverride?: string): Promise<{ ok: boolean; error?: string }> {
  try {
    assertWindowsCredAvailable();
    const target = targetOverride || IDE_CRED_TARGET;
    if (await ensureWinNativeHelper()) {
      try {
        const res = await runWinCredWrite(target, user, blobBase64);
        return res.ok ? { ok: true } : { ok: false, error: res.error || 'CredWriteW failed' };
      } catch (e) { logWarn('winCred.nativeWrite.fallback', e instanceof Error ? e.message : String(e)); }
    }
    const res = normalizePsCredResponse('Write', await runPs(renderPs('Write', target, user, blobBase64)));
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

export async function swapIdeCredential(
  blobBase64: string, user: string, targetOverride?: string, preRead?: IdeCredentialReadResult,
): Promise<IdeCredentialSwapResult> {
  try {
    assertWindowsCredAvailable();
    const target = targetOverride || IDE_CRED_TARGET;
    if (await ensureWinNativeHelper()) {
      try {
        let prev = preRead;
        if (!prev) {
          try {
            const raw = await runWinCredRead(target);
            if (raw.ok && raw.blobBase64) {
              let parsed: IdeCredential | undefined;
              try { parsed = parseBlob(raw.blobBase64); } catch (e) { logWarn('winCred.parsePrev.fail', e); }
              prev = { ok: true, user: raw.user, blobBase64: raw.blobBase64, parsed };
            } else prev = { ok: false, error: raw.error };
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            logWarn('winCred.preRead.fail', msg);
            prev = { ok: false, error: msg };
          }
        }
        let finalBlob = blobBase64, writeUser = user;
        if (prev.ok) {
          if (prev.user) writeUser = prev.user;
          if (prev.parsed) {
            try {
              const newObj = parseBlob(blobBase64) as unknown as Record<string, unknown>;
              if (prev.parsed.writer_id) newObj.writer_id = prev.parsed.writer_id;
              if (prev.parsed.auth_method) newObj.auth_method = prev.parsed.auth_method;
              finalBlob = Buffer.from(JSON.stringify(newObj), 'utf8').toString('base64');
            } catch (e) { logWarn('winCred.mergeNewBlob.fail', e); }
          }
        }
        const wRes = await runWinCredWrite(target, writeUser, finalBlob);
        if (!wRes.ok) return { ok: false, error: wRes.error || 'CredWriteW failed' };
        return { ok: true, previous: prev.parsed, previousUser: prev.ok ? (prev.user || user) : user };
      } catch (e) { logWarn('winCred.nativeSwap.fallback', e instanceof Error ? e.message : String(e)); }
    }
    const res = normalizePsCredResponse('Swap', await runPs(renderPs('Swap', target, user, blobBase64)));
    if (!res.ok) return { ok: false, error: res.error };
    let previous: IdeCredential | undefined;
    if (res.json.oldBlobBase64) {
      try { previous = parseBlob(res.json.oldBlobBase64); } catch (e) { logWarn('winCred.psSwapParsePrev.fail', e); }
    }
    return { ok: true, previous, previousUser: res.json.oldUser };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

export function isoWithLocalOffset(ms: number): string {
  const d = new Date(ms), off = -d.getTimezoneOffset(), abs = Math.abs(off);
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds() * 10000, 7)}${off >= 0 ? '+' : '-'}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

export function buildIdeCredentialBlob(params: {
  email: string; accessToken: string; refreshToken: string; expiryMs: number; authMethod?: string; writerId?: string;
}): { blobBase64: string; parsed: IdeCredential } {
  const parsed: IdeCredential = {
    token: { access_token: params.accessToken, token_type: 'Bearer', refresh_token: params.refreshToken, expiry: isoWithLocalOffset(params.expiryMs), expires_in: 3599 },
    auth_method: params.authMethod || 'consumer', id_token_email: params.email, writer_id: params.writerId || '',
  };
  return { blobBase64: Buffer.from(JSON.stringify(parsed), 'utf8').toString('base64'), parsed };
}
