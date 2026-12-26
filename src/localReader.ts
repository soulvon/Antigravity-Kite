import * as fs from 'fs';
import { OAuthClientKey, StoredAccount } from './types';
import { t } from './i18n';
import { logWarn } from './logger';
import { getEffectiveCurrentUserDataDir } from './ideRuntime';
import { resolveIdeStateDbPaths, resolveIdeStateDbPathFromUserData, readIdeOAuthTokenFromDb, readIdeUserStatusFromDb } from './ideStateDb';
import {
  BUILTIN_GCP_CLIENT_KEY, computeTokenFingerprint, fetchGoogleUserInfo,
  inferOAuthClientKeyFromIdToken, refreshGoogleAccessToken,
} from './googleOAuth';

export function resolveLocalStateDbPath(): string {
  const effectiveUda = getEffectiveCurrentUserDataDir().trim();
  const customDb = effectiveUda ? resolveIdeStateDbPathFromUserData(effectiveUda) : '';
  if (customDb && fs.existsSync(customDb)) return customDb;
  const candidates = resolveIdeStateDbPaths();
  return candidates.find((c) => fs.existsSync(c)) || customDb || candidates[0];
}

let pendingCredential: StoredAccount | null = null;

export async function previewLocalAccount(existingEmails: string[]): Promise<{ email: string; exists: boolean; tokenExpired?: boolean }> {
  const dbPath = resolveLocalStateDbPath();
  if (!fs.existsSync(dbPath)) throw new Error(t('lrNoLocalLogin'));

  let accessToken: string | undefined, refreshToken: string | undefined, idToken: string | undefined;
  let isGcpTos: boolean | undefined, oauthClientKey: OAuthClientKey | undefined;
  let expiresAt: string | undefined, verifiedAtHash: string | undefined, verifiedAt: number | undefined;
  let tokenExpired = false, refreshSucceeded = false;

  try {
    ({ accessToken, refreshToken, idToken, isGcpTos } = readIdeOAuthTokenFromDb(dbPath));
    oauthClientKey = inferOAuthClientKeyFromIdToken(idToken, isGcpTos) || (isGcpTos ? BUILTIN_GCP_CLIENT_KEY : undefined);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === t('errSqliteUnavailable')) throw e;
    logWarn('localReader.readToken.fail', { dbPath, error: msg });
  }

  let userInfo: { email?: string; name?: string } = accessToken ? ((await fetchGoogleUserInfo(accessToken)) || {}) : {};
  if (!userInfo.email && refreshToken) {
    const refreshed = await refreshGoogleAccessToken(refreshToken, { clientKey: oauthClientKey, isGcpTos });
    if (refreshed?.accessToken) {
      refreshSucceeded = true;
      accessToken = refreshed.accessToken;
      if (refreshed.refreshToken) refreshToken = refreshed.refreshToken;
      if (refreshed.idToken) idToken = refreshed.idToken;
      if (refreshed.oauthClientKey) oauthClientKey = refreshed.oauthClientKey;
      const ttlSec = typeof refreshed.expiresIn === 'number' && refreshed.expiresIn > 0 ? refreshed.expiresIn : 3600;
      const now = Date.now();
      expiresAt = new Date(now + ttlSec * 1000).toISOString();
      verifiedAtHash = computeTokenFingerprint(accessToken);
      verifiedAt = now;
      userInfo = (await fetchGoogleUserInfo(accessToken)) || {};
    } else {
      tokenExpired = true;
    }
  }
  if (!userInfo.email) {
    try {
      const statusInfo = readIdeUserStatusFromDb(dbPath);
      if (statusInfo.email) { userInfo = statusInfo; if (!refreshSucceeded) tokenExpired = true; }
    } catch (e) { logWarn('localReader.readUserStatus.fail', { dbPath, error: e instanceof Error ? e.message : String(e) }); }
  }
  if (!userInfo.email) throw new Error(t('lrCannotGetEmail'));

  pendingCredential = {
    email: userInfo.email, accessToken: accessToken || '', refreshToken, expiresAt, idToken,
    ...(oauthClientKey ? { oauthClientKey } : {}),
    ...(isGcpTos !== undefined ? { isGcpTos } : {}),
    name: userInfo.name || userInfo.email.split('@')[0], disabled: tokenExpired, verifiedAtHash, verifiedAt,
    importMeta: { source: 'local', importedAt: new Date().toISOString() },
  };
  return { email: userInfo.email, exists: existingEmails.some((e) => e.toLowerCase() === userInfo.email!.toLowerCase()), tokenExpired };
}

export function confirmImport(): StoredAccount | null { const c = pendingCredential; pendingCredential = null; return c; }
export function cancelImport(): void { pendingCredential = null; }
