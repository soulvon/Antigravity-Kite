/** 无感换号服务：通过 Antigravity IDE 内部 API 直接切换账号 */
import * as vscode from 'vscode';
import { StoredAccount } from './types';
import { computeTokenFingerprint, refreshGoogleAccessTokenDetailed } from './googleOAuth';
import * as accountStore from './accountStore';
import { createUserStatusPayloadBase64 } from './ideStateDb';
import { t } from './i18n';
import { logInfo, logWarn } from './logger';

const SEAMLESS_TIMEOUT_MS = 8000;
const VERIFIED_TOKEN_MIN_REMAINING_MS = 15 * 60 * 1000;
const VERIFIED_TOKEN_MAX_AGE_MS = 45 * 60 * 1000;

interface OAuthTokenInfoPayload { accessToken: string; refreshToken: string; expiryDateSeconds: number; tokenType: string; isGcpTos: boolean; }
interface OAuthPreferencesApi {
  getOAuthTokenInfo?(): Promise<OAuthTokenInfoPayload | null>;
  setOAuthTokenInfo(tokenInfo: OAuthTokenInfoPayload | null): Promise<void>;
}
interface AntigravityVsCodeApi {
  antigravityUnifiedStateSync?: { OAuthPreferences?: OAuthPreferencesApi; pushUpdate?: (u: unknown) => Promise<void>; getUserStatus?: () => Promise<string> };
  antigravityAuth?: OAuthPreferencesApi;
}

export interface SwitchToken { accessToken: string; refreshToken?: string; expiryDateSeconds?: number; isGcpTos?: boolean; idToken?: string; }
export interface SwitchResult { success: boolean; email?: string; message?: string; token?: SwitchToken; }
interface PreparedSwitchToken { accessToken: string; refreshToken: string; expiryDateSeconds: number; refreshed: boolean; idToken?: string; }

function getTokenApi(): OAuthPreferencesApi | null {
  const api = vscode as unknown as AntigravityVsCodeApi;
  const unified = api.antigravityUnifiedStateSync?.OAuthPreferences;
  if (unified && typeof unified.setOAuthTokenInfo === 'function') return unified;
  const legacy = api.antigravityAuth;
  return legacy && typeof legacy.setOAuthTokenInfo === 'function' ? legacy : null;
}

export const isSeamlessSwitchAvailable = (): boolean => getTokenApi() !== null;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stage: string): Promise<T> {
  let tid: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, rej) => { tid = setTimeout(() => rej(new Error(t('ssTimeout', stage))), timeoutMs); }),
    ]);
  } finally { if (tid) clearTimeout(tid); }
}

const parseExpiryMs = (expiresAt?: string): number | null => {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  return Number.isNaN(ms) ? null : ms;
};

export function canReuseVerifiedSwitchToken(account: StoredAccount, nowMs = Date.now()): boolean {
  if (!account.accessToken || !account.refreshToken || !account.verifiedAtHash || !account.verifiedAt) return false;
  const health = account.health?.status;
  if (health === 'auth_invalid' || health === 'banned') return false;
  if (computeTokenFingerprint(account.accessToken) !== account.verifiedAtHash) return false;
  if (nowMs - account.verifiedAt >= VERIFIED_TOKEN_MAX_AGE_MS || nowMs < account.verifiedAt) return false;
  const expiryMs = parseExpiryMs(account.expiresAt);
  return Boolean(expiryMs && expiryMs - nowMs > VERIFIED_TOKEN_MIN_REMAINING_MS);
}

export async function prepareSwitchToken(account: StoredAccount): Promise<{ ok: true; token: PreparedSwitchToken } | { ok: false; message: string }> {
  if (!account.refreshToken) return { ok: false, message: t('errNoRefreshToken') };
  if (canReuseVerifiedSwitchToken(account)) {
    return {
      ok: true,
      token: {
        accessToken: account.accessToken, refreshToken: account.refreshToken,
        expiryDateSeconds: Math.floor(parseExpiryMs(account.expiresAt)! / 1000), refreshed: false, idToken: account.idToken,
      },
    };
  }
  const beforeAt = account.accessToken || '';
  let refreshRes: Awaited<ReturnType<typeof refreshGoogleAccessTokenDetailed>>;
  try { refreshRes = await refreshGoogleAccessTokenDetailed(account.refreshToken); }
  catch (error) { return { ok: false, message: t('errTokenRefreshFailed', error instanceof Error ? error.message : String(error)) }; }

  if (!refreshRes.ok) {
    if (refreshRes.kind === 'invalid_grant') {
      const reason = refreshRes.oauthErrorDescription
        ? `${refreshRes.oauthError || 'invalid_grant'}: ${refreshRes.oauthErrorDescription}`
        : (refreshRes.oauthError || refreshRes.detail);
      return { ok: false, message: t('errTokenRefreshInvalidGrant', reason) };
    }
    if (refreshRes.kind === 'auth_rejected') return { ok: false, message: t('errTokenRefreshAuthRejected', refreshRes.detail) };
    return { ok: false, message: t('errTokenRefreshNetworkDetail', Math.max(1, refreshRes.attempts), refreshRes.detail) };
  }

  const now = Date.now();
  const expiresSec = typeof refreshRes.expiresIn === 'number' && Number.isFinite(refreshRes.expiresIn) && refreshRes.expiresIn > 0 ? refreshRes.expiresIn : 3600;
  const newExpiryMs = now + expiresSec * 1000;
  const newExpiry = new Date(newExpiryMs).toISOString();
  const updates: Partial<StoredAccount> = {
    accessToken: refreshRes.accessToken, expiresAt: newExpiry,
    verifiedAtHash: computeTokenFingerprint(refreshRes.accessToken), verifiedAt: now,
    ...(refreshRes.idToken ? { idToken: refreshRes.idToken } : {}),
  };
  if (!accountStore.update(account.email, updates)) logWarn('seamless.accountUpdate.fail', { email: account.email });

  const latest = accountStore.getByEmail(account.email) || account;
  return {
    ok: true,
    token: {
      accessToken: refreshRes.accessToken, refreshToken: account.refreshToken,
      expiryDateSeconds: Math.floor(newExpiryMs / 1000),
      refreshed: refreshRes.accessToken !== beforeAt,
      idToken: refreshRes.idToken || latest.idToken || account.idToken,
    },
  };
}

