/** 配额编排器：本机官方 LS 优先 + 低频按需同步 + 失焦休眠 + 串行错峰手动刷新 */
import * as vscode from 'vscode';
import * as accountStore from './accountStore';
import { readActiveAccount } from './geminiFiles';
import { readLocalExternalQuotaSnapshot } from './importService';
import { extractPoolsFromModels, UsageTracker } from './usageTracker';
import * as usageService from './usageService';
import { AccountHealth, StoredAccount, UsageSnapshot } from './types';
import { t } from './i18n';
import { logInfo, logWarn } from './logger';
import { notifyUi } from './uiChannel';

const HEALTH_STALE_MS = 60 * 60 * 1000, IDLE_UNFOCUSED_PAUSE_MS = 30 * 60 * 1000;
const STALE_LOCAL_RESET_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MANUAL_JITTER_MIN_MS = 1200, MANUAL_JITTER_MAX_MS = 2500;
export type QuotaRefreshScope = 'active' | 'manual';
export const normalizeRefreshScope = (v: unknown): QuotaRefreshScope => (v === 'manual' ? 'manual' : 'active');

export function resolveEffectiveUsage(snapshot: UsageSnapshot | undefined, nowMs = Date.now()): UsageSnapshot | undefined {
  if (!snapshot || !Array.isArray(snapshot.models) || snapshot.models.length === 0) return snapshot;
  // 超过 24 小时未同步的陈旧缓存不再本地伪造 100% 回血，避免旧数据冒充实时满血状态
  if (typeof snapshot.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt) && nowMs - snapshot.updatedAt > STALE_LOCAL_RESET_MAX_AGE_MS) {
    return snapshot;
  }
  let changed = false;
  const nextModels = snapshot.models.map((m) => {
    if (m.remainingPercent < 100 && m.resetTime) {
      const ts = Date.parse(m.resetTime);
      if (Number.isFinite(ts) && ts <= nowMs) { changed = true; return { ...m, remainingPercent: 100 }; }
    }
    return m;
  });
  if (!changed) return snapshot;
  return { ...snapshot, minRemainingPercent: Math.min(...nextModels.map((m) => m.remainingPercent)), models: nextModels };
}

export interface QuotaUiBridge {
  onUsageUpdated?: (email: string, snapshot: UsageSnapshot) => void; onUsageError?: (email: string, error: string) => void;
  onHealthUpdated?: (email: string, health: AccountHealth) => void; onAccountsRefreshNeeded?: () => void; onTrackerChanged?: () => void;
}
export interface QuotaOrchestratorOptions { sleepFn?: (ms: number) => Promise<void>; focusResumeDelayMs?: number; }

export class QuotaOrchestrator implements vscode.Disposable {
  private readonly _sleepFn: (ms: number) => Promise<void>; private readonly _focusResumeDelayMs: number;
  private readonly _usageCache = new Map<string, UsageSnapshot>(); private readonly _usageErrors = new Map<string, string>();
  private readonly _inFlightByEmail = new Map<string, Promise<UsageSnapshot | null>>();
  private _usageCacheLastRefresh = 0; private _refreshAllInFlight = false; private _disposed = false; private _unfocusedSince: number | null = null;
  private _quotaRefreshTimer: NodeJS.Timeout | null = null; private _startupUsageTimer: NodeJS.Timeout | null = null;
  private _focusResumeTimer: NodeJS.Timeout | null = null; private _postSwitchTimer: NodeJS.Timeout | null = null;
  private _windowStateSub?: vscode.Disposable;

  constructor(private readonly _context: vscode.ExtensionContext, private readonly _usageTracker: UsageTracker, private readonly _bridge: QuotaUiBridge = {}, opts: QuotaOrchestratorOptions = {}) {
    this._sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this._focusResumeDelayMs = opts.focusResumeDelayMs ?? (opts.sleepFn ? 5 : 1200);
    const saved = _context.globalState.get<Record<string, UsageSnapshot>>('usageCache');
    if (saved) for (const [email, snap] of Object.entries(saved)) this._usageCache.set(email.toLowerCase(), snap);
    this._usageCacheLastRefresh = _context.globalState.get<number>('usageCacheTs') || 0;
    this._initWindowFocusTracking();
  }

