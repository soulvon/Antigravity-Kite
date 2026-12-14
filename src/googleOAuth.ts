/** Google OAuth 公共常量与轻量认证原语（零 vscode 依赖） */
import * as crypto from 'crypto';
import { httpRequest } from './httpClient';
import { logWarn } from './logger';

export const OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
export const OAUTH_CLIENT_SECRET = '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';
export const OAUTH_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const OAUTH_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

const DEFAULT_REFRESH_TIMEOUT_MS = 10_000;
const DEFAULT_REFRESH_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS = [250, 600];

export type RefreshTokenErrorKind = 'missing_token' | 'invalid_grant' | 'auth_rejected' | 'http_error' | 'invalid_response' | 'network';
export interface RefreshTokenSuccess {
  ok: true; accessToken: string; idToken?: string; expiresIn?: number; attempts: number; usedFetchFallback?: boolean;
}
export interface RefreshTokenFailure {
  ok: false; kind: RefreshTokenErrorKind; status?: number; oauthError?: string; oauthErrorDescription?: string; code?: string; detail: string; attempts: number;
}
export type RefreshTokenOutcome = RefreshTokenSuccess | RefreshTokenFailure;
export interface RefreshTokenOptions {
  timeoutMs?: number; maxAttempts?: number; retryDelaysMs?: number[]; tokenUrl?: string;
  sleep?: (ms: number) => Promise<void>; fetchFn?: typeof globalThis.fetch | null;
}

export const computeTokenFingerprint = (accessToken: string): string =>
  crypto.createHash('sha256').update(accessToken).digest('hex').slice(0, 16);

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isRetryableHttpStatus = (s: number) => s === 408 || s === 429 || (s >= 500 && s <= 599);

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
  status: number, body: string, attempts: number, usedFetchFallback = false,
): { outcome: RefreshTokenOutcome; retryable: boolean } {
  if (status === 200) {
    try {
      const json = JSON.parse(body) as Record<string, unknown>;
      if (typeof json.access_token === 'string' && json.access_token) {
        return {
          outcome: {
            ok: true, accessToken: json.access_token, attempts,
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

export async function refreshGoogleAccessTokenDetailed(refreshToken: string, opts: RefreshTokenOptions = {}): Promise<RefreshTokenOutcome> {
  const cleanToken = String(refreshToken || '').trim();
  if (!cleanToken) return { ok: false, kind: 'missing_token', detail: 'Missing refresh_token', attempts: 0 };
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_REFRESH_TIMEOUT_MS;
  const maxAttempts = typeof opts.maxAttempts === 'number' && opts.maxAttempts >= 1 ? Math.floor(opts.maxAttempts) : DEFAULT_REFRESH_MAX_ATTEMPTS;
  const retryDelaysMs = Array.isArray(opts.retryDelaysMs) ? opts.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
  const tokenUrl = opts.tokenUrl || OAUTH_TOKEN_URL;
  const sleep = opts.sleep || defaultSleep;
  const body = new URLSearchParams({ client_id: OAUTH_CLIENT_ID, client_secret: OAUTH_CLIENT_SECRET, refresh_token: cleanToken, grant_type: 'refresh_token' }).toString();

  let lastFailure: RefreshTokenFailure = { ok: false, kind: 'network', detail: 'Token refresh did not execute', attempts: 0 };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const t0 = Date.now();
    try {
      const res = await httpRequest(tokenUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body, timeoutMs, freshConnection: attempt > 1,
      });
      const elapsedMs = Date.now() - t0;
      const { outcome, retryable } = parseTokenHttpResponse(res.status, res.body, attempt, false);
      if (outcome.ok) return outcome;
      lastFailure = outcome;
      if (retryable && attempt < maxAttempts) {
        logWarn('googleOAuth.refresh.retry', { attempt, maxAttempts, kind: outcome.kind, status: outcome.status, oauthError: outcome.oauthError, detail: outcome.detail, elapsedMs });
        await sleep(retryDelaysMs[attempt - 1] ?? 600);
        continue;
      }
      logWarn('googleOAuth.refresh.fail', { attempts: outcome.attempts, kind: outcome.kind, status: outcome.status, oauthError: outcome.oauthError, detail: outcome.detail, elapsedMs });
      return outcome;
    } catch (err) {
      const elapsedMs = Date.now() - t0;
      const { code, detail } = describeNetworkError(err);
      lastFailure = { ok: false, kind: 'network', code, detail, attempts: attempt };
      if (attempt < maxAttempts) {
        logWarn('googleOAuth.refresh.retry', { attempt, maxAttempts, kind: 'network', code, detail, elapsedMs });
        await sleep(retryDelaysMs[attempt - 1] ?? 600);
      }
    }
  }

  const fetchFn = opts.fetchFn === null ? undefined : (opts.fetchFn ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined));
  if (lastFailure.kind === 'network' && fetchFn) {
    const t0 = Date.now(), fallbackAttempt = lastFailure.attempts + 1;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const fetchTask = (async () => {
        const res = await fetchFn(tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: controller.signal });
        return { status: res.status, text: await res.text() };
      })();
      const timeoutTask = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          const err = new Error(`Fetch fallback timeout after ${timeoutMs}ms`) as NodeJS.ErrnoException;
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timeoutMs);
      });
      const { status, text } = await Promise.race([fetchTask, timeoutTask]);
      const { outcome } = parseTokenHttpResponse(status, text, fallbackAttempt, true);
      if (outcome.ok) { logWarn('googleOAuth.refresh.fetchFallbackOk', { attempts: fallbackAttempt, elapsedMs: Date.now() - t0 }); return outcome; }
      lastFailure = outcome;
    } catch (err) {
      const { code, detail } = describeNetworkError(err);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      lastFailure = {
        ok: false, kind: 'network',
        code: isAbort ? (lastFailure.code || 'ETIMEDOUT') : (code || lastFailure.code),
        detail: isAbort && lastFailure.detail ? lastFailure.detail : (detail || lastFailure.detail),
        attempts: fallbackAttempt,
      };
    } finally { if (timer) clearTimeout(timer); }
  }

  logWarn('googleOAuth.refresh.fail', {
    attempts: lastFailure.attempts, kind: lastFailure.kind, status: lastFailure.status,
    oauthError: lastFailure.oauthError, code: lastFailure.code, detail: lastFailure.detail,
  });
  return lastFailure;
}

export async function refreshGoogleAccessToken(refreshToken: string, timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS): Promise<{ accessToken: string; idToken?: string; expiresIn?: number } | null> {
  const res = await refreshGoogleAccessTokenDetailed(refreshToken, { timeoutMs });
  return res.ok ? { accessToken: res.accessToken, idToken: res.idToken, expiresIn: res.expiresIn } : null;
}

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
