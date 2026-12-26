/**
 * 智能账号文本 / JSON 解析器（纯函数，零 vscode 依赖，单遍零 split 字符表扫描）
 * 支持双通道字段（oauthClientKey / oauth_client_key、isGcpTos / is_gcp_tos、channelTokens / channel_tokens）
 */
import type { OAuthClientKey, StoredChannelToken } from './types';
import {
  BUILTIN_GCP_CLIENT_KEY, BUILTIN_PERSONAL_CLIENT_KEY,
  inferOAuthClientKeyFromIdToken, normalizeOAuthClientKey,
} from './googleOAuth';

export interface SmartImportAccount {
  email: string;
  name?: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: string;
  disabled?: boolean;
  oauthClientKey?: OAuthClientKey;
  isGcpTos?: boolean;
  projectId?: string;
  channelTokens?: Partial<Record<OAuthClientKey, StoredChannelToken>>;
}
export interface SmartImportParseResult {
  format: 'json' | 'text' | 'empty';
  accounts: SmartImportAccount[];
  matchedRecords: number;
  duplicateInInput: number;
  missingEmailCount: number;
  missingTokenCount: number;
  unmatchedCount: number;
  jsonSyntaxError?: string;
}

// ASCII 字符分类表（1=emailLocal, 2=domain, 4=rtChar, 8=atChar, 16=alpha）
const CHAR_FLAGS = new Uint8Array(128);
for (let c = 48; c <= 57; c++) CHAR_FLAGS[c] = 1 | 2 | 4 | 8;
for (let c = 65; c <= 90; c++) CHAR_FLAGS[c] = 1 | 2 | 4 | 8 | 16;
for (let c = 97; c <= 122; c++) CHAR_FLAGS[c] = 1 | 2 | 4 | 8 | 16;
CHAR_FLAGS[45] = 1 | 2 | 4 | 8; CHAR_FLAGS[46] = 1 | 2 | 8; CHAR_FLAGS[95] = 1 | 4 | 8; CHAR_FLAGS[37] = 1; CHAR_FLAGS[43] = 1;

const EMAIL_EXACT_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const EXPIRY_KEYS = ['expiresAt', 'expires_at', 'expiry_timestamp', 'expiry'] as const;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const boolOpt = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

const MIN_VALID_TS_MS = 0;
const MAX_VALID_TS_MS = 7_258_118_400_000; // 2200-01-01T00:00:00Z

export function normalizeExpiryToIso(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return undefined;
    if (/^\d{9,14}$/.test(t)) return normalizeExpiryToIso(Number(t));
    const ms = Date.parse(t);
    return Number.isFinite(ms) && ms >= MIN_VALID_TS_MS && ms <= MAX_VALID_TS_MS ? new Date(ms).toISOString() : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 10_000_000_000 ? value : value * 1000;
    return Number.isFinite(ms) && ms >= MIN_VALID_TS_MS && ms <= MAX_VALID_TS_MS ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}

function resolveExpiry(obj: Record<string, unknown>, nested?: Record<string, unknown>): string | undefined {
  for (const src of nested ? [obj, nested] : [obj]) {
    for (const k of EXPIRY_KEYS) {
      if (src[k] !== undefined) { const iso = normalizeExpiryToIso(src[k]); if (iso) return iso; }
    }
  }
  const expIn = obj.expires_in ?? nested?.expires_in;
  return typeof expIn === 'number' && Number.isFinite(expIn) && expIn > 0 ? new Date(Date.now() + expIn * 1000).toISOString() : undefined;
}