  getUsage(email: string): UsageSnapshot | undefined { return email ? resolveEffectiveUsage(this._usageCache.get(email.toLowerCase())) : undefined; }
  getUsageError(email: string): string | undefined { return email ? this._usageErrors.get(email.toLowerCase()) : undefined; }
  isRefreshInFlight(): boolean { return this._refreshAllInFlight; }
  isCacheStale(): boolean { return this._isTargetStale(); }
  _setUnfocusedSinceForTest(ts: number | null): void { this._unfocusedSince = ts; }

  async ingestExternalSnapshots(snapshots?: Record<string, UsageSnapshot>): Promise<number> {
    if (!snapshots || typeof snapshots !== 'object') return 0;
    let applied = 0;
    for (const [rawEmail, snap] of Object.entries(snapshots)) {
      if (!snap || !Array.isArray(snap.models) || snap.models.length === 0) continue;
      const cacheKey = rawEmail.trim().toLowerCase();
      if (!cacheKey) continue;
      const prev = this._usageCache.get(cacheKey);
      const prevTs = typeof prev?.updatedAt === 'number' && Number.isFinite(prev.updatedAt) ? prev.updatedAt : 0;
      const nextTs = typeof snap.updatedAt === 'number' && Number.isFinite(snap.updatedAt) ? snap.updatedAt : Date.now();
      if (prev && prev.models.length > 0 && prevTs >= nextTs) continue;
      this._usageCache.set(cacheKey, snap);
      this._usageErrors.delete(cacheKey);
      this._bridge.onUsageUpdated?.(rawEmail, resolveEffectiveUsage(snap) ?? snap);
      applied++;
    }
    if (applied > 0) {
      this._usageCacheLastRefresh = Date.now();
      await this._saveUsageCache();
      logInfo('usage.ingest.external', { applied });
    }
    return applied;
  }

  async refreshOneAccountUsage(email: string, opts: { batch?: boolean; localLsOnly?: boolean } = {}): Promise<UsageSnapshot | null> {
    const lower = email.toLowerCase();
    const allowDisabled = !opts.batch && !opts.localLsOnly;
    const account = accountStore.getAll().find((a) => a.email.toLowerCase() === lower && (allowDisabled || !a.disabled));
    if (!account) return null;
    const cacheKey = account.email.toLowerCase();
    const dedupKey = `${cacheKey}:${opts.localLsOnly ? 'ls' : 'full'}`;
    const existing = this._inFlightByEmail.get(dedupKey);
    if (existing) return existing;
    const task = this._runRefreshOneAccountUsage(account, cacheKey, opts).finally(() => {
      if (this._inFlightByEmail.get(dedupKey) === task) this._inFlightByEmail.delete(dedupKey);
    });
    this._inFlightByEmail.set(dedupKey, task);
    return task;
  }

