/** Google OAuth 双通道登录流程服务：支持 2.40+ Unified / 企业 GCP / 旧版个人、本机回调与手动粘贴回调或授权码 */
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as http from 'http';
import { OAuthChannelChoice, OAuthClientKey, StoredAccount } from './types';
import { t } from './i18n';
import { logWarn } from './logger';
import { httpRequest } from './httpClient';
import {
  BUILTIN_PERSONAL_CLIENT_KEY, OAUTH_SCOPES, OAUTH_TOKEN_URL, OAUTH_AUTH_URL, UNIFIED_OAUTH_SCOPE,
  UnifiedClientMissingError, channelChoiceToClientKey, clientKeyToChannelChoice, computeTokenFingerprint,
  fetchGoogleUserInfo, getOAuthClientCredentials, resolveUnifiedOAuthClient,
} from './googleOAuth';

const CALLBACK_PORT_START = 11451, CALLBACK_PORT_RANGE = 100, OAUTH_TIMEOUT_MS = 10 * 60 * 1000;
const BARE_AUTH_CODE_RE = /^4\/[A-Za-z0-9._-]{10,}$/;

export class OAuthCancelledError extends Error {
  constructor() { super(t('oauthCancelled')); this.name = 'OAuthCancelledError'; }
}
export const isOAuthCancelledError = (err: unknown): boolean =>
  err instanceof OAuthCancelledError || (err instanceof Error && err.name === 'OAuthCancelledError');

export interface ParsedOAuthCallback {
  ok: boolean; code?: string; state?: string; bareCode?: boolean; oauthError?: string;
  reason?: 'empty' | 'auth_url_not_callback' | 'oauth_error' | 'missing_code' | 'invalid_url';
}
export interface OAuthSessionOptions { openBrowser?: boolean; timeoutMs?: number; channel?: OAuthChannelChoice; }
export interface OAuthSession {
  readonly port: number; readonly redirectUri: string; readonly state: string;
  readonly channel: OAuthChannelChoice; readonly clientKey: OAuthClientKey;
  readonly authUrl: string; readonly promise: Promise<StoredAccount>;
  openInBrowser(): Promise<void>;
  submitCallbackUrl(rawInput: string): Promise<StoredAccount>;
  cancel(): void;
}

const escapeHtml = (s: string) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const statusPage = (title: string, body: string, color: string) =>
  `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#1a1a2e;color:#eee}.box{max-width:400px;padding:24px;border-radius:12px;background:#16213e;text-align:center}h1{color:${color};margin:0 0 10px;font-size:24px}p{margin:0;opacity:.85}</style></head><body><div class="box"><h1>${title}</h1><p>${body}</p></div></body></html>`;

export const failHtml = (message: string): string => statusPage(t('oauthFailTitle'), escapeHtml(message), '#ef4444');

export function parseOAuthCallbackInput(rawInput: string): ParsedOAuthCallback {
  const trimmed = String(rawInput || '').trim().replace(/^<+|>+$/g, '').trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (BARE_AUTH_CODE_RE.test(trimmed)) return { ok: true, code: trimmed, bareCode: true };
  let params: URLSearchParams;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname === 'accounts.google.com' && parsed.pathname.includes('/oauth2')) {
        return { ok: false, reason: 'auth_url_not_callback' };
      }
      params = parsed.searchParams;
    } catch { return { ok: false, reason: 'invalid_url' }; }
  } else if (/^(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(trimmed)) {
    try { params = new URL(`http://${trimmed}`).searchParams; }
    catch { return { ok: false, reason: 'invalid_url' }; }
  } else if (trimmed.startsWith('?') || /(?:^|&)(?:code|error)=/i.test(trimmed)) {
    params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed);
  } else {
    return { ok: false, reason: 'invalid_url' };
  }
  const oauthError = params.get('error') || '';
  const state = params.get('state') || undefined;
  if (oauthError) return { ok: false, reason: 'oauth_error', oauthError, state };
  const code = params.get('code') || '';
  return code ? { ok: true, code, state } : { ok: false, reason: 'missing_code', state };
}

