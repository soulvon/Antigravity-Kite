/** 切号与 Remote SSH 认证同步编排器（支持双通道凭据与 2.40+ Unified 槽位同步） */
import * as path from 'path';
import * as vscode from 'vscode';
import * as accountStore from './accountStore';
import { getAccountTimeline } from './accountTimeline';
import { atomicWriteJsonSync } from './atomicFile';
import { encryptSecret } from './accountCrypto';
import { ensureCdpGate } from './cdpGate';
import { pokeGuard } from './declarationSuppressor';
import { readActiveAccount, syncGeminiLocalCreds, writeAgyActiveAccount } from './geminiFiles';
import { getAccountChannelBadge, isUnifiedClientKey } from './googleOAuth';
import { t } from './i18n';
import * as ideRuntime from './ideRuntime';
import { resolveIdeStateDbPathFromUserData, switchIdeStateIdentity } from './ideStateDb';
import { discoverAliveHubDaemons } from './liveContextMeter';
import { logError, logInfo, logWarn } from './logger';
import {
  applyRemoteAuthRefresh, isRemoteAuthSyncEnabled, isSupportedRemoteSession,
  RemoteSyncResult, RemoteTokenPreviousState, resolveRemoteAuthority, resolveRemoteHomeDir, syncCredentialToRemote,
} from './remoteAuthSync';
import { PreparedSwitchToken, prepareSwitchToken, pushLiveIdentityUpdate, seamlessSwitch } from './seamlessSwitcher';
import { getSharedStorageDir } from './storage';
import { notifyUi } from './uiChannel';
import { describeError } from './usageService';
import { UsageTracker } from './usageTracker';
import {
  buildIdeCredentialBlob, hasUnifiedSessionMarker, IdeCredential, IDE_UNIFIED_CRED_TARGET,
  readIdeCredential, swapIdeCredential, syncUnifiedIdeCredential,
} from './winCredential';

const REMOTE_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
let switchInFlight = false;
const pendingRemoteRefreshTimers = new Set<NodeJS.Timeout>();

export interface SwitchOutcome {
  ok: boolean; email: string; cancelled?: boolean; degraded?: boolean; error?: string; message?: string;
}
export interface SwitchAccountDeps {
  usageTracker: UsageTracker;
  refreshAfterSwitch: (email: string) => void;
  pushAccounts: () => void;
  postMessage: (msg: unknown) => void;
  onLogPanelUpdate: () => void;
}

function isLocalLsUnifiedVersion(): boolean {
  try {
    for (const hub of discoverAliveHubDaemons()) {
      const m = /^(\d+)\.(\d+)/.exec((hub.lsVersion || '').trim());
      if (m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 40))) return true;
    }
  } catch {}
  return false;
}

export function disposeSwitchOrchestrator(): void {
  for (const timer of pendingRemoteRefreshTimers) clearTimeout(timer);
  pendingRemoteRefreshTimers.clear();
}

async function resolveLocalCredentialForRemoteSync(context: vscode.ExtensionContext): Promise<IdeCredential | null> {
  let writerId = '', authMethod = 'consumer', candidateEmail = '';
  if (process.platform === 'win32') {
    const unifiedCred = hasUnifiedSessionMarker() ? await readIdeCredential(IDE_UNIFIED_CRED_TARGET) : null;
    const localCred = (unifiedCred && unifiedCred.ok && unifiedCred.parsed?.id_token_email) ? unifiedCred : await readIdeCredential();
    if (localCred.ok && localCred.parsed?.id_token_email) {
      const p = localCred.parsed;
      writerId = p.writer_id || ''; authMethod = p.auth_method || 'consumer'; candidateEmail = p.id_token_email;
      const expMs = Date.parse(p.token?.expiry || '');
      if (p.token?.access_token && Number.isFinite(expMs) && expMs > Date.now() + REMOTE_TOKEN_REFRESH_BUFFER_MS && p.token?.refresh_token) return p;
      if (!accountStore.getByEmail(candidateEmail) && (p.token?.access_token || p.token?.refresh_token)) return p;
    }
  }
  candidateEmail = candidateEmail || context.globalState.get<string>('currentEmail') || readActiveAccount();
  const account = candidateEmail ? accountStore.getByEmail(candidateEmail) : undefined;
  if (!account) return null;
  const prepared = await prepareSwitchToken(account, 'unified');
  if (!prepared.ok) { logWarn('remote.sync.prepare-local-fail', { email: account.email, error: prepared.message }); return null; }
  const expiryMs = prepared.token.expiryDateSeconds > Math.floor(Date.now() / 1000) ? prepared.token.expiryDateSeconds * 1000 : Date.now() + 3600_000;
  return buildIdeCredentialBlob({
    email: account.email, accessToken: prepared.token.accessToken, refreshToken: prepared.token.refreshToken,
    expiryMs, authMethod, writerId, idToken: prepared.token.idToken,
  }).parsed;
}