export function parseChannelTokensMap(rawMap: unknown): Partial<Record<OAuthClientKey, StoredChannelToken>> | undefined {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return undefined;
  const out: Partial<Record<OAuthClientKey, StoredChannelToken>> = {};
  let hasAny = false;
  for (const [rawKey, rawVal] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const ch = rawVal as Record<string, unknown>;
    const rt = str(ch.refresh_token) || str(ch.refreshToken) || str(ch.rt);
    const at = str(ch.access_token) || str(ch.accessToken) || str(ch.at);
    if (!rt) continue;
    const isGcp = boolOpt(ch.isGcpTos) ?? boolOpt(ch.is_gcp_tos);
    const normKey = normalizeOAuthClientKey(rawKey, isGcp);
    if (!normKey) continue;
    const idToken = str(ch.id_token) || str(ch.idToken) || undefined;
    const expiresAt = resolveExpiry(ch);
    out[normKey] = {
      accessToken: at,
      refreshToken: rt,
      ...(expiresAt ? { expiresAt } : {}),
      ...(idToken ? { idToken } : {}),
      isGcpTos: isGcp === true || normKey === BUILTIN_GCP_CLIENT_KEY,
    };
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

/** 零分配字符表扫描：从文本行中直取第一个合法邮箱（自动跳过密码中的 P@ssword） */
function scanEmailInLine(line: string, fromIdx: number): string {
  const len = line.length;
  let at = fromIdx;
  while (at >= 0) {
    let l = at - 1;
    while (l >= 0) { const c = line.charCodeAt(l); if (c >= 128 || (CHAR_FLAGS[c] & 1) === 0) break; l--; }
    l++;
    while (l + 2 < at && line.charCodeAt(l) === 45 && line.charCodeAt(l + 1) === 45 && line.charCodeAt(l + 2) === 45) {
      while (l < at && line.charCodeAt(l) === 45) l++;
    }
    for (let k = at - 1; k >= l + 2; k--) {
      if (line.charCodeAt(k) === 45 && line.charCodeAt(k - 1) === 45 && line.charCodeAt(k - 2) === 45) { l = k + 1; break; }
    }

    let r = at + 1;
    while (r < len) {
      const c = line.charCodeAt(r);
      if (c >= 128 || (CHAR_FLAGS[c] & 2) === 0) break;
      if (c === 45 && r + 2 < len && line.charCodeAt(r + 1) === 45 && line.charCodeAt(r + 2) === 45) break;
      r++;
    }
    while (r > at + 1 && (line.charCodeAt(r - 1) === 45 || line.charCodeAt(r - 1) === 46)) r--;
    while (l < at && line.charCodeAt(l) === 46) l++;
    const domStart = at + 1;
    const dom0 = domStart < r ? line.charCodeAt(domStart) : 0;
    const lastDot = r > domStart ? line.lastIndexOf('.', r - 1) : -1;

    if (l < at && dom0 !== 46 && dom0 !== 45 && lastDot > domStart && r - lastDot >= 3) {
      let ok = true;
      for (let i = lastDot + 1; i < r; i++) { const c = line.charCodeAt(i); if (c >= 128 || (CHAR_FLAGS[c] & 16) === 0) { ok = false; break; } }
      if (ok) { const cand = line.slice(l, r); if (cand.indexOf('..') === -1 && EMAIL_EXACT_RE.test(cand)) return cand; }
    }
    at = line.indexOf('@', at + 1);
  }
  return '';
}

/** 零分配扫描 Google Token（支持 token 内双连字符 --，遇 --- 及以上分隔符自动截断） */
function scanTokenInLine(line: string, prefix: string, startIdx: number, flagMask: number, minLen: number): string {
  const len = line.length, pLen = prefix.length;
  let pos = startIdx;
  while (pos >= 0) {
    const prev = pos > 0 ? line.charCodeAt(pos - 1) : 0;
    const leftBoundaryOk = pos === 0 || prev >= 128 || (CHAR_FLAGS[prev] & 16) === 0 && !(prev >= 48 && prev <= 57);
    if (leftBoundaryOk) {
      let r = pos + pLen;
      while (r < len) {
        const c = line.charCodeAt(r);
        if (c >= 128 || (CHAR_FLAGS[c] & flagMask) === 0) break;
        if (c === 45 && r + 2 < len && line.charCodeAt(r + 1) === 45 && line.charCodeAt(r + 2) === 45) break;
        r++;
      }
      if (prefix === 'ya29.') while (r > pos + pLen && line.charCodeAt(r - 1) === 46) r--;
      if (r - pos >= minLen) return line.slice(pos, r);
    }
    pos = line.indexOf(prefix, pos + pLen);
  }
  return '';
}

function mergeAccount(prev: SmartImportAccount, next: SmartImportAccount): SmartImportAccount {
  const rtChanged = Boolean(next.refreshToken && next.refreshToken !== prev.refreshToken);
  const name = next.name || prev.name, refreshToken = next.refreshToken || prev.refreshToken;
  const accessToken = next.accessToken || (rtChanged ? '' : prev.accessToken);
  const idToken = next.idToken || (rtChanged ? undefined : prev.idToken);
  const expiresAt = next.expiresAt || (rtChanged ? undefined : prev.expiresAt);
  const disabled = next.disabled !== undefined ? next.disabled : prev.disabled;
  const oauthClientKey = next.oauthClientKey || prev.oauthClientKey;
  const isGcpTos = next.isGcpTos !== undefined ? next.isGcpTos : prev.isGcpTos;
  const projectId = next.projectId || prev.projectId;
  let channelTokens = prev.channelTokens || next.channelTokens ? { ...prev.channelTokens, ...next.channelTokens } : undefined;
  if (prev.oauthClientKey && next.oauthClientKey && prev.oauthClientKey !== next.oauthClientKey && prev.refreshToken && next.refreshToken) {
    channelTokens = channelTokens || {};
    channelTokens[prev.oauthClientKey] = { accessToken: prev.accessToken, refreshToken: prev.refreshToken, ...(prev.expiresAt ? { expiresAt: prev.expiresAt } : {}), ...(prev.idToken ? { idToken: prev.idToken } : {}), isGcpTos: prev.isGcpTos === true };
    channelTokens[next.oauthClientKey] = { accessToken: next.accessToken, refreshToken: next.refreshToken, ...(next.expiresAt ? { expiresAt: next.expiresAt } : {}), ...(next.idToken ? { idToken: next.idToken } : {}), isGcpTos: next.isGcpTos === true };
  }
  return {
    email: prev.email, accessToken,
    ...(name ? { name } : {}), ...(refreshToken ? { refreshToken } : {}),
    ...(idToken ? { idToken } : {}), ...(expiresAt ? { expiresAt } : {}),
    ...(disabled !== undefined ? { disabled } : {}),
    ...(oauthClientKey ? { oauthClientKey } : {}),
    ...(isGcpTos !== undefined ? { isGcpTos } : {}),
    ...(projectId ? { projectId } : {}),
    ...(channelTokens ? { channelTokens } : {}),
  };
}

interface CollectState { byEmail: Map<string, SmartImportAccount>; matchedRecords: number; duplicateInInput: number; missingEmailCount: number; missingTokenCount: number; unmatchedCount: number; }

function pushAccount(st: CollectState, acc: SmartImportAccount): void {
  st.matchedRecords++;
  const key = acc.email.toLowerCase(), prev = st.byEmail.get(key);
  if (prev) { st.duplicateInInput++; st.byEmail.set(key, mergeAccount(prev, acc)); }
  else st.byEmail.set(key, acc);
}

function ingestRecord(st: CollectState, raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { st.unmatchedCount++; return false; }
  const obj = raw as Record<string, unknown>;
  const nested = obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token) ? (obj.token as Record<string, unknown>) : undefined;
  const accField = str(obj.account);
  const rawEmail = str(obj.email) || str(obj.mail) || str(obj.id_token_email) || (accField.includes('@') ? accField : '');
  const email = rawEmail && EMAIL_EXACT_RE.test(rawEmail) ? rawEmail : '';
  const refreshToken = str(obj.refresh_token) || str(obj.refreshToken) || str(obj.rt) || str(nested?.refresh_token) || str(nested?.refreshToken);
  const accessToken = str(obj.access_token) || str(obj.accessToken) || str(obj.at) || str(nested?.access_token) || str(nested?.accessToken);
  const idToken = str(obj.id_token) || str(obj.idToken) || str(nested?.id_token) || str(nested?.idToken) || undefined;
  const hasToken = Boolean(refreshToken || accessToken);
  if (!email) { st.unmatchedCount++; if (hasToken) st.missingEmailCount++; return hasToken; }
  if (!hasToken) { st.unmatchedCount++; st.missingTokenCount++; return true; }

  const rawIsGcp = boolOpt(obj.isGcpTos) ?? boolOpt(obj.is_gcp_tos) ?? boolOpt(nested?.isGcpTos) ?? boolOpt(nested?.is_gcp_tos);
  const rawClientKey = obj.oauthClientKey ?? obj.oauth_client_key ?? nested?.oauthClientKey ?? nested?.oauth_client_key;
  const oauthClientKey = normalizeOAuthClientKey(rawClientKey, rawIsGcp) || inferOAuthClientKeyFromIdToken(idToken, rawIsGcp);
  const isGcpTos = oauthClientKey === BUILTIN_GCP_CLIENT_KEY ? true : (oauthClientKey === BUILTIN_PERSONAL_CLIENT_KEY ? false : rawIsGcp);
  const projectId = str(obj.projectId) || str(obj.project_id) || str(nested?.projectId) || str(nested?.project_id) || undefined;
  const channelTokens = parseChannelTokensMap(obj.channelTokens ?? obj.channel_tokens ?? nested?.channelTokens ?? nested?.channel_tokens);

  const acc: SmartImportAccount = { email, accessToken };
  const name = str(obj.name), expiresAt = resolveExpiry(obj, nested);
  if (name) acc.name = name;
  if (refreshToken) acc.refreshToken = refreshToken;
  if (idToken) acc.idToken = idToken;
  if (expiresAt) acc.expiresAt = expiresAt;
  if (typeof obj.disabled === 'boolean') acc.disabled = obj.disabled;
  if (oauthClientKey) acc.oauthClientKey = oauthClientKey;
  if (isGcpTos !== undefined) acc.isGcpTos = isGcpTos;
  if (projectId) acc.projectId = projectId;
  if (channelTokens) acc.channelTokens = channelTokens;
  pushAccount(st, acc);
  return true;
}

const buildResult = (format: 'json' | 'text', st: CollectState): SmartImportParseResult => ({
  format, accounts: Array.from(st.byEmail.values()), matchedRecords: st.matchedRecords,
  duplicateInInput: st.duplicateInInput, missingEmailCount: st.missingEmailCount, missingTokenCount: st.missingTokenCount, unmatchedCount: st.unmatchedCount,
});

export function parseSmartAccountsInput(rawText: string): SmartImportParseResult {
  const cleaned = (typeof rawText === 'string' ? rawText : '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) return { format: 'empty', accounts: [], matchedRecords: 0, duplicateInInput: 0, missingEmailCount: 0, missingTokenCount: 0, unmatchedCount: 0 };

  const st: CollectState = { byEmail: new Map(), matchedRecords: 0, duplicateInInput: 0, missingEmailCount: 0, missingTokenCount: 0, unmatchedCount: 0 };
  let jsonSyntaxError: string | undefined;
  const fc = cleaned.charCodeAt(0);
  if (fc === 123 || fc === 91) {
    try {
      const parsed = JSON.parse(cleaned);
      const records = Array.isArray(parsed) ? parsed
        : (parsed && typeof parsed === 'object' ? (Array.isArray(parsed.accounts) ? parsed.accounts : Array.isArray(parsed.items) ? parsed.items : Array.isArray(parsed.data) ? parsed.data : [parsed]) : null);
      if (records) {
        for (let i = 0; i < records.length; i++) ingestRecord(st, records[i]);
        return buildResult('json', st);
      }
    } catch (err) { jsonSyntaxError = err instanceof Error ? err.message : String(err); }
  }

  const len = cleaned.length;
  let pos = 0;
  while (pos < len) {
    let nl = cleaned.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let s = pos, e = nl;
    if (e > s && cleaned.charCodeAt(e - 1) === 13) e--;
    while (s < e && cleaned.charCodeAt(s) <= 32) s++;
    while (e > s && cleaned.charCodeAt(e - 1) <= 32) e--;
    pos = nl + 1;
    if (s >= e) continue;

    const c0 = cleaned.charCodeAt(s);
    if (c0 === 35 || (c0 === 47 && s + 1 < e && cleaned.charCodeAt(s + 1) === 47)) continue;

    const line = cleaned.slice(s, e);
    if (c0 === 123 && cleaned.charCodeAt(e - 1) === 125) {
      try {
        const before = st.unmatchedCount;
        if (ingestRecord(st, JSON.parse(line))) continue;
        st.unmatchedCount = before;
      } catch {}
    }

    const atIdx = line.indexOf('@'), rtIdx = line.indexOf('1//'), tokIdx = line.indexOf('ya29.');
    if (atIdx === -1 && rtIdx === -1 && tokIdx === -1) { st.unmatchedCount++; continue; }

    const email = atIdx >= 0 ? scanEmailInLine(line, atIdx) : '';
    const refreshToken = rtIdx >= 0 ? scanTokenInLine(line, '1//', rtIdx, 4, 23) : '';
    const accessToken = tokIdx >= 0 ? scanTokenInLine(line, 'ya29.', tokIdx, 8, 25) : '';
    const hasToken = Boolean(refreshToken || accessToken);
    if (!email) { st.unmatchedCount++; if (hasToken) st.missingEmailCount++; continue; }
    if (!hasToken) { st.unmatchedCount++; st.missingTokenCount++; continue; }
    pushAccount(st, refreshToken ? { email, accessToken, refreshToken } : { email, accessToken });
  }

  const res = buildResult('text', st);
  if (res.accounts.length === 0 && jsonSyntaxError) res.jsonSyntaxError = jsonSyntaxError;
  return res;
}