async function exchangeCodeForAccount(code: string, redirectUri: string, clientKey: OAuthClientKey): Promise<StoredAccount> {
  const creds = getOAuthClientCredentials(clientKey);
  const tokenRes = await httpRequest(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: creds.clientId, client_secret: creds.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code',
    }).toString(),
    timeoutMs: 15_000,
  });
  if (tokenRes.status !== 200) throw new Error(`Token exchange failed: HTTP ${tokenRes.status}`);
  const j = JSON.parse(tokenRes.body) as Record<string, unknown>;
  const accessToken = typeof j.access_token === 'string' ? j.access_token : '';
  if (!accessToken) throw new Error(t('oauthNoAccessToken'));
  const userInfo = await fetchGoogleUserInfo(accessToken);
  if (!userInfo) throw new Error(t('oauthUserInfoFailed', 'request'));
  const email = userInfo.email || '';
  if (!email) throw new Error(t('oauthNoEmail'));
  const now = Date.now();
  const expiresIn = typeof j.expires_in === 'number' && Number.isFinite(j.expires_in) && j.expires_in > 0 ? j.expires_in : 3600;
  const expiresAt = new Date(now + expiresIn * 1000).toISOString();
  const refreshToken = typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : undefined;
  const idToken = typeof j.id_token === 'string' && j.id_token ? j.id_token : undefined;
  const verifiedAtHash = computeTokenFingerprint(accessToken);
  return {
    email, accessToken, refreshToken, expiresAt,
    name: userInfo.name || email.split('@')[0],
    idToken,
    oauthClientKey: clientKey,
    isGcpTos: creds.isGcpTos,
    ...(refreshToken ? {
      channelTokens: {
        [clientKey]: { accessToken, refreshToken, expiresAt, idToken, isGcpTos: creds.isGcpTos, verifiedAtHash, verifiedAt: now },
      },
    } : {}),
    verifiedAtHash, verifiedAt: now,
    importMeta: { source: 'oauth', importedAt: new Date(now).toISOString() },
  };
}

async function findAvailablePort(): Promise<number> {
  for (let i = 0; i < CALLBACK_PORT_RANGE; i++) {
    const port = CALLBACK_PORT_START + i;
    const ok = await new Promise<boolean>((resolve) => {
      const s = http.createServer();
      s.once('error', () => resolve(false));
      s.once('listening', () => { s.close(() => resolve(true)); });
      s.listen(port, '127.0.0.1');
    });
    if (ok) return port;
  }
  const ephemeral = await new Promise<number>((resolve) => {
    const s = http.createServer();
    s.once('error', () => resolve(0));
    s.once('listening', () => {
      const addr = s.address();
      const picked = addr && typeof addr === 'object' ? addr.port : 0;
      s.close(() => resolve(picked));
    });
    s.listen(0, '127.0.0.1');
  });
  if (ephemeral > 0) return ephemeral;
  throw new Error(t('oauthNoPort'));
}

