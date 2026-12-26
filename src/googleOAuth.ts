/** Google OAuth 双通道常量与轻量认证原语（零 vscode 依赖；2.40+ Unified 客户端从本机宿主动态解析，零硬编码） */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OAuthChannelChoice, OAuthClientKey, StoredAccount, StoredChannelToken } from './types';
import { httpRequest } from './httpClient';
import { logWarn } from './logger';

// 旧版个人官方客户端（Legacy 1071）
export const OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
export const OAUTH_CLIENT_SECRET = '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';

// Antigravity 2.40+ Unified / 企业 GCP scope（客户端 ID 与密钥运行时从本机 Antigravity IDE 宿主动态读取）
export const UNIFIED_OAUTH_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
const GOOGLE_CLIENT_ID_RE = /^\d{10,15}-[a-z0-9]{10,80}\.apps\.googleusercontent\.com$/i;
const OAUTH_PAIR_IN_JS_RE = /["'](\d{10,15}-[a-z0-9]{10,80}\.apps\.googleusercontent\.com)["']\s*[,:=]\s*(?:[A-Za-z0-9_$]+\s*=\s*)?["'](GOCSPX-[A-Za-z0-9_-]{16,80})["']/g;

export class UnifiedClientMissingError extends Error {
  constructor() {
    super('Unified OAuth client not found in local Antigravity IDE installation');
    this.name = 'UnifiedClientMissingError';
  }
}

export interface ResolvedUnifiedOAuthClient {
  clientId: string;
  clientSecret: string;
  source: 'env' | 'host';
}

let _hostAppRoot = '';
let _unifiedClientCache: { resolved: ResolvedUnifiedOAuthClient | null; probedWithAppRoot: string } | null = null;

export function registerHostAppRoot(appRoot?: string): void {
  const clean = typeof appRoot === 'string' ? appRoot.trim() : '';
  if (!clean || clean === _hostAppRoot) return;
  _hostAppRoot = clean;
  if (_unifiedClientCache && !_unifiedClientCache.resolved) _unifiedClientCache = null;
}

export function resetUnifiedOAuthClientCacheForTest(): void {
  _unifiedClientCache = null;
}

/** 从 Antigravity IDE 的 out/main.js 源码中提取非旧版 1071 的官方 Unified/GCP OAuth 客户端对 */
export function extractUnifiedOAuthClientFromJsText(text: string): { clientId: string; clientSecret: string } | null {
  if (!text || typeof text !== 'string') return null;
  const markerIdx = text.indexOf('cloudCode/common/oauthClient.js');
  const slice = markerIdx >= 0 ? text.slice(markerIdx, markerIdx + 2400) : text;
  OAUTH_PAIR_IN_JS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = OAUTH_PAIR_IN_JS_RE.exec(slice)) !== null) {
    const clientId = m[1], clientSecret = m[2];
    if (clientId && clientSecret && clientId !== OAUTH_CLIENT_ID) {
      return { clientId, clientSecret };
    }
  }
  return null;
}

function listCandidateHostMainJsPaths(): string[] {
  const out: string[] = [];
  const add = (p?: string) => { if (p && !out.includes(p)) out.push(p); };
  if (_hostAppRoot) add(path.join(_hostAppRoot, 'out', 'main.js'));
  try {
    const exeDir = path.dirname(process.execPath);
    add(path.join(exeDir, 'resources', 'app', 'out', 'main.js'));
    add(path.resolve(exeDir, '..', 'Resources', 'app', 'out', 'main.js'));
  } catch {}
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    const progFiles = process.env.PROGRAMFILES;
    if (localAppData) {
      add(path.join(localAppData, 'Programs', 'Antigravity IDE', 'resources', 'app', 'out', 'main.js'));
      add(path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'out', 'main.js'));
    }
    if (progFiles) {
      add(path.join(progFiles, 'Antigravity IDE', 'resources', 'app', 'out', 'main.js'));
    }
  } else if (process.platform === 'darwin') {
    add('/Applications/Antigravity IDE.app/Contents/Resources/app/out/main.js');
    add('/Applications/Antigravity.app/Contents/Resources/app/out/main.js');
    add(path.join(os.homedir(), 'Applications', 'Antigravity IDE.app', 'Contents', 'Resources', 'app', 'out', 'main.js'));
  } else {
    add('/usr/share/antigravity-ide/resources/app/out/main.js');
    add('/opt/Antigravity IDE/resources/app/out/main.js');
    add('/opt/antigravity-ide/resources/app/out/main.js');
    add('/usr/share/antigravity/resources/app/out/main.js');
  }
  return out;
}