async function syncCredentialForRemoteSession(
  context: vscode.ExtensionContext, credential: IdeCredential, isExplicitSwitch: boolean,
): Promise<{ result: RemoteSyncResult; authority?: string }> {
  const authority = await resolveRemoteAuthority({ logUriFsPath: context.logUri?.fsPath });
  if (!authority) return { result: { ok: false, wrote: false, error: t('remoteSyncNoAuthority') } };
  const homeRes = await resolveRemoteHomeDir(authority, undefined, { logUriFsPath: context.logUri?.fsPath });
  if (!homeRes.ok || !homeRes.homeDir) return { authority, result: { ok: false, wrote: false, error: homeRes.error || t('ui.unknown') } };
  return { authority, result: await syncCredentialToRemote(homeRes.homeDir, authority, credential, { forceOverwrite: isExplicitSwitch }) };
}

export async function syncStartupAuthToRemote(context: vscode.ExtensionContext): Promise<void> {
  if (!isSupportedRemoteSession() || !isRemoteAuthSyncEnabled()) return;
  try {
    let authority = await resolveRemoteAuthority({ logUriFsPath: context.logUri?.fsPath });
    if (!authority) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { pendingRemoteRefreshTimers.delete(timer); resolve(); }, 2500);
        pendingRemoteRefreshTimers.add(timer);
      });
      if (switchInFlight) return;
      authority = await resolveRemoteAuthority({ logUriFsPath: context.logUri?.fsPath });
    }
    if (!authority) { logWarn('remote.sync.startup.no-authority', { remoteName: vscode.env.remoteName }); return; }
    const cred = await resolveLocalCredentialForRemoteSync(context);
    if (!cred || switchInFlight) { if (!cred) logInfo('remote.sync.startup.no-local-auth', {}); return; }
    const { result } = await syncCredentialForRemoteSession(context, cred, false);
    if (!result.ok) { logWarn('remote.sync.startup.fail', { email: cred.id_token_email, error: result.error }); return; }
    if (!result.wrote) { logInfo('remote.sync.startup.skip', { email: cred.id_token_email, reason: result.reason }); return; }
    const refresh = await applyRemoteAuthRefresh(context, { previousState: result.previousState, email: cred.id_token_email, authority, isExplicitSwitch: false });
    if (refresh.refreshed) notifyUi('success', t('remoteSyncStartupDone', cred.id_token_email));
  } catch (e) { logWarn('remote.sync.startup.unexpected', e); }
}