export async function createOAuthSession(options: OAuthSessionOptions = {}): Promise<OAuthSession> {
  let clientKey = channelChoiceToClientKey(options.channel);
  if (options.channel === undefined && !resolveUnifiedOAuthClient()) {
    clientKey = BUILTIN_PERSONAL_CLIENT_KEY;
  }
  const channel = clientKeyToChannelChoice(clientKey);
  let creds;
  try {
    creds = getOAuthClientCredentials(clientKey);
  } catch (err) {
    if (err instanceof UnifiedClientMissingError) throw new Error(t('oauthUnifiedClientMissing'));
    throw err;
  }
  const port = await findAvailablePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const state = crypto.randomBytes(24).toString('hex');
  const queryParams: Record<string, string> = {
    client_id: creds.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: creds.isUnified ? UNIFIED_OAUTH_SCOPE : OAUTH_SCOPES.join(' '),
    state,
    access_type: 'offline',
    prompt: 'consent',
    ...(creds.isUnified ? {} : { include_granted_scopes: 'true' }),
  };
  const authUrl = `${OAUTH_AUTH_URL}?` + new URLSearchParams(queryParams).toString();
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : OAUTH_TIMEOUT_MS;

  let server: http.Server | null = null, timer: NodeJS.Timeout | null = null, settled = false;
  let inFlightExchange: { code: string; task: Promise<StoredAccount> } | null = null;
  let resolvePromise!: (acc: StoredAccount) => void, rejectPromise!: (err: unknown) => void;
  const promise = new Promise<StoredAccount>((res, rej) => { resolvePromise = res; rejectPromise = rej; });

  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    try {
      server?.close();
      (server as (http.Server & { closeAllConnections?: () => void }) | null)?.closeAllConnections?.();
    } catch (err) { logWarn('oauth.server.close', err instanceof Error ? err.message : String(err)); }
    server = null;
  };
  const finishOk = (acc: StoredAccount) => { if (!settled) { settled = true; cleanup(); resolvePromise(acc); } };
  const finishErr = (err: unknown) => { if (!settled) { settled = true; cleanup(); rejectPromise(err); } };
  const runExchange = async (code: string) => {
    if (inFlightExchange && inFlightExchange.code === code) return inFlightExchange.task;
    const task = exchangeCodeForAccount(code, redirectUri, clientKey);
    const cur = { code, task };
    inFlightExchange = cur;
    try { return await task; } finally { if (inFlightExchange === cur) inFlightExchange = null; }
  };

  await new Promise<void>((resolveListen, rejectListen) => {
    const htmlHead = { 'Content-Type': 'text/html; charset=utf-8' };
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
        if (url.pathname !== '/callback') { res.writeHead(404); res.end('Not Found'); return; }
        const gotState = url.searchParams.get('state') || '', code = url.searchParams.get('code') || '', error = url.searchParams.get('error') || '';
        if (gotState !== state) { res.writeHead(400, htmlHead); res.end(failHtml(t('oauthStateMismatch'))); return; }
        if (error) { res.writeHead(400, htmlHead); res.end(failHtml(error)); finishErr(new Error(t('errOauthError', error))); return; }
        if (!code) { res.writeHead(400, htmlHead); res.end(failHtml(t('errOauthNoCode'))); finishErr(new Error(t('errOauthCallbackNoCode'))); return; }
        const account = await runExchange(code);
        if (settled) { res.writeHead(410, htmlHead); res.end(failHtml(t('oauthSessionMissing'))); return; }
        res.writeHead(200, htmlHead);
        res.end(statusPage(t('oauthSuccessTitle'), t('oauthSuccessDesc'), '#4ade80'));
        finishOk(account);
      } catch (err) {
        if (!res.headersSent) { res.writeHead(500, htmlHead); res.end(failHtml(err instanceof Error ? err.message : String(err))); }
        finishErr(err);
      }
    });
    const onStartupError = (err: Error) => { cleanup(); rejectListen(err); };
    server.once('error', onStartupError);
    server.listen(port, '127.0.0.1', () => {
      server?.off('error', onStartupError);
      server?.on('error', finishErr);
      timer = setTimeout(() => finishErr(new Error(t('oauthTimeout'))), timeoutMs);
      resolveListen();
    });
  });

  const session: OAuthSession = {
    port, redirectUri, state, channel, clientKey, authUrl, promise,
    openInBrowser: async () => { await vscode.env.openExternal(vscode.Uri.parse(authUrl)); },
    async submitCallbackUrl(rawInput: string): Promise<StoredAccount> {
      if (settled) throw new Error(t('oauthSessionMissing'));
      const parsed = parseOAuthCallbackInput(rawInput);
      if (!parsed.ok) {
        if (parsed.reason === 'empty') throw new Error(t('oauthCallbackEmpty'));
        if (parsed.reason === 'auth_url_not_callback') throw new Error(t('oauthCallbackWrongUrl'));
        if (parsed.reason === 'oauth_error') throw new Error(t('errOauthError', parsed.oauthError || ''));
        if (parsed.reason === 'missing_code') throw new Error(t('errOauthCallbackNoCode'));
        throw new Error(t('oauthCallbackInvalid'));
      }
      if (!parsed.bareCode && (!parsed.state || parsed.state !== state)) throw new Error(t('oauthStateMismatch'));
      const account = await runExchange(parsed.code!);
      if (settled) throw new Error(t('oauthSessionMissing'));
      finishOk(account);
      return account;
    },
    cancel: () => finishErr(new OAuthCancelledError()),
  };
  if (options.openBrowser !== false) {
    try { await session.openInBrowser(); }
    catch (err) { session.cancel(); throw err; }
  }
  return session;
}

