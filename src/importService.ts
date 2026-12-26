/** 多源账号导入服务（Cockpit Tools / Antigravity Manager / 本地文件与智能文本，保留双通道与 GCP 标志） */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ModelQuota, StoredAccount, UsageSnapshot } from './types';
import * as accountStore from './accountStore';
import { BUILTIN_GCP_CLIENT_KEY, inferOAuthClientKeyFromIdToken, normalizeOAuthClientKey } from './googleOAuth';
import { decryptSecureAccount, isEncryptedPayload, readSecureStorageKey } from './secureAccounts';
import { normalizeExpiryToIso, parseChannelTokensMap, parseSmartAccountsInput } from './smartImportParser';
import { t } from './i18n';

export { parseSmartAccountsInput } from './smartImportParser';
export type { SmartImportAccount, SmartImportParseResult } from './smartImportParser';

export interface ImportResult {
  imported: number; added?: number; updated?: number; skipped: number;
  duplicateInInput?: number; missingEmailCount?: number; unmatchedCount?: number;
  importedSnapshots?: Record<string, UsageSnapshot>;
}
interface ExternalQuotaBucket {
  bucket_id?: string; window?: string; remaining_fraction?: number; reset_time?: string; observed_at?: number;
}
interface ExternalQuotaGroup {
  display_name?: string; buckets?: ExternalQuotaBucket[];
}
interface ExternalQuotaModel {
  name?: string; display_name?: string; model?: string; percentage?: number; reset_time?: string;
}
interface ExternalQuota {
  models?: ExternalQuotaModel[];
  quota_groups?: ExternalQuotaGroup[];
  subscription_tier?: string;
  raw_tier?: string;
  last_updated?: number;
  is_forbidden?: boolean;
}
interface ExternalAccount {
  id?: string; email: string; name?: string; disabled?: boolean;
  quota?: ExternalQuota;
  token: {
    access_token: string;
    refresh_token: string;
    expiry_timestamp?: number;
    expires_in?: number;
    id_token?: string;
    project_id?: string;
    oauth_client_key?: string;
    is_gcp_tos?: boolean;
    channel_tokens?: Record<string, unknown>;
  };
}
interface LocalAppImportSpec {
  label: string; getDir: () => string; dirMissingMsg: () => string; noAccountsMsg: (detail: string) => string;
}

const getCockpitToolsDir = () => path.join(os.homedir(), '.antigravity_cockpit');
const getAntigravityManagerDir = () => path.join(os.homedir(), '.antigravity_tools');
const MANAGER_WEEKLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const MANAGER_BUCKET_MAP: Record<string, { family: 'claude' | 'gemini' | 'argon'; window: '5h' | 'weekly' }> = {
  '3p-5h': { family: 'claude', window: '5h' }, '3p-weekly': { family: 'claude', window: 'weekly' },
  'gemini-5h': { family: 'gemini', window: '5h' }, 'gemini-weekly': { family: 'gemini', window: 'weekly' },
  'gemini-argon-5h': { family: 'argon', window: '5h' }, 'gemini-argon-wtu-weekly': { family: 'argon', window: 'weekly' },
};
const MANAGER_FAMILY_LABELS: Record<'claude' | 'gemini' | 'argon', string> = { claude: 'Claude', gemini: 'Gemini', argon: 'Gemini 4' };

function normalizeEpochMs(ts?: number): number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 1e12 ? Math.round(ts) : Math.round(ts * 1000);
}