/** 运行时解析 2.40+ Unified/GCP 官方 OAuth 客户端：优先环境变量覆写，其次从本机 Antigravity IDE 宿主提取并缓存 */
export function resolveUnifiedOAuthClient(): ResolvedUnifiedOAuthClient | null {
  const envId = (process.env.KITE_UNIFIED_OAUTH_CLIENT_ID || '').trim();
  const envSecret = (process.env.KITE_UNIFIED_OAUTH_CLIENT_SECRET || '').trim();
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret, source: 'env' };
  if (process.env.KITE_DISABLE_HOST_OAUTH_DISCOVERY === '1') return null;

  if (_unifiedClientCache && (_unifiedClientCache.resolved || _unifiedClientCache.probedWithAppRoot === _hostAppRoot)) {
    return _unifiedClientCache.resolved;
  }

  let found: ResolvedUnifiedOAuthClient | null = null;
  for (const filePath of listCandidateHostMainJsPaths()) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const text = fs.readFileSync(filePath, 'utf8');
      const extracted = extractUnifiedOAuthClientFromJsText(text);
      if (extracted) {
        found = { ...extracted, source: 'host' };
        break;
      }
    } catch { /* try next candidate */ }
  }
  _unifiedClientCache = { resolved: found, probedWithAppRoot: _hostAppRoot };
  return found;
}

export const OAUTH_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/aicode',
];
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const OAUTH_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

export const BUILTIN_PERSONAL_CLIENT_KEY: OAuthClientKey = 'antigravity_personal';
export const BUILTIN_UNIFIED_CLIENT_KEY: OAuthClientKey = 'antigravity_unified';
export const BUILTIN_GCP_CLIENT_KEY: OAuthClientKey = 'antigravity_gcp';

const DEFAULT_REFRESH_TIMEOUT_MS = 10_000;
const DEFAULT_REFRESH_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS = [250, 600];

export interface OAuthClientCredentials {
  key: OAuthClientKey;
  clientId: string;
  clientSecret: string;
  isUnified: boolean;
  isGcpTos: boolean;
}

export type RefreshTokenErrorKind = 'missing_token' | 'invalid_grant' | 'auth_rejected' | 'http_error' | 'invalid_response' | 'network';
export interface RefreshTokenSuccess {
  ok: true;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresIn?: number;
  oauthClientKey?: OAuthClientKey;
  attempts: number;
  usedFetchFallback?: boolean;
}
export interface RefreshTokenFailure {
  ok: false;
  kind: RefreshTokenErrorKind;
  status?: number;
  oauthError?: string;
  oauthErrorDescription?: string;
  code?: string;
  detail: string;
  attempts: number;
}
export type RefreshTokenOutcome = RefreshTokenSuccess | RefreshTokenFailure;
export interface RefreshTokenOptions {
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelaysMs?: number[];
  tokenUrl?: string;
  clientKey?: OAuthClientKey;
  isGcpTos?: boolean;
  sleep?: (ms: number) => Promise<void>;
  fetchFn?: typeof globalThis.fetch | null;
}

export const computeTokenFingerprint = (accessToken: string): string =>
  crypto.createHash('sha256').update(accessToken).digest('hex').slice(0, 16);