export async function switchAccount(context: vscode.ExtensionContext, email: string, deps: SwitchAccountDeps): Promise<SwitchOutcome> {
  const account = accountStore.getByEmail(email);
  if (!account) {
    const error = t('switchAccountNotFound', email);
    logWarn('switch.accountNotFound', { email });
    deps.postMessage({ type: 'switchResult', ok: false });
    return { ok: false, email, cancelled: true, error };
  }
  if (switchInFlight) {
    logWarn('switch.skip.inflight', { email: account.email });
    deps.postMessage({ type: 'toast', status: 'warning', message: t('switchInFlight') });
    deps.postMessage({ type: 'switchResult', ok: false });
    return { ok: false, email: account.email, cancelled: true, error: t('switchInFlight') };
  }
  switchInFlight = true;
  logInfo('switch.start', { email: account.email });
  const abort = (msg: string): SwitchOutcome => {
    deps.postMessage({ type: 'toast', status: 'error', message: msg });
    deps.postMessage({ type: 'switchResult', ok: false });
    return { ok: false, email: account.email, cancelled: true, error: msg };
  };

  try {
    const gate = await ensureCdpGate(context);
    logInfo('switch.gate', { result: gate });
    if (gate === 'relaunching') { deps.postMessage({ type: 'switchResult', ok: false }); return { ok: false, email: account.email, cancelled: true }; }

    const isDualChannel = getAccountChannelBadge(account) === 'dual';
    const primaryIsUnified = isUnifiedClientKey(account.oauthClientKey);
    const [prepared, , preReadCred, preReadUnifiedCred, preparedPeerOpt] = await Promise.all([
      prepareSwitchToken(account),
      ideRuntime.prepareAgyReload(),
      process.platform === 'win32' ? readIdeCredential() : Promise.resolve(undefined),
      process.platform === 'win32' ? readIdeCredential(IDE_UNIFIED_CRED_TARGET) : Promise.resolve(undefined),
      isDualChannel ? prepareSwitchToken(account, primaryIsUnified ? 'legacy' : 'unified') : Promise.resolve(null),
    ]);
    if (!prepared.ok) {
      logWarn('switch.token.fail', { email: account.email, message: prepared.message });
      return abort(t('switchCancelled', prepared.message));
    }

    // 双通道个人号：IDE 宿主（main.js DKe）优先用 legacy 1071 通道，Unified 槽位用 884 通道，两端均无 1h 续期掉线
    let tok: PreparedSwitchToken = prepared.token;
    let unifiedTok: PreparedSwitchToken = prepared.token;
    if (isDualChannel && preparedPeerOpt) {
      if (preparedPeerOpt.ok) {
        if (isUnifiedClientKey(prepared.token.oauthClientKey) && !isUnifiedClientKey(preparedPeerOpt.token.oauthClientKey)) {
          tok = preparedPeerOpt.token;
          unifiedTok = prepared.token;
        } else if (!isUnifiedClientKey(prepared.token.oauthClientKey) && isUnifiedClientKey(preparedPeerOpt.token.oauthClientKey)) {
          tok = prepared.token;
          unifiedTok = preparedPeerOpt.token;
        }
      } else {
        logWarn('switch.token.peerFail', { email: account.email, message: preparedPeerOpt.message });
      }
    }
    const isUnifiedEnv = Boolean(preReadUnifiedCred?.ok || hasUnifiedSessionMarker() || isLocalLsUnifiedVersion());
    // 2.40+ 环境下 Go 后端（agy.exe / language_server.exe）同时读取 gemini:antigravity 与 gemini:antigravity-unified 并用 884 续期，双槽统一写 unifiedTok
    const classicCredTok = isUnifiedEnv ? unifiedTok : tok;
    logInfo('switch.token', {
      source: tok.refreshed ? 'refreshed' : 'kite-cache',
      prepareOk: true,
      ideClientKey: tok.oauthClientKey,
      classicCredClientKey: classicCredTok.oauthClientKey,
      unifiedClientKey: unifiedTok.oauthClientKey,
      dualChannel: isDualChannel,
      isUnifiedEnv,
    });
    const expiryMs = tok.expiryDateSeconds > Math.floor(Date.now() / 1000) ? tok.expiryDateSeconds * 1000 : Date.now() + 3600000;
    const unifiedExpiryMs = unifiedTok.expiryDateSeconds > Math.floor(Date.now() / 1000) ? unifiedTok.expiryDateSeconds * 1000 : Date.now() + 3600000;
    const classicCredExpiryMs = classicCredTok.expiryDateSeconds > Math.floor(Date.now() / 1000) ? classicCredTok.expiryDateSeconds * 1000 : Date.now() + 3600000;
    const targetCred = buildIdeCredentialBlob({
      email: account.email, accessToken: classicCredTok.accessToken, refreshToken: classicCredTok.refreshToken, expiryMs: classicCredExpiryMs,
      authMethod: preReadCred?.parsed?.auth_method, writerId: preReadCred?.parsed?.writer_id, idToken: classicCredTok.idToken,
    });
    const remoteCred = buildIdeCredentialBlob({
      email: account.email, accessToken: unifiedTok.accessToken, refreshToken: unifiedTok.refreshToken, expiryMs: unifiedExpiryMs,
      authMethod: preReadUnifiedCred?.parsed?.auth_method || preReadCred?.parsed?.auth_method,
      writerId: preReadUnifiedCred?.parsed?.writer_id || preReadCred?.parsed?.writer_id,
      idToken: unifiedTok.idToken,
    });

    let unifiedSyncWarn = '';
    if (process.platform === 'win32') {
      logInfo('switch.cred.build', { email: account.email, expiryMs });
      const cw = await swapIdeCredential(targetCred.blobBase64, 'antigravity', undefined, preReadCred);
      logInfo('switch.hot.cred', { ok: cw.ok, error: cw.error });
      if (!cw.ok) return abort(t('switchCredFail', cw.error || t('ui.unknown')));
      if (cw.previous) {
        try {
          const backupPath = path.join(getSharedStorageDir(), 'credential-backup.json');
          const encryptedBlob: IdeCredential = {
            ...cw.previous,
            token: {
              ...cw.previous.token,
              access_token: encryptSecret(cw.previous.token?.access_token || ''),
              refresh_token: encryptSecret(cw.previous.token?.refresh_token || ''),
            },
          };
          atomicWriteJsonSync(backupPath, { savedAt: Date.now(), user: cw.previousUser, blob: encryptedBlob }, 0o600);
          logInfo('switch.cred.backup', { path: backupPath, prevEmail: cw.previous.id_token_email });
        } catch (e) { logWarn('switch.cred.backup.write', e); }
      } else {
        logWarn('switch.cred.backup.unavailable', { reason: 'previous blob missing' });
      }

      const unifiedSync = await syncUnifiedIdeCredential({
        email: account.email,
        accessToken: unifiedTok.accessToken,
        refreshToken: unifiedTok.refreshToken,
        expiryMs: unifiedExpiryMs,
        idToken: unifiedTok.idToken,
        authMethod: preReadUnifiedCred?.parsed?.auth_method || preReadCred?.parsed?.auth_method,
        writerId: preReadUnifiedCred?.parsed?.writer_id || preReadCred?.parsed?.writer_id,
      }, { preRead: preReadUnifiedCred });
      logInfo('switch.hot.credUnified', unifiedSync);
      if (!unifiedSync.ok && unifiedSync.error) {
        unifiedSyncWarn = t('switchUnifiedCredFail', unifiedSync.error);
      } else if (!isUnifiedClientKey(unifiedTok.oauthClientKey) && (unifiedSync.written || hasUnifiedSessionMarker() || isLocalLsUnifiedVersion())) {
        unifiedSyncWarn = t('switchLegacyUnifiedWarn');
      }
    } else {
      logInfo('switch.hot.cred.skip', { platform: process.platform });
      if (!isUnifiedClientKey(unifiedTok.oauthClientKey) && (hasUnifiedSessionMarker() || isLocalLsUnifiedVersion())) {
        unifiedSyncWarn = t('switchLegacyUnifiedWarn');
      }
    }

    const userDataDir = path.resolve(context.globalStorageUri.fsPath, '..', '..', '..');
    const dbRes = switchIdeStateIdentity(account.email, {
      accessToken: tok.accessToken, refreshToken: tok.refreshToken, expiryDateSeconds: tok.expiryDateSeconds,
      isGcpTos: Boolean(tok.isGcpTos), idToken: tok.idToken, projectId: account.projectId,
    }, { dbPath: resolveIdeStateDbPathFromUserData(userDataDir) });
    logInfo('switch.hot.db', { dbWritten: dbRes.dbWritten, error: dbRes.error });

    const agyPtr = writeAgyActiveAccount(account.email);
    const geminiLocal = vscode.workspace.getConfiguration('antigravityKite').get<boolean>('switch.syncGeminiFiles', true)
      ? syncGeminiLocalCreds({ email: account.email, accessToken: unifiedTok.accessToken, refreshToken: unifiedTok.refreshToken, expiryMs: unifiedExpiryMs })
      : { ok: true, error: 'skipped (setting off)' };
    logInfo('switch.hot.files', { agyPtr: agyPtr.ok, gemini: geminiLocal.ok, error: agyPtr.error || geminiLocal.error });

    const shouldSyncRemote = isSupportedRemoteSession() && isRemoteAuthSyncEnabled();
    const [hot, agyReload, remoteSync] = await Promise.all([
      seamlessSwitch(account, tok),
      ideRuntime.killAgyEngine(),
      shouldSyncRemote ? syncCredentialForRemoteSession(context, remoteCred.parsed, true) : Promise.resolve(null),
    ]);
    logInfo('switch.hot.session', { success: hot.success, message: hot.message });
    logInfo('switch.hot.agyReload', { killed: agyReload.killed, agyWasRunning: agyReload.agyWasRunning, remoteSkipped: agyReload.remoteSkipped, error: agyReload.error });
    if (remoteSync) logInfo('switch.hot.remoteSync', remoteSync.result);

    if (process.platform !== 'win32' && !dbRes.dbWritten && !hot.success) {
      return abort(t('switchDbFail', dbRes.error || hot.message || t('ui.unknown')));
    }

    const identity = hot.success ? await pushLiveIdentityUpdate(account.email) : { ok: false, error: hot.message };
    logInfo('switch.hot.identity', { ok: identity.ok, error: identity.error });
    pokeGuard();

    await context.globalState.update('currentEmail', account.email);
    deps.usageTracker.recordSwitch(account.email);
    getAccountTimeline().recordActiveAccount(account.email);
    deps.pushAccounts();
    deps.postMessage({ type: 'switchResult', ok: true });
    deps.onLogPanelUpdate();
    deps.refreshAfterSwitch(account.email);

    const notes: string[] = [];
    let degraded = false;
    let pendingRemoteRefresh: { previousState?: RemoteTokenPreviousState; email: string; authority: string } | null = null;
    if (unifiedSyncWarn) { notes.push(unifiedSyncWarn); degraded = true; }
    if (!dbRes.dbWritten) { logWarn('switch.hot.db.fail', { email: account.email, error: dbRes.error }); notes.push(t('switchDbFail', dbRes.error || t('ui.unknown'))); degraded = true; }
    if (!agyPtr.ok) { notes.push(t('switchAgyPtrFail', agyPtr.error || '')); degraded = true; }
    if (!geminiLocal.ok && geminiLocal.error) { notes.push(t('switchGeminiFail', geminiLocal.error)); degraded = true; }
    if (agyReload.error) { notes.push(agyReload.error); degraded = true; }
    else if (remoteSync) {
      if (!remoteSync.result.ok) { notes.push(t('remoteSyncFail', remoteSync.result.error || t('ui.unknown'))); degraded = true; }
      else if (remoteSync.result.wrote && remoteSync.authority) {
        pendingRemoteRefresh = { previousState: remoteSync.result.previousState, email: account.email, authority: remoteSync.authority };
        notes.push(t('remoteSyncDone', account.email));
      } else notes.push(t('remoteSyncAligned', account.email));
    } else if (agyReload.remoteSkipped) { notes.push(t('agyReloadRemoteNote', account.email)); degraded = true; }
    if (!hot.success) { logWarn('switch.hot.session.fail', { email: account.email, message: hot.message }); notes.push(t('switchSessionFail', hot.message || t('ui.unknown'))); degraded = true; }
    else if (!identity.ok) { notes.push(t('switchMenuAlignLater')); degraded = true; }
    if (notes.length === 0) notes.push(t('switchDone', account.email));

    const summaryMsg = notes.join('；');
    deps.postMessage({ type: 'toast', status: degraded ? 'warning' : 'success', message: summaryMsg });
    if (pendingRemoteRefresh) {
      const refOpts = pendingRemoteRefresh;
      const timer = setTimeout(() => { pendingRemoteRefreshTimers.delete(timer); void applyRemoteAuthRefresh(context, { ...refOpts, isExplicitSwitch: true }); }, 150);
      pendingRemoteRefreshTimers.add(timer);
    }
    return { ok: true, email: account.email, degraded, message: summaryMsg };
  } catch (err) {
    const errMsg = describeError(err);
    logError('switch.unexpected', { email: account.email, error: errMsg });
    return abort(t('switchCancelled', errMsg));
  } finally {
    switchInFlight = false;
  }
}