/** 将 Antigravity Manager / Cockpit 本地账号文件中的 quota 转为 Kite 的 UsageSnapshot（零外网请求） */
export function extractExternalQuotaSnapshot(rawQuota?: ExternalQuota | null): UsageSnapshot | null {
  if (!rawQuota || typeof rawQuota !== 'object' || rawQuota.is_forbidden) return null;
  const models: ModelQuota[] = [];
  let latestObservedMs = normalizeEpochMs(rawQuota.last_updated);

  if (Array.isArray(rawQuota.quota_groups) && rawQuota.quota_groups.length > 0) {
    const seen = new Set<string>();
    for (const grp of rawQuota.quota_groups) {
      for (const b of grp?.buckets || []) {
        const bid = typeof b?.bucket_id === 'string' ? b.bucket_id : '';
        let mapped = MANAGER_BUCKET_MAP[bid];
        if (!mapped && bid.startsWith('gemini-argon-')) {
          mapped = bid.endsWith('weekly') ? { family: 'argon', window: 'weekly' } : (bid.endsWith('5h') ? { family: 'argon', window: '5h' } : undefined as unknown as { family: 'claude' | 'gemini' | 'argon'; window: '5h' | 'weekly' });
        }
        if (!mapped) continue;
        const obs = normalizeEpochMs(b.observed_at);
        if (obs > latestObservedMs) latestObservedMs = obs;
        const frac = b.remaining_fraction;
        const rst = typeof b.reset_time === 'string' && b.reset_time.trim() ? b.reset_time.trim() : undefined;
        let pct: number | null = null;
        if (typeof frac === 'number' && Number.isFinite(frac) && frac >= 0 && frac <= 1) pct = Math.round(frac * 100);
        else if (rst && Number.isFinite(Date.parse(rst))) pct = 0;
        if (pct === null) continue;
        const modelId = `${mapped.family}:${mapped.window}`;
        if (seen.has(modelId)) continue;
        seen.add(modelId);
        const fl = MANAGER_FAMILY_LABELS[mapped.family];
        models.push({
          label: mapped.window === '5h' ? `${fl} 5h` : `${fl} ${t('quotaWeekly')}`,
          modelId,
          remainingPercent: pct,
          ...(rst ? { resetTime: rst } : {}),
        });
      }
    }
  }

  if (models.length === 0 && Array.isArray(rawQuota.models) && rawQuota.models.length > 0) {
    const refNow = latestObservedMs || Date.now();
    const windows = new Map<string, { minPct: number; resetTime?: string }>();
    for (const m of rawQuota.models) {
      const pct = typeof m?.percentage === 'number' && Number.isFinite(m.percentage) ? Math.max(0, Math.min(100, Math.round(m.percentage))) : null;
      if (pct === null) continue;
      const hay = `${m.name || ''} ${m.display_name || ''} ${m.model || ''}`.toLowerCase();
      const family: 'claude' | 'gemini' | 'argon' | null = /claude|anthropic|gpt|openai/.test(hay)
        ? 'claude'
        : (/argon/.test(hay) ? 'argon' : (/gemini/.test(hay) ? 'gemini' : null));
      if (!family) continue;
      const rst = typeof m.reset_time === 'string' && m.reset_time.trim() ? m.reset_time.trim() : undefined;
      const rstMs = rst ? Date.parse(rst) : NaN;
      const win: '5h' | 'weekly' = Number.isFinite(rstMs) && rstMs - refNow > MANAGER_WEEKLY_WINDOW_MS ? 'weekly' : '5h';
      const key = `${family}:${win}`;
      const prev = windows.get(key);
      if (!prev || pct < prev.minPct) windows.set(key, { minPct: pct, resetTime: rst });
    }
    for (const [fKey, fLabel] of [['claude', 'Claude'], ['gemini', 'Gemini'], ['argon', 'Gemini 4']] as const) {
      for (const [wKey, wLabel] of [['5h', '5h'], ['weekly', t('quotaWeekly')]] as const) {
        const entry = windows.get(`${fKey}:${wKey}`);
        if (!entry) continue;
        models.push({ label: `${fLabel} ${wLabel}`, modelId: `${fKey}:${wKey}`, remainingPercent: entry.minPct, ...(entry.resetTime ? { resetTime: entry.resetTime } : {}) });
      }
    }
  }

  if (models.length === 0) return null;
  const rawTier = typeof rawQuota.subscription_tier === 'string' && rawQuota.subscription_tier.trim()
    ? rawQuota.subscription_tier.trim()
    : (typeof rawQuota.raw_tier === 'string' && rawQuota.raw_tier.trim() ? rawQuota.raw_tier.trim() : undefined);
  const updatedAt = latestObservedMs || Date.now();
  return {
    minRemainingPercent: Math.min(...models.map((m) => m.remainingPercent)),
    models,
    ...(rawTier ? { tierId: rawTier, tierCheckedAt: updatedAt } : {}),
    updatedAt,
  };
}

/** 零外网直读本地 Antigravity Manager / Cockpit 中对应邮箱的最新配额快照（仅用于本机 LS 不可用时的离线兜底） */
export function readLocalExternalQuotaSnapshot(email: string, maxAgeMs = 60 * 60 * 1000): UsageSnapshot | null {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  let best: UsageSnapshot | null = null;
  for (const dir of [getAntigravityManagerDir(), getCockpitToolsDir()]) {
    if (!fs.existsSync(dir)) continue;
    try {
      const { accounts } = loadAccountsFromDir(dir);
      for (const acc of accounts) {
        if (acc.email.trim().toLowerCase() !== target) continue;
        const snap = extractExternalQuotaSnapshot(acc.quota);
        const snapTs = snap?.updatedAt ?? 0;
        if (!snap || snapTs <= 0 || Date.now() - snapTs > maxAgeMs) continue;
        if (!best || snapTs > (best.updatedAt ?? 0)) best = snap;
      }
    } catch {}
  }
  return best;
}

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
  const importedSnapshots: Record<string, UsageSnapshot> = {};
  const batch: StoredAccount[] = accounts.map((ext) => {
    const tok = ext.token;
    const isGcpRaw = typeof tok.is_gcp_tos === 'boolean' ? tok.is_gcp_tos : undefined;
    const oauthClientKey = normalizeOAuthClientKey(tok.oauth_client_key, isGcpRaw) || inferOAuthClientKeyFromIdToken(tok.id_token, isGcpRaw);
    const isGcpTos = oauthClientKey === BUILTIN_GCP_CLIENT_KEY ? true : isGcpRaw;
    const channelTokens = parseChannelTokensMap(tok.channel_tokens);
    const snap = extractExternalQuotaSnapshot(ext.quota);
    if (snap) importedSnapshots[ext.email.toLowerCase()] = snap;
    return {
      email: ext.email, name: ext.name, accessToken: tok.access_token, refreshToken: tok.refresh_token,
      expiresAt: tokenExpiryToIso(tok), disabled: ext.disabled,
      ...(tok.id_token ? { idToken: tok.id_token } : {}),
      ...(tok.project_id ? { projectId: tok.project_id } : {}),
      ...(oauthClientKey ? { oauthClientKey } : {}),
      ...(isGcpTos !== undefined ? { isGcpTos } : {}),
      ...(channelTokens ? { channelTokens } : {}),
      importMeta: { source: 'local', importedAt: nowIso },
    };
  });
  const res = accountStore.upsertBatch(batch, { overwriteTokens: true });
  return {
    imported: res.added + res.updated, added: res.added, updated: res.updated, skipped: res.skipped,
    ...(Object.keys(importedSnapshots).length > 0 ? { importedSnapshots } : {}),
  };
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
    ...(acc.oauthClientKey ? { oauthClientKey: acc.oauthClientKey } : {}),
    ...(acc.isGcpTos !== undefined ? { isGcpTos: acc.isGcpTos } : {}),
    ...(acc.projectId ? { projectId: acc.projectId } : {}),
    ...(acc.channelTokens ? { channelTokens: acc.channelTokens } : {}),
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