export function normalizeOAuthClientKey(raw?: unknown, isGcpTos?: boolean): OAuthClientKey | undefined {
  if (typeof raw !== 'string') return isGcpTos === true ? BUILTIN_GCP_CLIENT_KEY : undefined;
  const k = raw.trim().toLowerCase();
  if (!k) return isGcpTos === true ? BUILTIN_GCP_CLIENT_KEY : undefined;
  if (k === 'antigravity_gcp' || k === 'gcp' || k.includes('gcp') || k.includes('vertex')) return BUILTIN_GCP_CLIENT_KEY;
  if (k === 'antigravity_unified' || k === 'unified' || k.includes('unified')) return BUILTIN_UNIFIED_CLIENT_KEY;
  if (k === 'antigravity_personal' || k === 'antigravity_enterprise' || k === 'antigravity' || k === 'personal' || k === 'standard') {
    return BUILTIN_PERSONAL_CLIENT_KEY;
  }
  return undefined;
}

export const isUnifiedClientKey = (key?: OAuthClientKey): boolean =>
  key === BUILTIN_UNIFIED_CLIENT_KEY || key === BUILTIN_GCP_CLIENT_KEY;

export const isGcpEnterpriseAccount = (account: Pick<StoredAccount, 'oauthClientKey' | 'isGcpTos'>): boolean =>
  account.oauthClientKey === BUILTIN_GCP_CLIENT_KEY || (account.isGcpTos === true && account.oauthClientKey !== BUILTIN_PERSONAL_CLIENT_KEY);

export function channelChoiceToClientKey(choice?: unknown): OAuthClientKey {
  if (choice === 'personal' || choice === BUILTIN_PERSONAL_CLIENT_KEY) return BUILTIN_PERSONAL_CLIENT_KEY;
  if (choice === 'gcp' || choice === BUILTIN_GCP_CLIENT_KEY) return BUILTIN_GCP_CLIENT_KEY;
  return BUILTIN_UNIFIED_CLIENT_KEY;
}

export function clientKeyToChannelChoice(key?: OAuthClientKey): OAuthChannelChoice {
  if (key === BUILTIN_PERSONAL_CLIENT_KEY) return 'personal';
  if (key === BUILTIN_GCP_CLIENT_KEY) return 'gcp';
  return 'unified';
}

export function getOAuthClientCredentials(key: OAuthClientKey): OAuthClientCredentials {
  if (key === BUILTIN_GCP_CLIENT_KEY || key === BUILTIN_UNIFIED_CLIENT_KEY) {
    const unified = resolveUnifiedOAuthClient();
    if (!unified) throw new UnifiedClientMissingError();
    return {
      key,
      clientId: unified.clientId,
      clientSecret: unified.clientSecret,
      isUnified: true,
      isGcpTos: key === BUILTIN_GCP_CLIENT_KEY,
    };
  }
  return { key: BUILTIN_PERSONAL_CLIENT_KEY, clientId: OAUTH_CLIENT_ID, clientSecret: OAUTH_CLIENT_SECRET, isUnified: false, isGcpTos: false };
}

export function inferOAuthClientKeyFromIdToken(idToken?: string, isGcpTos?: boolean): OAuthClientKey | undefined {
  if (!idToken || typeof idToken !== 'string') return undefined;
  const parts = idToken.split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    const azp = typeof payload.azp === 'string' ? payload.azp.trim() : (typeof payload.aud === 'string' ? payload.aud.trim() : '');
    if (!azp) return undefined;
    if (azp === OAUTH_CLIENT_ID) return BUILTIN_PERSONAL_CLIENT_KEY;
    const unified = resolveUnifiedOAuthClient();
    if ((unified && azp === unified.clientId) || GOOGLE_CLIENT_ID_RE.test(azp)) {
      return isGcpTos === true ? BUILTIN_GCP_CLIENT_KEY : BUILTIN_UNIFIED_CLIENT_KEY;
    }
  } catch { /* ignore malformed jwt */ }
  return undefined;
}

export function resolveAccountPrimaryClientKey(account: Pick<StoredAccount, 'oauthClientKey' | 'isGcpTos' | 'idToken'>): OAuthClientKey | undefined {
  return normalizeOAuthClientKey(account.oauthClientKey, account.isGcpTos)
    || inferOAuthClientKeyFromIdToken(account.idToken, account.isGcpTos);
}

