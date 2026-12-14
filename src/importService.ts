/** 多源账号导入服务（Cockpit Tools / Antigravity Manager / 本地文件与智能文本） */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StoredAccount } from './types';
import * as accountStore from './accountStore';
import { decryptSecureAccount, isEncryptedPayload, readSecureStorageKey } from './secureAccounts';
import { normalizeExpiryToIso, parseSmartAccountsInput } from './smartImportParser';
import { t } from './i18n';

export { parseSmartAccountsInput } from './smartImportParser';
export type { SmartImportAccount, SmartImportParseResult } from './smartImportParser';

export interface ImportResult {
  imported: number; added?: number; updated?: number; skipped: number;
  duplicateInInput?: number; missingEmailCount?: number; unmatchedCount?: number;
}
interface ExternalAccount {
  id?: string; email: string; name?: string; disabled?: boolean;
  token: { access_token: string; refresh_token: string; expiry_timestamp?: number; expires_in?: number };
}
interface LocalAppImportSpec {
  label: string; getDir: () => string; dirMissingMsg: () => string; noAccountsMsg: (detail: string) => string;
}

const getCockpitToolsDir = () => path.join(os.homedir(), '.antigravity_cockpit');
const getAntigravityManagerDir = () => path.join(os.homedir(), '.antigravity_tools');

function tokenExpiryToIso(tok: ExternalAccount['token']): string | undefined {
  return normalizeExpiryToIso(tok.expiry_timestamp)
    || (typeof tok.expires_in === 'number' && Number.isFinite(tok.expires_in) && tok.expires_in > 0 ? new Date(Date.now() + tok.expires_in * 1000).toISOString() : undefined);
}

function loadAccountsFromDir(dataDir: string): { accounts: ExternalAccount[]; failures: string[] } {
  const accountsDir = path.join(dataDir, 'accounts');
  if (!fs.existsSync(accountsDir)) return { accounts: [], failures: [t('impDirMissing', accountsDir)] };

  const accounts: ExternalAccount[] = [], failures: string[] = [];
  const secureKey = readSecureStorageKey(dataDir);
  let missingKeyReported = false;
  let accountIds: string[] = [];

  const indexPath = path.join(dataDir, 'accounts.json');
  if (fs.existsSync(indexPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as { accounts?: Array<{ id: string }> };
      accountIds = Array.isArray(idx.accounts) ? idx.accounts.map((a) => a.id) : [];
    } catch (e) { console.warn('[importService] Failed to read index:', e); failures.push(t('impIndexParseFailed')); }
  }
  if (accountIds.length === 0) {
    try { accountIds = fs.readdirSync(accountsDir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); }
    catch (e) { console.warn('[importService] Failed to scan accounts dir:', e); failures.push(t('impDirScanFailed')); }
  }

  for (const id of accountIds) {
    const accountPath = path.join(accountsDir, `${id}.json`);
    if (!fs.existsSync(accountPath)) { failures.push(t('impFileMissing', `${id}.json`)); continue; }
    try {
      let data: unknown = JSON.parse(fs.readFileSync(accountPath, 'utf8'));
      if (isEncryptedPayload(data)) {
        if (!secureKey) {
          if (!missingKeyReported) { failures.push(t('impSecureKeyMissing')); missingKeyReported = true; }
          failures.push(t('impEncryptedNoKey', `${id}.json`));
          continue;
        }
        data = decryptSecureAccount(data, secureKey);
      }
      const acc = data as ExternalAccount;
      if (acc && typeof acc.email === 'string' && acc.email.trim() && acc.token && (acc.token.access_token || acc.token.refresh_token)) accounts.push(acc);
      else failures.push(t('impMissingFields', `${id}.json`));
    } catch (e) {
      failures.push(t('impReadFailed', `${id}.json`, e instanceof Error ? e.message : String(e)));
      console.warn(`[importService] Failed to read account ${id}:`, e);
    }
  }
  return { accounts, failures };
}

