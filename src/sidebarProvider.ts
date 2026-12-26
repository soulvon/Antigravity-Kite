import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as accountStore from './accountStore';
import { runOAuthUiFlow, copyActiveOAuthUrl, openActiveOAuthBrowser, submitActiveOAuthCallback, cancelActiveOAuthSession } from './oauthService';
import { getAccountChannelBadge } from './googleOAuth';
import { previewLocalAccount, confirmImport, cancelImport } from './localReader';
import * as importService from './importService';
import { OAuthChannelChoice, WebviewMessage, UsageSnapshot } from './types';
import type { SwitchOutcome } from './switchOrchestrator';
import type { TokenLedgerSummary } from './tokenLedger';
import type { StatsSummary } from './usageTracker';
import { enableCdp } from './cdpGate';
import { probeCdpPort } from './declarationSuppressor';
import { t, localeBundle, getLang } from './i18n';
import { logInfo, logWarn, logError } from './logger';
import { normalizeRefreshScope } from './quotaOrchestrator';
import { displayTierLabel } from './statusBarFormat';
import { notifyUi, UiPresenter, UiAskOptions, UiStatus } from './uiChannel';

export interface SidebarActionHandlers {
  requestSwitch: (email: string) => Promise<SwitchOutcome>;
  refreshOneUsage: (email: string) => Promise<UsageSnapshot | null | void>;
  refreshAllWithProgress: (onProgress: (done: number, total: number) => void) => Promise<{ total: number; successCount: number; errorCount: number; lastError: string }>;
  isRefreshInFlight: () => boolean;
  getUsageSnapshot: (email: string) => UsageSnapshot | undefined;
  getUsageError: (email: string) => string | undefined;
  ingestUsageSnapshots?: (snapshots: Record<string, UsageSnapshot>) => Promise<number>;
  onQuotaRefreshMinutesChanged: () => void;
  onPrivacyChanged: (enabled: boolean) => void;
  getTrackerSummary?: () => StatsSummary | null;
  getLedgerSummary?: (forceRescan?: boolean) => Promise<TokenLedgerSummary> | TokenLedgerSummary;
}

const BOOL_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ['updateAutoCheck', 'update.autoCheck'], ['updateAutoInstall', 'update.autoInstall'], ['autoConfirmDeclaration', 'autoConfirmDeclaration'],
  ['syncGeminiFiles', 'switch.syncGeminiFiles'], ['syncRemoteAuth', 'remote.syncAuth'], ['sidebarShowCardTokens', 'sidebar.showCardTokens'],
  ['statusBarEnabled', 'statusBar.enabled'], ['statusBarAccount', 'statusBar.showAccount'], ['statusBarModels', 'statusBar.showModels'],
  ['statusBarCredits', 'statusBar.showCredits'], ['statusBarPool', 'statusBar.showPool'], ['statusBarTier', 'statusBar.showTier'],
  ['statusBarResetCountdown', 'statusBar.showResetCountdown'], ['statusBarLiveContext', 'statusBar.showLiveContext'], ['statusBarLiveSpeed', 'statusBar.showLiveSpeed'],
];
const VALID_SB_STYLES = new Set(['pulse', 'smart', 'dot', 'percent', 'compact', 'dual', 'labeled', 'full']);
const VALID_FAMILIES = new Set(['claude', 'gemini', 'argon']);
const VALID_LOCALES = new Set(['auto', 'zh', 'en']);
const _htmlTemplateCache = new Map<string, string>();
const cleanNonEmptyStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);

export class SidebarProvider implements vscode.WebviewViewProvider, UiPresenter, vscode.Disposable {
  public static readonly viewType = 'antigravityKite.sidebar';
  private _view?: vscode.WebviewView; private _webviewReady = false; private _disposed = false;
  private _outbox: unknown[] = []; private _viewDisposables: vscode.Disposable[] = [];
  private _askResolvers = new Map<string, (ok: boolean, reason?: string) => void>();
  private _askTimers = new Set<NodeJS.Timeout>();
  private _savingSettingsDepth = 0; private _statsTimer: NodeJS.Timeout | null = null;
  private _cachedPerAccountTokens: Record<string, unknown> = {};