export function getAccountChannelBadge(account: Pick<StoredAccount, 'oauthClientKey' | 'isGcpTos' | 'idToken' | 'channelTokens'>): 'dual' | 'unified' | 'gcp' | 'personal' {
  const primary = resolveAccountPrimaryClientKey(account) || BUILTIN_PERSONAL_CLIENT_KEY;
  const map = account.channelTokens;
  const hasPersonal = primary === BUILTIN_PERSONAL_CLIENT_KEY || Boolean(map?.antigravity_personal?.refreshToken);
  const hasUnified = primary === BUILTIN_UNIFIED_CLIENT_KEY || Boolean(map?.antigravity_unified?.refreshToken);
  const hasGcp = primary === BUILTIN_GCP_CLIENT_KEY || Boolean(map?.antigravity_gcp?.refreshToken);
  if (hasPersonal && (hasUnified || hasGcp)) return 'dual';
  if (hasGcp && !hasUnified) return 'gcp';
  if (hasUnified) return 'unified';
  return 'personal';
}

export interface ResolvedChannelSlot {
  clientKey: OAuthClientKey;
  accessToken: string;
  refreshToken: string;
  expiresAt?: string;
  idToken?: string;
  isGcpTos: boolean;
  verifiedAtHash?: string;
  verifiedAt?: number;
  fromChannelMap: boolean;
}