async function importFromLocalApp(spec: LocalAppImportSpec): Promise<ImportResult> {
  const dataDir = spec.getDir();
  if (!fs.existsSync(dataDir)) throw new Error(spec.dirMissingMsg());
  const { accounts, failures } = loadAccountsFromDir(dataDir);
  if (accounts.length === 0) {
    const detail = failures.length > 0 ? `：${failures.slice(0, 3).join('；')}${failures.length > 3 ? t('errImportMore', failures.length) : ''}` : '';
    throw new Error(spec.noAccountsMsg(detail));
  }
  if (failures.length > 0) console.warn(`[importService] ${spec.label} 部分账号读取失败: ${failures.join('；')}`);
  const nowIso = new Date().toISOString();
  const batch: StoredAccount[] = accounts.map((ext) => ({
    email: ext.email, name: ext.name, accessToken: ext.token.access_token, refreshToken: ext.token.refresh_token,
    expiresAt: tokenExpiryToIso(ext.token), disabled: ext.disabled, importMeta: { source: 'local', importedAt: nowIso },
  }));
  const res = accountStore.upsertBatch(batch, { overwriteTokens: true });
  return { imported: res.added + res.updated, added: res.added, updated: res.updated, skipped: res.skipped };
}

export const importFromCockpitTools = (): Promise<ImportResult> => importFromLocalApp({
  label: 'Cockpit Tools', getDir: getCockpitToolsDir,
  dirMissingMsg: () => t('impCockpitDirMissing'), noAccountsMsg: (d) => t('impCockpitNoAccounts', d),
});

export const importFromAntigravityManager = (): Promise<ImportResult> => importFromLocalApp({
  label: 'Antigravity Manager', getDir: getAntigravityManagerDir,
  dirMissingMsg: () => t('impManagerDirMissing'), noAccountsMsg: (d) => t('impManagerNoAccounts', d),
});

export function importFromText(rawText: string): ImportResult {
  const parsed = parseSmartAccountsInput(rawText);
  if (parsed.format === 'empty') throw new Error(t('impTextEmpty'));
  if (parsed.accounts.length === 0) {
    if (parsed.jsonSyntaxError) throw new Error(t('impBadJson'));
    if (parsed.missingEmailCount > 0) throw new Error(t('impOnlyMissingEmail', parsed.missingEmailCount));
    if (parsed.missingTokenCount > 0) throw new Error(t('impOnlyMissingToken', parsed.missingTokenCount));
    throw new Error(t('impNoRecognizedAccounts'));
  }
  const nowIso = new Date().toISOString();
  const batch: StoredAccount[] = parsed.accounts.map((acc) => ({
    email: acc.email, accessToken: acc.accessToken,
    ...(acc.name ? { name: acc.name } : {}),
    ...(acc.refreshToken ? { refreshToken: acc.refreshToken } : {}),
    ...(acc.idToken ? { idToken: acc.idToken } : {}),
    ...(acc.expiresAt ? { expiresAt: acc.expiresAt } : {}),
    ...(acc.disabled !== undefined ? { disabled: acc.disabled } : {}),
    importMeta: { source: 'manual', importedAt: nowIso },
  }));
  const res = accountStore.upsertBatch(batch, { overwriteTokens: true });
  return {
    imported: res.added + res.updated, added: res.added, updated: res.updated, skipped: res.skipped,
    duplicateInInput: parsed.duplicateInInput, missingEmailCount: parsed.missingEmailCount, unmatchedCount: parsed.unmatchedCount,
  };
}

export async function importFromJsonFile(): Promise<ImportResult> {
  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: true, canSelectMany: false, title: t('impPickFileTitle'),
    filters: { [t('impFileFilterAccounts')]: ['json', 'txt', 'csv'], [t('impFileFilterAll')]: ['*'] },
  });
  if (!uris?.length) throw new Error(t('impNoFileSelected'));
  return importFromText(fs.readFileSync(uris[0].fsPath, 'utf8'));
}

export function getAvailableImportSources(): Array<{ id: string; name: string; description: string; available: boolean }> {
  return [
    { id: 'cockpit-tools', name: 'Cockpit Tools', description: t('impDescCockpit'), available: fs.existsSync(getCockpitToolsDir()) },
    { id: 'antigravity-manager', name: 'Antigravity Manager', description: t('impDescManager'), available: fs.existsSync(getAntigravityManagerDir()) },
    { id: 'json-file', name: t('impNameLocalFile'), description: t('impDescLocalFile'), available: true },
  ];
}