  constructor(private readonly _extensionUri: vscode.Uri, private readonly _context: vscode.ExtensionContext, private readonly _handlers: Partial<SidebarActionHandlers> = {}) {}

  private _send(msg: unknown): void { void this._view?.webview.postMessage(msg); }
  private _toast(status: UiStatus, message: string): void { this._send({ type: 'toast', status, message }); }
  public refresh(): void { if (this._view) this._pushAccounts(); }
  public broadcastPrivacy(enabled: boolean): void { this._send({ type: 'privacyMode', enabled }); }
  public notify(status: UiStatus, message: string): void { this._post({ type: 'toast', status, message }, status === 'error' || status === 'warning'); }

  public refreshStatsSummary(forceRescan = false): void {
    if (this._disposed || !this._view) return;
    if (this._statsTimer) clearTimeout(this._statsTimer);
    this._statsTimer = setTimeout(() => { this._statsTimer = null; void this._pushStatsSummary(forceRescan); }, 300);
  }

  private async _pushStatsSummary(forceRescan: boolean): Promise<void> {
    if (this._disposed || !this._view) return;
    try {
      const tracker = this._handlers.getTrackerSummary?.() ?? null;
      const ledger = this._handlers.getLedgerSummary ? await this._handlers.getLedgerSummary(forceRescan) : null;
      if (this._disposed || !this._view) return;
      if (ledger?.perAccount) this._cachedPerAccountTokens = ledger.perAccount;
      const td = ledger?.totals.today;
      this._send({
        type: 'sidebarStats', todayTokens: td?.total ?? 0, todayWeighted: td?.weighted ?? 0,
        todayCostUsd: td?.costUsd ?? 0, todaySavedUsd: td?.savedByCacheUsd ?? 0,
        todayDesktopTokens: td?.desktopTotal ?? 0, todayCliTokens: td?.cliTotal ?? 0, todaySteps: td?.steps ?? 0,
        todaySwitches: tracker?.totalSwitches ?? 0, todayRefreshes: tracker?.totalRefreshes ?? 0, perAccountTokens: this._cachedPerAccountTokens,
      });
    } catch (err) { logWarn('sidebar.pushStatsFail', err instanceof Error ? err.message : String(err)); }
  }