export async function seamlessSwitch(account: StoredAccount, preparedExternal?: PreparedSwitchToken): Promise<SwitchResult> {
  const api = vscode as unknown as AntigravityVsCodeApi;
  const hasUnified = !!(api.antigravityUnifiedStateSync?.OAuthPreferences), hasLegacy = !!(api.antigravityAuth);
  const tokenApi = getTokenApi();
  if (!tokenApi) {
    logWarn('seamless.noTokenApi', { hasUnified, legacy: hasLegacy });
    return { success: false, email: account.email, message: t('ssUnavailable', String(hasUnified), String(hasLegacy)) };
  }
  const prepared = preparedExternal ? { ok: true as const, token: preparedExternal } : await prepareSwitchToken(account);
  if (!prepared.ok) return { success: false, email: account.email, message: prepared.message };

  const tok = prepared.token;
  try {
    const setStart = Date.now();
    await withTimeout(Promise.resolve(tokenApi.setOAuthTokenInfo({
      accessToken: tok.accessToken, refreshToken: tok.refreshToken, expiryDateSeconds: tok.expiryDateSeconds, tokenType: 'Bearer', isGcpTos: false,
    })), SEAMLESS_TIMEOUT_MS, 'setOAuthTokenInfo');
    const setTokenMs = Date.now() - setStart;

    let readbackMs = -1;
    if (typeof tokenApi.getOAuthTokenInfo === 'function') {
      try {
        const rs = Date.now();
        const applied = await withTimeout(Promise.resolve(tokenApi.getOAuthTokenInfo()), SEAMLESS_TIMEOUT_MS, 'getOAuthTokenInfo');
        readbackMs = Date.now() - rs;
        if (applied && applied.accessToken !== tok.accessToken) return { success: false, email: account.email, message: t('errSwitchReadback') };
      } catch (e) { logWarn('seamless.readback.fail', { error: e instanceof Error ? e.message : String(e) }); }
    }
    logInfo('seamless.setToken', { setTokenMs, readbackMs, reusedPrepared: !!preparedExternal });
    return {
      success: true, email: account.email, message: t('switchSuccessMsg'),
      token: { accessToken: tok.accessToken, refreshToken: tok.refreshToken, expiryDateSeconds: tok.expiryDateSeconds, isGcpTos: false, idToken: tok.idToken },
    };
  } catch (error) {
    return { success: false, email: account.email, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function pushLiveIdentityUpdate(email: string): Promise<{ ok: boolean; error?: string }> {
  const uss = (vscode as unknown as AntigravityVsCodeApi).antigravityUnifiedStateSync;
  if (!uss || typeof uss.pushUpdate !== 'function') return { ok: false, error: t('errNoPushUpdate') };
  try {
    await withTimeout(Promise.resolve(uss.pushUpdate({
      topicName: 'uss-userStatus',
      appliedUpdate: { key: 'userStatusSentinelKey', newRow: { value: createUserStatusPayloadBase64(email), eTag: 0 } },
    })), 3000, 'pushUpdate');
  } catch (e) { return { ok: false, error: t('ssPushFailed', e instanceof Error ? e.message : String(e)) }; }

  if (typeof uss.getUserStatus === 'function') {
    let current = '';
    try {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 50));
        current = (await withTimeout(Promise.resolve(uss.getUserStatus()), 1500, 'getUserStatus')) || '';
        if (current === email) break;
      }
    } catch (e) { return { ok: false, error: t('ssReadbackFailed', e instanceof Error ? e.message : String(e)) }; }
    logInfo('seamless.identityReadback', { expect: email, actual: current });
    if (current && current !== email) return { ok: false, error: t('ssReadbackMismatch', email, current) };
  }
  return { ok: true };
}