let activeSession: OAuthSession | null = null;
let sessionGen = 0;
export const getActiveOAuthSession = (): OAuthSession | null => activeSession;

export function cancelActiveOAuthSession(): void {
  sessionGen++;
  const prev = activeSession;
  activeSession = null;
  prev?.cancel();
}

export async function startManagedOAuthSession(options: OAuthSessionOptions = {}): Promise<OAuthSession> {
  cancelActiveOAuthSession();
  const myGen = sessionGen;
  const session = await createOAuthSession(options);
  if (myGen !== sessionGen) {
    session.cancel();
    session.promise.catch(() => {});
    throw new OAuthCancelledError();
  }
  activeSession = session;
  const clear = () => { if (activeSession === session) activeSession = null; };
  session.promise.then(clear, clear);
  return session;
}

export async function copyActiveOAuthUrl(): Promise<boolean> {
  if (!activeSession) return false;
  await vscode.env.clipboard.writeText(activeSession.authUrl);
  return true;
}

export async function openActiveOAuthBrowser(): Promise<boolean> {
  if (!activeSession) return false;
  await activeSession.openInBrowser();
  return true;
}

export async function submitActiveOAuthCallback(rawInput: string): Promise<StoredAccount> {
  if (!activeSession) throw new Error(t('oauthSessionMissing'));
  return activeSession.submitCallbackUrl(rawInput);
}

export async function runOAuthUiFlow(opts: {
  openBrowser: boolean; copyUrl: boolean; channel?: OAuthChannelChoice;
  post: (msg: Record<string, unknown>) => void;
  notify: (status: 'success' | 'error', msg: string) => void;
  onAccount: (account: StoredAccount) => Promise<void>;
}): Promise<void> {
  let session: OAuthSession;
  let myGen = 0;
  try {
    session = await startManagedOAuthSession({ openBrowser: opts.openBrowser, channel: opts.channel });
    myGen = sessionGen;
  } catch (err) {
    if (!isOAuthCancelledError(err)) {
      opts.notify('error', t('loginFailed', err instanceof Error ? err.message : String(err)));
      if (!getActiveOAuthSession()) opts.post({ type: 'oauthSession', active: false });
    }
    return;
  }
  let copied = false;
  if (opts.copyUrl) {
    try { await vscode.env.clipboard.writeText(session.authUrl); copied = true; opts.notify('success', t('oauthUrlCopiedToast')); }
    catch (e) { logWarn('oauth.clipboard.fail', e instanceof Error ? e.message : String(e)); }
  }
  opts.post({
    type: 'oauthSession', active: true, authUrl: session.authUrl, copied,
    channel: session.channel, clientKey: session.clientKey, mode: opts.openBrowser ? 'browser' : 'link',
  });
  try { await opts.onAccount(await session.promise); }
  catch (err) { if (!isOAuthCancelledError(err)) opts.notify('error', t('loginFailed', err instanceof Error ? err.message : String(err))); }
  finally { if (myGen === sessionGen && (!getActiveOAuthSession() || getActiveOAuthSession() === session)) opts.post({ type: 'oauthSession', active: false }); }
}

export async function startOAuth(channel?: OAuthChannelChoice): Promise<StoredAccount> {
  return (await createOAuthSession({ openBrowser: true, channel })).promise;
}