  public postMessage(message: unknown): void {
    if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'toast') {
      const m = message as { type: string; status?: unknown; [key: string]: unknown };
      this._post(m, m.status === 'error' || m.status === 'warning');
      return;
    }
    this._send(message);
  }

  public ask(options: UiAskOptions): Promise<boolean> {
    if (this._disposed) return Promise.resolve(false);
    const id = 'ask_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    return new Promise<boolean>((resolve) => {
      let settled = false, timeout: NodeJS.Timeout | undefined, unavailableTimer: NodeJS.Timeout | undefined;
      const settle = (ok: boolean, reason?: string) => {
        if (settled) return;
        settled = true; this._askResolvers.delete(id);
        for (const tm of [timeout, unavailableTimer]) if (tm) { clearTimeout(tm); this._askTimers.delete(tm); }
        if (reason) logWarn('ui.ask.' + reason, { id, title: options.title });
        if (ok && options.linkUrl) void vscode.env.openExternal(vscode.Uri.parse(options.linkUrl));
        resolve(ok);
      };
      timeout = setTimeout(() => { const wasOpen = this._askResolvers.has(id); settle(false, 'timeout'); if (wasOpen) this._send({ type: 'askDismiss', id }); }, 120000);
      this._askTimers.add(timeout); this._askResolvers.set(id, settle);
      this._post({ type: 'ask', id, ...options }, !options.silent);
      if (!options.silent) {
        unavailableTimer = setTimeout(() => { if (!settled && !this._webviewReady) settle(false, 'sidebar-unavailable'); }, 5000);
        this._askTimers.add(unavailableTimer);
      }
    });
  }

  private _post(msg: { type: string; [key: string]: unknown }, focusSidebar = true): void {
    if (this._disposed) return;
    if (this._webviewReady && this._view) {
      const res = this._view.webview.postMessage(msg);
      if (res && typeof (res as unknown as PromiseLike<boolean>).then === 'function') {
        (res as unknown as Promise<boolean>).then((ok) => { if (!ok) logWarn('ui.post', { type: msg.type, delivered: false }); }, (e) => logWarn('ui.post', e));
      }
      return;
    }
    if (this._outbox.length > 20) this._outbox.shift();
    this._outbox.push(msg);
    if (!focusSidebar) { logInfo('ui.queued', { type: msg.type, silent: true }); return; }
    void vscode.commands.executeCommand('antigravityKite.sidebar.focus').then(() => logInfo('ui.focus', { ok: true }), (e) => logWarn('ui.focus', e));
  }

  private _clearViewDisposables(): void { for (const d of this._viewDisposables) d.dispose(); this._viewDisposables = []; }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this._clearViewDisposables();
    this._view = webviewView; this._webviewReady = false;
    logInfo('webview.resolve', { viewType: SidebarProvider.viewType });
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [this._extensionUri] };
    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);
    try { webviewView.title = 'v' + this._context.extension.packageJSON.version; } catch (e) { logInfo('webview.title.readonly', { reason: e instanceof Error ? e.message : String(e) }); }
    logInfo('webview.html-set', { bytes: webviewView.webview.html.length });
    this._viewDisposables = [
      webviewView.webview.onDidReceiveMessage((msg: WebviewMessage) => this._handleMessage(msg)),
      webviewView.onDidChangeVisibility(() => { if (webviewView.visible) this.refreshStatsSummary(false); }),
      webviewView.onDidDispose(() => { this._clearViewDisposables(); if (this._view === webviewView) { this._view = undefined; this._webviewReady = false; } }),
    ];
    this._pushAccounts();
  }

  public dispose(): void {
    this._disposed = true; cancelActiveOAuthSession();
    if (this._statsTimer) { clearTimeout(this._statsTimer); this._statsTimer = null; }
    this._clearViewDisposables();
    for (const timer of this._askTimers) clearTimeout(timer);
    this._askTimers.clear();
    for (const [, settle] of this._askResolvers) settle(false, 'disposed');
    this._askResolvers.clear();
    this._outbox.length = 0;
    this._view = undefined; this._webviewReady = false;
  }

  private _pushAccounts(): void {
    const accounts = accountStore.getAll().map((a) => {
      const usage = this._handlers.getUsageSnapshot?.(a.email);
      const _usageError = this._handlers.getUsageError?.(a.email) ?? usage?.loadError;
      const _channelBadge = getAccountChannelBadge(a);
      const { channelTokens: _omitChannels, ...safe } = a;
      return { ...safe, usage, _usageError, _channelBadge };
    });
    const currentEmail = this._context.globalState.get<string>('currentEmail') || '';
    const res = this._view?.webview.postMessage({ type: 'accounts', accounts, currentEmail, privacyMode: this._context.globalState.get<boolean>('privacyMode', false), perAccountTokens: this._cachedPerAccountTokens });
    if (res && typeof (res as unknown as PromiseLike<boolean>).then === 'function') {
      (res as unknown as Promise<boolean>).then(
        (ok) => logInfo('webview.pushAccounts', { count: accounts.length, currentEmail, viewAttached: true, delivered: ok }),
        (err) => logError('webview.pushAccounts.reject', { count: accounts.length, error: err instanceof Error ? err.message : String(err) }),
      );
    } else logWarn('webview.pushAccounts', { count: accounts.length, currentEmail, viewAttached: false });
  }

  public async requestSwitch(email: string): Promise<SwitchOutcome> {
    if (!email) return { ok: false, email: '', cancelled: true, error: t('switchAccountNotFound', '') };
    logInfo('msg.in', { type: 'setCurrentAccount', email });
    if (this._handlers.requestSwitch) return this._handlers.requestSwitch(email);
    logWarn('switch.noHandler', { email });
    this._send({ type: 'switchResult', ok: false });
    return { ok: false, email, cancelled: true, error: t('switchHandlerUnavailable') };
  }

  public openSettingsUi(section?: string): void {
    void vscode.commands.executeCommand('antigravityKite.sidebar.focus');
    this._post({ type: 'openSettings', section: section || '' }, true);
  }

  public openUnifiedOAuthUi(): void {
    void vscode.commands.executeCommand('antigravityKite.sidebar.focus');
    void runOAuthUiFlow({
      openBrowser: false, copyUrl: false, channel: 'unified',
      post: (m) => this._post(m as { type: string; [key: string]: unknown }, true),
      notify: (st, text) => notifyUi(st, text),
      onAccount: (account) => this._commitNewAccount(account, t('accountAdded', account.email), t('loginFailed', 'Failed to persist account')),
    });
  }

  private _pushSettings(): void {
    const cfg = vscode.workspace.getConfiguration('antigravityKite');
    const settings: Record<string, unknown> = {
      cdpPort: cfg.get<number>('cdpPort', 9333), cdpHeartbeatMs: cfg.get<number>('cdpHeartbeatMs', 500),
      quotaRefreshScope: normalizeRefreshScope(cfg.get<string>('quotaRefreshScope', 'active')), quotaRefreshMinutes: cfg.get<number>('quotaRefreshMinutes', 15),
      locale: cfg.get<string>('locale', 'auto'), sidebarCardView: cfg.get<string>('sidebar.cardView', 'classic'),
      statusBarPosition: cfg.get<string>('statusBar.position', 'right'), statusBarStyle: cfg.get<string>('statusBar.style', 'pulse'),
      statusBarFamilies: cfg.get<string[]>('statusBar.families', ['claude', 'gemini', 'argon']),
    };
    for (const [k, pathKey] of BOOL_SETTINGS) settings[k] = cfg.get<boolean>(pathKey, true);
    this._send({ type: 'settings', settings });
  }

  public onExternalConfigurationChanged(e: vscode.ConfigurationChangeEvent): void {
    if (this._savingSettingsDepth > 0 || !this._view) return;
    if (e.affectsConfiguration('antigravityKite.locale')) { this._webviewReady = false; this._view.webview.html = this._getHtmlForWebview(this._view.webview); return; }
    if (e.affectsConfiguration('antigravityKite')) this._pushSettings();
  }

  private async _saveSettings(s: Record<string, unknown>, silent = false): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('antigravityKite'), target = vscode.ConfigurationTarget.Global;
    const prevLocale = cfg.get<string>('locale', 'auto');
    const rawLocale = typeof s.locale === 'string' && VALID_LOCALES.has(s.locale) ? s.locale : prevLocale;
    const prevQuotaScope = normalizeRefreshScope(cfg.get<string>('quotaRefreshScope', 'active'));
    const nextQuotaScope = 'quotaRefreshScope' in s ? normalizeRefreshScope(s.quotaRefreshScope) : prevQuotaScope;
    const quotaMin = Number(s.quotaRefreshMinutes), prevQuotaMin = cfg.get<number>('quotaRefreshMinutes', 15);
    const normalizedQuotaMin = 'quotaRefreshMinutes' in s && Number.isFinite(quotaMin) ? Math.min(120, Math.max(5, Math.round(quotaMin))) : prevQuotaMin;
    const port = Math.round(Number(s.cdpPort)), hb = Number(s.cdpHeartbeatMs), sbStyle = String(s.statusBarStyle ?? '');
    const famsIn = Array.isArray(s.statusBarFamilies) ? s.statusBarFamilies.filter((x): x is string => typeof x === 'string' && VALID_FAMILIES.has(x)) : null;

    const updateIfChanged = async (key: string, nextVal: unknown, dft: unknown) => {
      const cur = cfg.get(key, dft);
      if (Array.isArray(nextVal) ? JSON.stringify(cur) !== JSON.stringify(nextVal) : cur !== nextVal) await cfg.update(key, nextVal, target);
    };

    this._savingSettingsDepth++;
    try {
      for (const [k, pathKey] of BOOL_SETTINGS) if (k in s) await updateIfChanged(pathKey, s[k] !== false, true);
      if ('cdpPort' in s) await updateIfChanged('cdpPort', Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 9333, 9333);
      if ('cdpHeartbeatMs' in s) await updateIfChanged('cdpHeartbeatMs', Number.isFinite(hb) ? Math.min(5000, Math.max(200, Math.round(hb))) : 500, 500);
      if ('quotaRefreshScope' in s) await updateIfChanged('quotaRefreshScope', nextQuotaScope, 'active');
      if ('quotaRefreshMinutes' in s) await updateIfChanged('quotaRefreshMinutes', normalizedQuotaMin, 15);
      if ('locale' in s) await updateIfChanged('locale', rawLocale, 'auto');
      if ('sidebarCardView' in s) await updateIfChanged('sidebar.cardView', String(s.sidebarCardView) === 'compact' ? 'compact' : 'classic', 'classic');
      if ('statusBarPosition' in s) await updateIfChanged('statusBar.position', String(s.statusBarPosition) === 'left' ? 'left' : 'right', 'right');
      if ('statusBarStyle' in s) await updateIfChanged('statusBar.style', VALID_SB_STYLES.has(sbStyle) ? sbStyle : 'pulse', 'pulse');
      if (famsIn) await updateIfChanged('statusBar.families', famsIn.length > 0 ? famsIn : ['claude', 'gemini', 'argon'], ['claude', 'gemini', 'argon']);
    } finally { this._savingSettingsDepth--; }

    logInfo('settings.saved', { ...s });
    if (nextQuotaScope !== prevQuotaScope || normalizedQuotaMin !== prevQuotaMin) this._handlers.onQuotaRefreshMinutesChanged?.();
    if (rawLocale !== prevLocale && this._view) {
      this._webviewReady = false; this._view.webview.html = this._getHtmlForWebview(this._view.webview);
      if (!silent) this.notify('success', t('settingsSaved'));
      return;
    }
    if (!silent) this._toast('success', t('settingsSaved'));
    this._pushSettings();
  }

  private async _pushCdpStatus(): Promise<void> {
    const expected = vscode.workspace.getConfiguration('antigravityKite').get<number>('cdpPort', 9333), port = await probeCdpPort();
    logInfo('cdp.status', { connected: !!port, port: port || expected });
    this._send({ type: 'cdpStatus', connected: !!port, port: port || expected, expected });
  }

  private async _exportAccounts(onlyEmails?: string[]): Promise<void> {
    const all = accountStore.getAll(), picked = onlyEmails ? all.filter((a) => onlyEmails.includes(a.email)) : all;
    if (picked.length === 0) { this._toast('warning', t('noAccountsToExport')); return; }
    let masked = false;
    if (!onlyEmails) {
      const mode = await vscode.window.showQuickPick([t('exportModeFull'), t('exportModeMasked')], { placeHolder: t('exportModePrompt', picked.length) });
      if (!mode) return;
      masked = mode !== t('exportModeFull');
    }
    const uri = await vscode.window.showSaveDialog({ title: t('exportDialogTitle'), filters: { JSON: ['json'] } });
    if (!uri) return;
    const payload = {
      type: 'antigravity-kite-export', exportedAt: new Date().toISOString(), count: picked.length, masked,
      accounts: picked.map((a) => masked ? { email: a.email, name: a.name || '', tags: a.tags || [], disabled: !!a.disabled, importMeta: a.importMeta } : a),
    };
    try { await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(payload, null, 2), 'utf8')); this._toast('success', t('exported', picked.length, uri.fsPath)); }
    catch (err) { this._toast('error', t('exportFailed', err instanceof Error ? err.message : String(err))); }
  }

  private async _runImportAction(source: string, runner: () => Promise<importService.ImportResult> | importService.ImportResult, opts?: { fromModal?: boolean; cancelMsg?: string }): Promise<void> {
    const fromModal = Boolean(opts?.fromModal);
    this._send({ type: 'importStatus', status: 'loading', source, fromModal });
    try {
      const res = await runner();
      if (res.importedSnapshots) await this._handlers.ingestUsageSnapshots?.(res.importedSnapshots);
      this._pushAccounts();
      this._send({ type: 'importStatus', status: 'success', source, fromModal, imported: res.imported, added: res.added, updated: res.updated, skipped: res.skipped, duplicateInInput: res.duplicateInInput, missingEmailCount: res.missingEmailCount, unmatchedCount: res.unmatchedCount });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts?.cancelMsg && message === opts.cancelMsg) this._send({ type: 'importStatus', status: 'cancelled', source, fromModal });
      else this._send({ type: 'importStatus', status: 'error', source, fromModal, message });
    }
  }

  private async _refreshUsage(email: string): Promise<void> {
    const prevTier = this._handlers.getUsageSnapshot?.(email)?.tierId;
    try {
      const snap = await this._handlers.refreshOneUsage?.(email);
      if (!snap) {
        const err = this._handlers.getUsageError?.(email);
        if (err) this._toast('error', t('refreshOneFailed', email, err));
        this._pushAccounts();
        return;
      }
      const prevLabel = prevTier ? displayTierLabel(prevTier) : '';
      const nextLabel = snap.tierId ? displayTierLabel(snap.tierId) : '';
      this._pushAccounts();
      if (prevLabel && nextLabel && prevLabel !== nextLabel) {
        this._toast('info', t('refreshTierChanged', email, prevLabel, nextLabel));
      } else if (snap.loadError) {
        this._toast('warning', t('refreshOnePartial', email, snap.loadError));
      } else {
        this._toast('success', t('refreshOneSuccess', email, nextLabel || t('ui.unknown'), snap.minRemainingPercent));
      }
    } finally { this._send({ type: 'refreshDone', scope: 'one', email }); }
  }

  private async _refreshAllUsage(): Promise<void> {
    if (this._handlers.isRefreshInFlight?.()) { this._send({ type: 'refreshDone', scope: 'all' }); this._toast('info', t('refreshInProgress')); logInfo('usage.refresh.skip.inflight'); return; }
    try {
      const result = await this._handlers.refreshAllWithProgress?.((done, total) => { if (total > 0) this._send({ type: 'refreshProgress', done, total }); });
      this._pushAccounts();
      if (result && result.total > 0) {
        if (result.errorCount === 0) this._toast('success', t('refreshedQuota', result.successCount));
        else if (result.successCount === 0) this._toast('error', t('refreshAllFailed', result.errorCount, result.lastError));
        else this._toast('warning', t('refreshPartial', result.successCount, result.errorCount));
      }
    } finally { this._send({ type: 'refreshDone', scope: 'all' }); }
  }

  private async _commitNewAccount(account: import('./types').StoredAccount, okMsg: string, failMsg: string): Promise<void> {
    const prevBadge = (() => {
      const existing = accountStore.getByEmail(account.email);
      return existing ? getAccountChannelBadge(existing) : null;
    })();
    if (!accountStore.add(account)) { notifyUi('error', failMsg); return; }
    const saved = accountStore.getByEmail(account.email);
    const mergedToDual = prevBadge === 'personal' && saved && getAccountChannelBadge(saved) === 'dual';
    await this._context.globalState.update('currentEmail', account.email);
    this._pushAccounts();
    notifyUi('success', mergedToDual ? t('accountUpgradedDual', account.email) : okMsg);
    void this._refreshUsage(account.email);
  }

  private async _handleMessage(msg: WebviewMessage): Promise<void> {
    if (!msg || typeof msg !== 'object') return;
    const msgType = typeof msg.type === 'string' ? msg.type : '', email = typeof msg.email === 'string' ? msg.email : '';
    logInfo('msg.in', { type: msgType, email });

    try {
    switch (msgType) {
      case 'oauthLogin': {
        const rawCh = typeof msg.channel === 'string' ? msg.channel : '';
        const channel: OAuthChannelChoice | undefined = rawCh === 'personal' || rawCh === 'gcp' || rawCh === 'unified' ? rawCh : undefined;
        void runOAuthUiFlow({
          openBrowser: msg.openBrowser !== false, copyUrl: msg.copyUrl === true, channel,
          post: (m) => this._send(m), notify: (st, text) => notifyUi(st, text),
          onAccount: (account) => this._commitNewAccount(account, t('accountAdded', account.email), t('loginFailed', 'Failed to persist account')),
        });
        break;
      }
      case 'oauthCopyUrl':
        if (await copyActiveOAuthUrl()) { this._send({ type: 'oauthUrlCopied' }); notifyUi('success', t('oauthUrlCopiedToast')); }
        else this._send({ type: 'oauthCallbackError', message: t('oauthSessionMissing') });
        break;
      case 'oauthOpenBrowser': if (!(await openActiveOAuthBrowser())) this._send({ type: 'oauthCallbackError', message: t('oauthSessionMissing') }); break;
      case 'oauthSubmitCallback':
        try { await submitActiveOAuthCallback(typeof msg.callbackUrl === 'string' ? msg.callbackUrl : ''); }
        catch (err) { this._send({ type: 'oauthCallbackError', message: err instanceof Error ? err.message : String(err) }); }
        break;
      case 'oauthCancel': cancelActiveOAuthSession(); this._send({ type: 'oauthSession', active: false }); break;
      case 'importLocal':
        this._send({ type: 'authWait', action: 'local', active: true });
        try { const preview = await previewLocalAccount(accountStore.getAll().map((a) => a.email)); this._send({ type: 'localImportPreview', email: preview.email, exists: preview.exists, tokenExpired: preview.tokenExpired }); }
        catch (err) { notifyUi('error', t('detectFailed', err instanceof Error ? err.message : String(err))); }
        finally { this._send({ type: 'authWait', action: 'local', active: false }); }
        break;
      case 'confirmImport':
        try { const account = confirmImport(); if (account) await this._commitNewAccount(account, t('accountImported', account.email), t('importFailed', 'Failed to persist account')); }
        catch (err) { notifyUi('error', t('importFailed', err instanceof Error ? err.message : String(err))); }
        break;
      case 'cancelImport': cancelImport(); break;
      case 'importFromCockpitTools': await this._runImportAction('Cockpit Tools', () => importService.importFromCockpitTools()); break;
      case 'importFromAntigravityManager': await this._runImportAction('Antigravity Manager', () => importService.importFromAntigravityManager()); break;
      case 'importFromJsonFile': await this._runImportAction(t('impSourceLocalFile'), () => importService.importFromJsonFile(), { fromModal: true, cancelMsg: t('impNoFileSelected') }); break;
      case 'importFromText': await this._runImportAction(t('impSourceSmartText'), () => importService.importFromText(typeof msg.text === 'string' ? msg.text : ''), { fromModal: true }); break;
      case 'removeAccount':
        if (email) {
          if (accountStore.remove(email)) {
            const cur = this._context.globalState.get<string>('currentEmail') || '';
            if (cur && cur.toLowerCase() === email.toLowerCase()) await this._context.globalState.update('currentEmail', '');
          }
          this._pushAccounts();
        }
        break;
      case 'setCurrentAccount':
        if (email) { if (this._handlers.requestSwitch) await this._handlers.requestSwitch(email); else { logWarn('switch.noHandler', { email }); this._send({ type: 'switchResult', ok: false }); } }
        break;
      case 'getSettings': this._pushSettings(); break;
      case 'privacyChanged': {
        const enabled = msg.enabled === true;
        await this._context.globalState.update('privacyMode', enabled); this._handlers.onPrivacyChanged?.(enabled); this._send({ type: 'privacyMode', enabled });
        break;
      }
      case 'openSettings': this._send({ type: 'openSettings' }); break;
      case 'openStatsPanel': {
        const tab = typeof msg.tab === 'string' && msg.tab ? msg.tab : undefined, account = typeof msg.account === 'string' && msg.account ? msg.account : undefined;
        void vscode.commands.executeCommand('antigravityKite.openLogPanel', account ? { tab: tab || 'tokens', account } : tab);
        break;
      }
      case 'getCdpStatus': await this._pushCdpStatus(); break;
      case 'enableCdp': { const r = await enableCdp(this._context); if (!r.ok) { notifyUi('error', t('gateEnableFailed') + (r.error || '')); await this._pushCdpStatus(); } break; }
      case 'saveSettings': await this._saveSettings((msg.settings && typeof msg.settings === 'object') ? msg.settings as Record<string, unknown> : {}, msg.silent === true); break;
      case 'exportAccounts': await this._exportAccounts(); break;
      case 'batchExport': { const emails = cleanNonEmptyStrings(msg.emails); if (emails.length) await this._exportAccounts(emails); break; }
      case 'toggleDisabled': if (email) { const acct = accountStore.getByEmail(email); if (acct) { accountStore.setDisabled(email, !acct.disabled); this._pushAccounts(); } } break;
      case 'refreshAll': this._pushAccounts(); this._toast('info', t('refreshingQuota')); void this._refreshAllUsage(); break;
      case 'refreshUsage': if (email) void this._refreshUsage(email); break;
      case 'updateTag': if (email && Array.isArray(msg.tags)) { accountStore.update(email, { tags: msg.tags.filter((x): x is string => typeof x === 'string') }); this._pushAccounts(); } break;
      case 'batchTag': {
        const emails = cleanNonEmptyStrings(msg.emails);
        if (emails.length && Array.isArray(msg.tags)) { accountStore.batchUpdateTags(emails, msg.tags.filter((x): x is string => typeof x === 'string')); this._pushAccounts(); this._toast('success', t('tagsUpdated', emails.length)); }
        break;
      }
      case 'deleteTag': {
        const tag = typeof msg.tag === 'string' ? msg.tag.trim() : '';
        if (tag) { const affected = accountStore.removeTagEverywhere(tag); this._pushAccounts(); this._toast('success', t('tagDeleted', tag, affected)); }
        break;
      }
      case 'batchDelete': {
        const emails = cleanNonEmptyStrings(msg.emails);
        if (emails.length) {
          accountStore.removeMany(emails);
          const cur = this._context.globalState.get<string>('currentEmail') || '';
          if (cur && emails.some((e) => e.toLowerCase() === cur.toLowerCase())) await this._context.globalState.update('currentEmail', '');
          this._pushAccounts(); this._toast('success', t('accountsDeleted', emails.length));
        }
        break;
      }
      case 'batchEnable':
      case 'batchDisable': {
        const emails = cleanNonEmptyStrings(msg.emails);
        if (emails.length) {
          const disable = msgType === 'batchDisable';
          accountStore.setDisabledMany(emails, disable); this._pushAccounts();
          this._toast('success', disable ? t('accountsDisabled', emails.length) : t('accountsEnabled', emails.length));
        }
        break;
      }
      case 'webviewReady':
        this._webviewReady = true; this._pushAccounts(); this._pushSettings(); this.refreshStatsSummary(false);
        if (this._view) for (const q of this._outbox.splice(0)) void this._view.webview.postMessage(q);
        break;
      case 'askResult': this._askResolvers.get(String(msg.id))?.(msg.ok === true); break;
      case 'webviewError': notifyUi('error', `Webview Error: ${String(msg.message || '')} (Line ${String(msg.line ?? 0)}, Col ${String(msg.col ?? 0)})\n${String(msg.stack || '')}`); break;
      default: logWarn('msg.unknown', { type: msgType }); break;
    }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logError('msg.handle.fail', { type: msgType, error: errMsg });
      this._toast('error', errMsg);
    }
  }

  public _getHtmlForWebview(webview: vscode.Webview): string {
    const baseDir = this._extensionUri?.fsPath || path.resolve(__dirname, '..');
    const htmlPath = path.join(baseDir, 'resources', 'webview', 'sidebar.html');
    let template = _htmlTemplateCache.get(htmlPath);
    if (!template) { template = fs.readFileSync(htmlPath, 'utf8'); _htmlTemplateCache.set(htmlPath, template); }
    const nonce = crypto.randomBytes(16).toString('base64');
    const cssUri = String(webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'resources', 'webview', 'main.css')));
    const jsUri = String(webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'resources', 'webview', 'sidebar.js')));
    const i18nJson = JSON.stringify(localeBundle('ui.')).replace(/</g, '\\u003c');
    return template
      .split('{{LANG}}').join(getLang() === 'zh' ? 'zh-CN' : 'en')
      .split('{{CSP_SOURCE}}').join(webview.cspSource).split('{{NONCE}}').join(nonce)
      .split('{{CSS_URI}}').join(cssUri).split('{{JS_URI}}').join(jsUri).split('{{I18N_JSON}}').join(i18nJson);
  }
}