/** 按目标凭据槽位挑选最匹配的通道凭据（unified 优先 884，legacy 优先 1071，缺省回退主通道） */
export function resolveAccountChannelSlot(account: StoredAccount, prefer: 'unified' | 'legacy' | 'primary'): ResolvedChannelSlot | null {
  const primaryKey = resolveAccountPrimaryClientKey(account) || BUILTIN_PERSONAL_CLIENT_KEY;
  const primarySlot: ResolvedChannelSlot | null = account.refreshToken
    ? {
      clientKey: primaryKey,
      accessToken: account.accessToken || '',
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt,
      idToken: account.idToken,
      isGcpTos: account.isGcpTos === true || primaryKey === BUILTIN_GCP_CLIENT_KEY,
      verifiedAtHash: account.verifiedAtHash,
      verifiedAt: account.verifiedAt,
      fromChannelMap: false,
    }
    : null;

  const fromMap = (key: OAuthClientKey): ResolvedChannelSlot | null => {
    const ch: StoredChannelToken | undefined = account.channelTokens?.[key];
    if (!ch?.refreshToken) return null;
    return {
      clientKey: key,
      accessToken: ch.accessToken || '',
      refreshToken: ch.refreshToken,
      expiresAt: ch.expiresAt,
      idToken: ch.idToken,
      isGcpTos: ch.isGcpTos === true || key === BUILTIN_GCP_CLIENT_KEY,
      verifiedAtHash: ch.verifiedAtHash,
      verifiedAt: ch.verifiedAt,
      fromChannelMap: true,
    };
  };

  if (prefer === 'unified') {
    if (primarySlot && isUnifiedClientKey(primarySlot.clientKey)) return primarySlot;
    return fromMap(BUILTIN_UNIFIED_CLIENT_KEY) || fromMap(BUILTIN_GCP_CLIENT_KEY) || primarySlot;
  }
  if (prefer === 'legacy') {
    if (primarySlot && primarySlot.clientKey === BUILTIN_PERSONAL_CLIENT_KEY) return primarySlot;
    return fromMap(BUILTIN_PERSONAL_CLIENT_KEY) || primarySlot;
  }
  return primarySlot || fromMap(BUILTIN_UNIFIED_CLIENT_KEY) || fromMap(BUILTIN_GCP_CLIENT_KEY) || fromMap(BUILTIN_PERSONAL_CLIENT_KEY);
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isRetryableHttpStatus = (s: number) => s === 408 || s === 429 || (s >= 500 && s <= 599);

function isClientMismatchFailure(outcome: RefreshTokenFailure): boolean {
  const err = (outcome.oauthError || '').toLowerCase();
  const detail = (outcome.detail || '').toLowerCase();
  return err === 'unauthorized_client'
    || err === 'invalid_client'
    || detail.includes('unauthorized_client')
    || detail.includes('invalid_client');
}

function buildCandidateClients(opts: RefreshTokenOptions): { clients: OAuthClientCredentials[]; missingUnified: boolean } {
  const preferred = normalizeOAuthClientKey(opts.clientKey, opts.isGcpTos);
  const unifiedKey: OAuthClientKey = preferred === BUILTIN_GCP_CLIENT_KEY || opts.isGcpTos === true
    ? BUILTIN_GCP_CLIENT_KEY
    : BUILTIN_UNIFIED_CLIENT_KEY;
  const unified = resolveUnifiedOAuthClient();
  const personalCreds = getOAuthClientCredentials(BUILTIN_PERSONAL_CLIENT_KEY);
  const unifiedCreds: OAuthClientCredentials | null = unified
    ? { key: unifiedKey, clientId: unified.clientId, clientSecret: unified.clientSecret, isUnified: true, isGcpTos: unifiedKey === BUILTIN_GCP_CLIENT_KEY }
    : null;

  if (preferred && isUnifiedClientKey(preferred)) {
    if (!unifiedCreds) return { clients: [], missingUnified: true };
    return { clients: [unifiedCreds, personalCreds], missingUnified: false };
  }
  return { clients: unifiedCreds ? [personalCreds, unifiedCreds] : [personalCreds], missingUnified: false };
}

function extractOAuthError(body: string): { error?: string; description?: string } {
  const trimmed = String(body || '').trim();
  if (!trimmed) return {};
  try {
    const p = JSON.parse(trimmed) as Record<string, unknown>;
    return {
      error: typeof p.error === 'string' && p.error.trim() ? p.error.trim().slice(0, 80) : undefined,
      description: typeof p.error_description === 'string' && p.error_description.trim() ? p.error_description.trim().slice(0, 180) : undefined,
    };
  } catch { return {}; }
}

function describeNetworkError(err: unknown): { code?: string; detail: string } {
  if (!(err instanceof Error)) return { detail: String(err || 'Unknown network error').slice(0, 200) };
  const e = err as Error & { code?: unknown; cause?: { code?: unknown; message?: unknown } };
  const directCode = typeof e.code === 'string' && e.code ? e.code : undefined;
  const causeCode = typeof e.cause?.code === 'string' && e.cause.code ? e.cause.code : undefined;
  const causeMsg = typeof e.cause?.message === 'string' && e.cause.message ? e.cause.message : undefined;
  const code = directCode || causeCode;
  let detail = err.message || 'Unknown network error';
  if (causeMsg && !detail.includes(causeMsg)) detail = `${detail} (${causeCode ? `${causeCode}: ` : ''}${causeMsg})`;
  else if (code && !detail.includes(code)) detail = `${code}: ${detail}`;
  return { code, detail: detail.slice(0, 220) };
}

function parseTokenHttpResponse(
  status: number,
  body: string,
  attempts: number,
  clientKey: OAuthClientKey,
  usedFetchFallback = false,
): { outcome: RefreshTokenOutcome; retryable: boolean } {
  if (status === 200) {
    try {
      const json = JSON.parse(body) as Record<string, unknown>;
      if (typeof json.access_token === 'string' && json.access_token) {
        return {
          outcome: {
            ok: true,
            accessToken: json.access_token,
            attempts,
            oauthClientKey: clientKey,
            refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : undefined,
            idToken: typeof json.id_token === 'string' && json.id_token ? json.id_token : undefined,
            expiresIn: typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : undefined,
            ...(usedFetchFallback ? { usedFetchFallback: true } : {}),
          },
          retryable: false,
        };
      }
      return { outcome: { ok: false, kind: 'invalid_response', status, detail: 'HTTP 200 response missing access_token', attempts }, retryable: false };
    } catch (err) {
      return { outcome: { ok: false, kind: 'invalid_response', status, detail: `Invalid JSON response: ${err instanceof Error ? err.message : String(err)}`.slice(0, 180), attempts }, retryable: false };
    }
  }
  const { error: oauthError, description: oauthErrorDescription } = extractOAuthError(body);
  const kind: RefreshTokenErrorKind = oauthError === 'invalid_grant' ? 'invalid_grant'
    : (status === 400 || status === 401 || status === 403) ? 'auth_rejected' : 'http_error';
  const detail = `HTTP ${status}${oauthError ? ' ' + oauthError : ''}${oauthErrorDescription ? ': ' + oauthErrorDescription : ''}`;
  return { outcome: { ok: false, kind, status, oauthError, oauthErrorDescription, detail, attempts }, retryable: isRetryableHttpStatus(status) };
}

async function refreshWithSingleClient(
  cleanToken: string,
  client: OAuthClientCredentials,
  opts: {
    timeoutMs: number;
    maxAttempts: number;
    retryDelaysMs: number[];
    tokenUrl: string;
    sleep: (ms: number) => Promise<void>;
    fetchFn?: typeof globalThis.fetch;
  },
): Promise<RefreshTokenOutcome> {
  const body = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: cleanToken,
    grant_type: 'refresh_token',
  }).toString();

  let lastFailure: RefreshTokenFailure = { ok: false, kind: 'network', detail: 'Token refresh did not execute', attempts: 0 };
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    const t0 = Date.now();
    try {
      const res = await httpRequest(opts.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        timeoutMs: opts.timeoutMs,
        freshConnection: attempt > 1,
      });
      const elapsedMs = Date.now() - t0;
      const { outcome, retryable } = parseTokenHttpResponse(res.status, res.body, attempt, client.key, false);
      if (outcome.ok) return outcome;
      lastFailure = outcome;
      if (retryable && attempt < opts.maxAttempts) {
        logWarn('googleOAuth.refresh.retry', { clientKey: client.key, attempt, maxAttempts: opts.maxAttempts, kind: outcome.kind, status: outcome.status, oauthError: outcome.oauthError, detail: outcome.detail, elapsedMs });
        await opts.sleep(opts.retryDelaysMs[attempt - 1] ?? 600);
        continue;
      }
      return outcome;
    } catch (err) {
      const elapsedMs = Date.now() - t0;
      const { code, detail } = describeNetworkError(err);
      lastFailure = { ok: false, kind: 'network', code, detail, attempts: attempt };
      if (attempt < opts.maxAttempts) {
        logWarn('googleOAuth.refresh.retry', { clientKey: client.key, attempt, maxAttempts: opts.maxAttempts, kind: 'network', code, detail, elapsedMs });
        await opts.sleep(opts.retryDelaysMs[attempt - 1] ?? 600);
      }
    }
  }

  if (lastFailure.kind === 'network' && opts.fetchFn) {
    const t0 = Date.now(), fallbackAttempt = lastFailure.attempts + 1;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const fetchTask = (async () => {
        const res = await opts.fetchFn!(opts.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: controller.signal });
        return { status: res.status, text: await res.text() };
      })();
      const timeoutTask = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          const err = new Error(`Fetch fallback timeout after ${opts.timeoutMs}ms`) as NodeJS.ErrnoException;
          err.code = 'ETIMEDOUT';
          reject(err);
        }, opts.timeoutMs);
      });
      const { status, text } = await Promise.race([fetchTask, timeoutTask]);
      const { outcome } = parseTokenHttpResponse(status, text, fallbackAttempt, client.key, true);
      if (outcome.ok) { logWarn('googleOAuth.refresh.fetchFallbackOk', { clientKey: client.key, attempts: fallbackAttempt, elapsedMs: Date.now() - t0 }); return outcome; }
      lastFailure = outcome;
    } catch (err) {
      const { code, detail } = describeNetworkError(err);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      lastFailure = {
        ok: false,
        kind: 'network',
        code: isAbort ? (lastFailure.code || 'ETIMEDOUT') : (code || lastFailure.code),
        detail: isAbort && lastFailure.detail ? lastFailure.detail : (detail || lastFailure.detail),
        attempts: fallbackAttempt,
      };
    } finally { if (timer) clearTimeout(timer); }
  }
  return lastFailure;
}