  private async _runRefreshOneAccountUsage(account: StoredAccount, cacheKey: string, opts: { batch?: boolean; localLsOnly?: boolean }): Promise<UsageSnapshot | null> {
    const isActive = this._isCurrentActiveEmail(account.email);
    const prevSnap = this._usageCache.get(cacheKey);
    const forceTierRefresh = !opts.batch || Boolean(prevSnap?.loadError);
    const t0 = Date.now();
    logInfo('usage.refresh.start', { email: account.email, isActive, forceTierRefresh, localLsOnly: Boolean(opts.localLsOnly) });

    try {
      let snapshot: UsageSnapshot | null = null;
      let source: 'localLs' | 'localExternal' | 'cloud' = 'cloud';
      if (isActive) {
        snapshot = await usageService.fetchUsageFromLocalLs(account.email);
        if (snapshot) source = 'localLs';
        else if (opts.localLsOnly) {
          const extSnap = readLocalExternalQuotaSnapshot(account.email);
          const prevTs = typeof prevSnap?.updatedAt === 'number' && Number.isFinite(prevSnap.updatedAt) ? prevSnap.updatedAt : 0;
          const extTs = typeof extSnap?.updatedAt === 'number' && Number.isFinite(extSnap.updatedAt) ? extSnap.updatedAt : 0;
          if (extSnap && extTs > prevTs) {
            snapshot = extSnap;
            source = 'localExternal';
          } else {
            logInfo('usage.refresh.skip.local_ls_unavailable', { email: account.email });
            return null;
          }
        }
      } else if (opts.localLsOnly) {
        return null;
      }
      if (!snapshot) {
        snapshot = await usageService.fetchUsage(account, {
          existingTierId: prevSnap?.tierId,
          existingCredits: prevSnap?.availableAICredits,
          existingTierCheckedAt: prevSnap?.tierCheckedAt,
          forceTierRefresh,
        });
      }
      if (prevSnap?.tierId && snapshot.tierId && prevSnap.tierId !== snapshot.tierId) {
        logInfo('usage.refresh.tierChanged', { email: account.email, from: prevSnap.tierId, to: snapshot.tierId });
      }
      logInfo('usage.refresh.ok', {
        email: account.email, source, tierId: snapshot.tierId || '', models: snapshot.models.length,
        elapsedMs: Date.now() - t0, hasLoadError: Boolean(snapshot.loadError),
      });
      this._usageCache.set(cacheKey, snapshot);
      this._usageCacheLastRefresh = Date.now();
      this._usageErrors.delete(cacheKey);
      if (account.health && account.health.status !== 'ok') accountStore.update(account.email, { health: undefined });
      if (!opts.batch) await this._saveUsageCache();
      this._usageTracker.recordRefresh();
      this._usageTracker.recordUsage(account.email, snapshot.minRemainingPercent, snapshot.tierId, extractPoolsFromModels(snapshot.models));
      this._bridge.onUsageUpdated?.(account.email, resolveEffectiveUsage(snapshot) ?? snapshot);
      if (!opts.batch) this._bridge.onTrackerChanged?.();
      return snapshot;
    } catch (err) {
      const msg = usageService.describeError(err);
      logWarn('usage.refresh.fail', { email: account.email, elapsedMs: Date.now() - t0, error: msg });
      this._usageErrors.set(cacheKey, msg);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const health: AccountHealth = { status: usageService.classifyAccountError(rawMsg), checkedAt: new Date().toISOString(), detail: rawMsg.slice(0, 300) };
      if (health.status === 'auth_invalid' || health.status === 'banned') this._persistHealthIfChanged(account.email, health);
      this._bridge.onUsageError?.(account.email, msg);
      return null;
    }
  }

  schedulePostSwitchRefresh(email: string, initialDelayMs = 3500, retryDelayMs = 4500): void {
    if (this._disposed || !email) return;
    if (this._postSwitchTimer) { clearTimeout(this._postSwitchTimer); this._postSwitchTimer = null; }
    const targetLower = email.trim().toLowerCase();
    const runAttempt = (attempt: number) => {
      if (this._disposed || this._currentActiveEmailLower() !== targetLower) return;
      void this.refreshOneAccountUsage(email, { localLsOnly: true }).then((snap) => {
        if (!snap && attempt === 0 && !this._disposed && this._currentActiveEmailLower() === targetLower) {
          this._postSwitchTimer = setTimeout(() => { this._postSwitchTimer = null; runAttempt(1); }, retryDelayMs);
        }
      });
    };
    this._postSwitchTimer = setTimeout(() => { this._postSwitchTimer = null; runAttempt(0); }, initialDelayMs);
  }

  async refreshBackgroundCycle(): Promise<void> {
    if (this._disposed || this._quotaRefreshScope() === 'manual') return;
    if (this._unfocusedSince !== null && Date.now() - this._unfocusedSince >= IDLE_UNFOCUSED_PAUSE_MS) {
      logInfo('usage.refresh.skip.idle_unfocused');
      return;
    }
    if (this._refreshAllInFlight) { logInfo('usage.refresh.skip.inflight'); return; }
    const active = this._resolveActiveEnabledAccount();
    if (!active) return;
    this._refreshAllInFlight = true;
    try {
      await this.refreshOneAccountUsage(active.email, { localLsOnly: true });
    } finally {
      this._refreshAllInFlight = false;
    }
  }

