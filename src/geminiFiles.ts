/** ~/.gemini 本地凭据文件与 agy active-account 指针同步 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { logInfo, logWarn } from './logger';
import { getSharedStorageDir } from './storage';

export interface GeminiLocalCreds { email: string; accessToken: string; refreshToken?: string; expiryMs: number; scope?: string; }

const geminiDir = () => path.join(os.homedir(), '.gemini');

function backupOnce(file: string, tag: string): void {
  try {
    const target = path.join(getSharedStorageDir(), `bak-${tag}`);
    if (!fs.existsSync(target) && fs.existsSync(file)) {
      fs.copyFileSync(file, target);
      try { fs.chmodSync(target, 0o600); } catch {}
      logInfo('geminiFiles.backup', { tag, from: file, to: target });
    }
  } catch (e) { logWarn('geminiFiles.backup.fail', e); }
}

function readJsonObjectStrict<T extends Record<string, unknown>>(filePath: string, tag: string): { ok: true; data: T } | { ok: false; error: string } {
  const res = readJsonFileSafe<unknown>(filePath);
  if (res.status === 'missing') return { ok: true, data: {} as T };
  if (res.status === 'error') {
    logWarn(`geminiFiles.read.${tag}.fail`, { filePath, error: res.error });
    return { ok: false, error: res.error };
  }
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) return { ok: true, data: { ...(res.data as T) } };
  logWarn(`geminiFiles.read.${tag}.notObject`, { filePath });
  return { ok: false, error: `${tag} is not a JSON object` };
}

export function syncGeminiLocalCreds(creds: GeminiLocalCreds): { ok: boolean; error?: string } {
  const dir = geminiDir();
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const credFile = path.join(dir, 'oauth_creds.json');
    const accFile = path.join(dir, 'google_accounts.json');
    const writeCredErr = withFileLockSync(credFile, () => {
      backupOnce(credFile, 'oauth_creds.json');
      const r = readJsonObjectStrict<Record<string, unknown>>(credFile, 'oauthCreds');
      if (!r.ok) return r.error;
      const cred = r.data;
      const prevEmail = typeof cred.id_token_email === 'string' ? cred.id_token_email.trim().toLowerCase() : '';
      const switchedEmail = Boolean(prevEmail && prevEmail !== creds.email.trim().toLowerCase());
      if (switchedEmail) {
        delete cred.id_token;
        if (!creds.refreshToken) delete cred.refresh_token;
      }
      cred.access_token = creds.accessToken;
      if (creds.refreshToken) cred.refresh_token = creds.refreshToken;
      cred.token_type = 'Bearer';
      cred.expiry_date = creds.expiryMs;
      if ('antigravity_cockpit_active_email' in cred) cred.antigravity_cockpit_active_email = creds.email;
      cred.id_token_email = creds.email;
      atomicWriteJsonSync(credFile, cred, 0o600);
      return null;
    });
    if (writeCredErr) return { ok: false, error: writeCredErr };

    const writeAccErr = withFileLockSync(accFile, () => {
      backupOnce(accFile, 'google_accounts.json');
      const r = readJsonObjectStrict<{ active?: string; old?: string[] }>(accFile, 'googleAccounts');
      if (!r.ok) return r.error;
      const acc = r.data;
      const oldList = Array.isArray(acc.old) ? acc.old.slice() : [];
      acc.active = creds.email;
      if (!oldList.includes(creds.email)) oldList.push(creds.email);
      acc.old = oldList;
      atomicWriteJsonSync(accFile, acc, 0o600);
      return null;
    });
    if (writeAccErr) return { ok: false, error: writeAccErr };

    logInfo('geminiFiles.sync', { email: creds.email, expiryMs: creds.expiryMs, dir });
    return { ok: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logWarn('geminiFiles.sync.fail', { error });
    return { ok: false, error };
  }
}

export function writeAgyActiveAccount(email: string): { ok: boolean; error?: string } {
  const file = process.env.KITE_AGY_ACCOUNT_FILE?.trim() || path.join(os.homedir(), '.gemini', 'antigravity', 'active-account.json');
  try {
    atomicWriteJsonSync(file, { email, updatedAt: Date.now() }, 0o600);
    return { ok: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logWarn('geminiFiles.agyActiveAccount.fail', { file, error });
    return { ok: false, error };
  }
}

export function readActiveAccount(): string {
  const accFile = path.join(geminiDir(), 'google_accounts.json');
  const res = readJsonFileSafe<{ active?: unknown }>(accFile);
  if (res.status === 'ok') return typeof res.data?.active === 'string' ? res.data.active : '';
  if (res.status === 'error') logWarn('geminiFiles.readActive.fail', { accFile, error: res.error });
  return '';
}