export async function refreshGoogleAccessTokenDetailed(refreshToken: string, opts: RefreshTokenOptions = {}): Promise<RefreshTokenOutcome> {
  const cleanToken = String(refreshToken || '').trim();
  if (!cleanToken) return { ok: false, kind: 'missing_token', detail: 'Missing refresh_token', attempts: 0 };
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_REFRESH_TIMEOUT_MS;
  const maxAttempts = typeof opts.maxAttempts === 'number' && opts.maxAttempts >= 1 ? Math.floor(opts.maxAttempts) : DEFAULT_REFRESH_MAX_ATTEMPTS;
  const retryDelaysMs = Array.isArray(opts.retryDelaysMs) ? opts.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
  const tokenUrl = opts.tokenUrl || OAUTH_TOKEN_URL;
  const sleep = opts.sleep || defaultSleep;
  const fetchFn = opts.fetchFn === null ? undefined : (opts.fetchFn ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined));
  const { clients: candidates, missingUnified } = buildCandidateClients(opts);
  if (missingUnified || candidates.length === 0) {
    return {
      ok: false,
      kind: 'auth_rejected',
      detail: 'Unified OAuth client not found in local Antigravity IDE installation',
      attempts: 0,
    };
  }

  let totalAttempts = 0;
  let lastFailure: RefreshTokenFailure = { ok: false, kind: 'network', detail: 'Token refresh did not execute', attempts: 0 };

  for (let i = 0; i < candidates.length; i++) {
    const client = candidates[i];
    const outcome = await refreshWithSingleClient(cleanToken, client, { timeoutMs, maxAttempts, retryDelaysMs, tokenUrl, sleep, fetchFn });
    totalAttempts += outcome.attempts;
    if (outcome.ok) {
      if (i > 0) logWarn('googleOAuth.refresh.clientFallbackOk', { resolvedClientKey: client.key, totalAttempts });
      return { ...outcome, attempts: totalAttempts };
    }
    lastFailure = { ...outcome, attempts: totalAttempts };
    // 仅客户端不匹配（unauthorized_client / invalid_client）才尝试另一组官方客户端，invalid_grant 与网络失败立即中止
    if (i + 1 < candidates.length && isClientMismatchFailure(outcome)) {
      logWarn('googleOAuth.refresh.clientMismatch', { failedClientKey: client.key, nextClientKey: candidates[i + 1].key, oauthError: outcome.oauthError, status: outcome.status });
      continue;
    }
    break;
  }

  logWarn('googleOAuth.refresh.fail', {
    attempts: lastFailure.attempts,
    kind: lastFailure.kind,
    status: lastFailure.status,
    oauthError: lastFailure.oauthError,
    code: lastFailure.code,
    detail: lastFailure.detail,
  });
  return lastFailure;
}