  async refreshAllInteractive(): Promise<number> {
    if (this._refreshAllInFlight) { notifyUi('info', t('refreshInProgress')); logInfo('usage.refresh.skip.inflight'); return 0; }
    return (await this.refreshAllWithProgress()).successCount;
  }

  async refreshAllWithProgress(onProgress?: (done: number, total: number) => void): Promise<{ total: number; successCount: number; errorCount: number; lastError: string }> {
    if (this._refreshAllInFlight) { logInfo('usage.refresh.skip.inflight'); return { total: 0, successCount: 0, errorCount: 0, lastError: '' }; }
    this._refreshAllInFlight = true;
    try {
      const accounts = this._listManualBatchTargets(), total = accounts.length;
      let successCount = 0, lastError = '';
      if (total > 0) onProgress?.(0, total);
      for (let i = 0; i < total && !this._disposed; i++) {
        if (i > 0) {
          await this._sleepFn(MANUAL_JITTER_MIN_MS + Math.floor(Math.random() * (MANUAL_JITTER_MAX_MS - MANUAL_JITTER_MIN_MS + 1)));
          if (this._disposed) break;
        }
        const snap = await this.refreshOneAccountUsage(accounts[i].email, { batch: true });
        if (snap) successCount++;
        else lastError = this._usageErrors.get(accounts[i].email.toLowerCase()) || lastError;
        onProgress?.(i + 1, total);
      }
      await this._saveUsageCache(); this._bridge.onAccountsRefreshNeeded?.(); this._bridge.onTrackerChanged?.();
      return { total, successCount, errorCount: total - successCount, lastError };
    } finally { this._refreshAllInFlight = false; }
  }

  applyRefreshInterval(): void {
    if (this._disposed) return;
    if (this._quotaRefreshTimer) { clearInterval(this._quotaRefreshTimer); this._quotaRefreshTimer = null; }
    if (this._quotaRefreshScope() === 'manual') { if (this._startupUsageTimer) { clearTimeout(this._startupUsageTimer); this._startupUsageTimer = null; } return; }
    this._quotaRefreshTimer = setInterval(() => void this.refreshBackgroundCycle(), this._quotaRefreshMs());
  }

  scheduleStartupTasks(): vscode.Disposable {
    this._clearTimers();
    if (this._quotaRefreshScope() !== 'manual') {
      this._startupUsageTimer = setTimeout(() => { this._startupUsageTimer = null; if (!this._disposed && this._isTargetStale()) void this.refreshBackgroundCycle(); }, 2000);
    }
    this.applyRefreshInterval();
    return { dispose: () => this.dispose() };
  }

  dispose(): void { this._disposed = true; this._clearTimers(); this._windowStateSub?.dispose(); this._windowStateSub = undefined; }

  private _initWindowFocusTracking(): void {
    if (vscode.window?.state?.focused === false) this._unfocusedSince = Date.now();
    if (typeof vscode.window?.onDidChangeWindowState !== 'function') return;
    this._windowStateSub = vscode.window.onDidChangeWindowState((state) => {
      if (this._disposed) return;
      if (!state.focused) {
        if (this._unfocusedSince === null) this._unfocusedSince = Date.now();
        if (this._focusResumeTimer) { clearTimeout(this._focusResumeTimer); this._focusResumeTimer = null; }
        return;
      }
      this._unfocusedSince = null;
      if (this._quotaRefreshScope() === 'manual' || !this._isTargetStale()) return;
      if (this._focusResumeTimer) clearTimeout(this._focusResumeTimer);
      this._focusResumeTimer = setTimeout(() => {
        this._focusResumeTimer = null;
        if (!this._disposed && this._isTargetStale()) void this.refreshBackgroundCycle();
      }, this._focusResumeDelayMs);
    });
  }