export async function refreshGoogleAccessToken(
  refreshToken: string,
  timeoutOrOpts: number | RefreshTokenOptions = DEFAULT_REFRESH_TIMEOUT_MS,
): Promise<{ accessToken: string; refreshToken?: string; idToken?: string; expiresIn?: number; oauthClientKey?: OAuthClientKey } | null> {
  const opts: RefreshTokenOptions = typeof timeoutOrOpts === 'number' ? { timeoutMs: timeoutOrOpts } : (timeoutOrOpts || {});
  const res = await refreshGoogleAccessTokenDetailed(refreshToken, opts);
  return res.ok ? { accessToken: res.accessToken, refreshToken: res.refreshToken, idToken: res.idToken, expiresIn: res.expiresIn, oauthClientKey: res.oauthClientKey } : null;
}
Object.defineProperty(refreshGoogleAccessToken, '__kiteNative', { value: true });

export async function fetchGoogleUserInfo(accessToken: string, timeoutMs = 8_000): Promise<{ email?: string; name?: string } | null> {
  if (!accessToken) return null;
  try {
    const res = await httpRequest(OAUTH_USERINFO_URL, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }, timeoutMs });
    if (res.status !== 200) { logWarn('googleOAuth.userInfo.fail', { status: res.status }); return null; }
    const json = JSON.parse(res.body) as Record<string, unknown>;
    return {
      email: typeof json.email === 'string' && json.email ? json.email : undefined,
      name: typeof json.name === 'string' && json.name ? json.name : undefined,
    };
  } catch (err) {
    logWarn('googleOAuth.userInfo.fail', describeNetworkError(err));
    return null;
  }
}