  private _currentActiveEmailLower(): string { return (this._context.globalState.get<string>('currentEmail') || readActiveAccount() || '').trim().toLowerCase(); }
  private _isCurrentActiveEmail(email: string): boolean { const active = this._currentActiveEmailLower(); return Boolean(active) && email.trim().toLowerCase() === active; }
  private _resolveActiveEnabledAccount(): StoredAccount | undefined { const low = this._currentActiveEmailLower(); return low ? accountStore.getAll().find((a) => !a.disabled && a.email.toLowerCase() === low) : undefined; }
  private _listManualBatchTargets(): StoredAccount[] {
    const activeLower = this._currentActiveEmailLower();
    const now = Date.now();
    const list = accountStore.getAll().filter((a) => !a.disabled && a.health?.status !== 'banned');
    const urgencyRank = (acc: StoredAccount): number => {
      const low = acc.email.toLowerCase();
      if (activeLower && low === activeLower) return 0;
      const snap = this._usageCache.get(low);
      if (!snap || !Array.isArray(snap.models) || snap.models.length === 0) return 1;
      const updatedAt = typeof snap.updatedAt === 'number' && Number.isFinite(snap.updatedAt) ? snap.updatedAt : 0;
      if (updatedAt <= 0 || now - updatedAt >= STALE_LOCAL_RESET_MAX_AGE_MS) return 1;
      const hasExpiredReset = snap.models.some((m) => m.resetTime && Number.isFinite(Date.parse(m.resetTime)) && Date.parse(m.resetTime) <= now);
      return hasExpiredReset ? 1 : 2;
    };
    return list.sort((a, b) => urgencyRank(a) - urgencyRank(b));
  }
  private _isTargetStale(): boolean {
    if (this._quotaRefreshScope() === 'manual') return false;
    const active = this._resolveActiveEnabledAccount();
    const snap = active ? this._usageCache.get(active.email.toLowerCase()) : undefined;
    return Boolean(active) && (!snap?.updatedAt || Date.now() - snap.updatedAt > this._quotaRefreshMs());
  }
  private _clearTimers(): void {
    if (this._quotaRefreshTimer) { clearInterval(this._quotaRefreshTimer); this._quotaRefreshTimer = null; }
    for (const k of ['_startupUsageTimer', '_focusResumeTimer', '_postSwitchTimer'] as const) if (this[k]) { clearTimeout(this[k]!); this[k] = null; }
  }
  private async _saveUsageCache(): Promise<void> {
    const alive = new Set(accountStore.getAll().map((a) => a.email.toLowerCase())), obj: Record<string, UsageSnapshot> = {};
    for (const [k, v] of this._usageCache) {
      if (alive.size === 0 || alive.has(k)) obj[k] = v;
      else { this._usageCache.delete(k); this._usageErrors.delete(k); }
    }
    await Promise.all([
      Promise.resolve(this._context.globalState.update('usageCache', obj)),
      Promise.resolve(this._context.globalState.update('usageCacheTs', this._usageCacheLastRefresh)),
    ]);
  }
  private _quotaRefreshScope(): QuotaRefreshScope { return normalizeRefreshScope(vscode.workspace.getConfiguration('antigravityKite').get<string>('quotaRefreshScope', 'active')); }
  private _quotaRefreshMs(): number {
    const raw = Number(vscode.workspace.getConfiguration('antigravityKite').get<number>('quotaRefreshMinutes', 15));
    return Math.min(120, Math.max(5, Number.isFinite(raw) ? raw : 15)) * 60 * 1000;
  }

  private _persistHealthIfChanged(email: string, health: AccountHealth): void {
    const prev = accountStore.getByEmail(email)?.health;
    if (health.status !== 'ok') logWarn('health.state', { email, status: health.status, detail: health.detail || '' });
    const prevAge = prev?.checkedAt ? Date.parse(prev.checkedAt) : NaN;
    if (
      prev?.status !== health.status ||
      (health.status !== 'ok' && (prev?.detail || '') !== (health.detail || '')) ||
      !Number.isFinite(prevAge) || Date.now() - prevAge > HEALTH_STALE_MS
    ) {
      accountStore.update(email, { health });
    }
    this._bridge.onHealthUpdated?.(email, health);
  }
}
