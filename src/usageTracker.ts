/**
 * 用量统计追踪器（globalState 轻汇总 + 共享目录 quota-history.json 独立持久化 + 按邮箱 O(1) 历史分桶索引）
 */
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import { getSharedStorageDir } from './storage';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { logError, logInfo, logWarn } from './logger';

export interface AccountStats { switchToCount: number; usedPct: number; lastCheckTs: number; tierId?: string; }
export interface QuotaPoolsSnapshot { claude?: number | null; gemini?: number | null; argon?: number | null; }
export interface QuotaHistoryEntry { ts: number; email: string; remaining: number; delta: number; tierId?: string; pools?: QuotaPoolsSnapshot; }
export interface PoolStats { totalSwitches: number; totalRefreshes: number; sessionStartTs: number; lastResetDate: string; accounts: Record<string, AccountStats>; }
export interface StatsSummary {
  totalSwitches: number; totalRefreshes: number; avgUsedPct: number; totalUsedPct: number;
  accountCount: number; sessionStartTs: number; date: string; perAccount: Record<string, AccountStats>;
}

const STORAGE_KEY = 'usageTracker.stats';
const LEGACY_HISTORY_KEY = 'usageTracker.quotaHistory';
const HISTORY_FILE = 'quota-history.json';
const MAX_HISTORY = 10000;
const POOL_KEYS = ['claude', 'gemini', 'argon'] as const;

let _todayStrCache = '', _todayStartMs = 0, _todayEndMs = 0;
function todayStr(): string {
  const now = Date.now();
  if (now >= _todayStartMs && now < _todayEndMs) return _todayStrCache;
  const d = new Date(now), y = d.getFullYear(), m = d.getMonth(), day = d.getDate();
  _todayStartMs = new Date(y, m, day).getTime();
  _todayEndMs = new Date(y, m, day + 1).getTime();
  return (_todayStrCache = `${y}-${m + 1 < 10 ? '0' : ''}${m + 1}-${day < 10 ? '0' : ''}${day}`);
}

function normalizePools(raw: unknown): QuotaPoolsSnapshot | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>, out: QuotaPoolsSnapshot = {};
  let hasAny = false;
  for (const key of POOL_KEYS) {
    const v = r[key];
    if (typeof v === 'number' && Number.isFinite(v)) { out[key] = Math.round(v); hasAny = true; }
    else if (v === null) out[key] = null;
  }
  return hasAny ? out : undefined;
}

const formatPoolSig = (pools?: QuotaPoolsSnapshot): string => (pools ? `${pools.claude ?? ''}:${pools.gemini ?? ''}:${pools.argon ?? ''}` : '');

function parseValidHistory(items: unknown[]): QuotaHistoryEntry[] {
  const out: QuotaHistoryEntry[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Partial<QuotaHistoryEntry>;
    if (typeof e.ts !== 'number' || !Number.isFinite(e.ts) || typeof e.email !== 'string' || !e.email || typeof e.remaining !== 'number' || !Number.isFinite(e.remaining)) continue;
    const pools = normalizePools(e.pools);
    out.push({
      ts: e.ts, email: e.email, remaining: e.remaining,
      delta: typeof e.delta === 'number' && Number.isFinite(e.delta) ? e.delta : 0,
      ...(typeof e.tierId === 'string' && e.tierId ? { tierId: e.tierId } : {}),
      ...(pools ? { pools } : {}),
    });
  }
  return out;
}

export class UsageTracker {
  private _ctx: vscode.ExtensionContext;
  private _stats: PoolStats;
  private _dirty = false;
  private _saveTimer: NodeJS.Timeout | null = null;
  private _quotaHistory: QuotaHistoryEntry[] = [];
  private _lastQuotaMap = new Map<string, number>();
  private _lastPoolSigMap = new Map<string, string>();
  private _byEmailHistory = new Map<string, QuotaHistoryEntry[]>();
  private _indexedLen = 0;
  private _historyDirty = false;
  private _historySaveTimer: NodeJS.Timeout | null = null;
  private _historyListeners = new Set<() => void>();
  private _historyLoadHealthy = true;
  private _disposed = false;

  constructor(ctx: vscode.ExtensionContext) {
    this._ctx = ctx;
    const saved = ctx.globalState.get<PoolStats>(STORAGE_KEY);
    this._stats = saved?.lastResetDate ? saved : { totalSwitches: 0, totalRefreshes: 0, sessionStartTs: Date.now(), lastResetDate: todayStr(), accounts: {} };
    this._maybeResetDaily();
    this._loadHistoryOnce();
  }

  private _historyPath(): string { return path.join(getSharedStorageDir(), HISTORY_FILE); }

  private _pushToBucket(entry: QuotaHistoryEntry): void {
    let list = this._byEmailHistory.get(entry.email);
    if (!list) { list = []; this._byEmailHistory.set(entry.email, list); }
    list.push(entry);
  }

  private _rebuildEmailIndex(): void {
    this._byEmailHistory.clear();
    for (let i = 0; i < this._quotaHistory.length; i++) this._pushToBucket(this._quotaHistory[i]);
    this._indexedLen = this._quotaHistory.length;
  }

  private _syncEmailIndex(): void {
    const len = this._quotaHistory.length;
    if (this._indexedLen === len) return;
    if (this._indexedLen < len) {
      for (let i = this._indexedLen; i < len; i++) this._pushToBucket(this._quotaHistory[i]);
      this._indexedLen = len;
    } else this._rebuildEmailIndex();
  }

  private _loadHistoryOnce(): void {
    const historyPath = this._historyPath(), disk = readJsonFileSafe<unknown>(historyPath);
    const legacy = this._ctx.globalState.get<unknown>(LEGACY_HISTORY_KEY);
    const hasLegacy = Array.isArray(legacy), legacyEntries = hasLegacy ? parseValidHistory(legacy) : [];

    if (disk.status === 'error' || (disk.status === 'ok' && !Array.isArray(disk.data))) {
      this._historyLoadHealthy = false;
      this._quotaHistory = [];
      logError('usageTracker.history.loadFail', { file: historyPath, error: disk.status === 'error' ? disk.error : 'quota-history.json root is not an array' });
    } else {
      this._historyLoadHealthy = true;
      const isDiskOk = disk.status === 'ok';
      this._quotaHistory = isDiskOk ? parseValidHistory(disk.data as unknown[]).slice(-MAX_HISTORY) : (hasLegacy ? legacyEntries.slice(-MAX_HISTORY) : []);
      if (hasLegacy) {
        let shouldWrite = !isDiskOk && this._quotaHistory.length > 0;
        if (isDiskOk && legacyEntries.length > 0) {
          const seen = new Set(this._quotaHistory.map((e) => `${e.ts}:${e.email}`));
          for (const e of legacyEntries) {
            const k = `${e.ts}:${e.email}`;
            if (!seen.has(k)) { seen.add(k); this._quotaHistory.push(e); shouldWrite = true; }
          }
          if (shouldWrite) {
            this._quotaHistory.sort((a, b) => a.ts - b.ts);
            if (this._quotaHistory.length > MAX_HISTORY) this._quotaHistory = this._quotaHistory.slice(-MAX_HISTORY);
          }
        }
        if (!shouldWrite || this._writeHistorySync()) {
          void this._ctx.globalState.update(LEGACY_HISTORY_KEY, undefined);
          if (!isDiskOk && this._quotaHistory.length > 0) logInfo('usageTracker.history.migrated', { count: this._quotaHistory.length, file: historyPath });
        }
      }
    }

    for (let i = this._quotaHistory.length - 1; i >= 0; i--) {
      const e = this._quotaHistory[i];
      if (!this._lastQuotaMap.has(e.email)) this._lastQuotaMap.set(e.email, e.remaining);
      if (e.pools && !this._lastPoolSigMap.has(e.email)) this._lastPoolSigMap.set(e.email, formatPoolSig(e.pools));
    }
    this._rebuildEmailIndex();
  }

  private _writeHistorySync(): boolean {
    const historyPath = this._historyPath();
    try {
      withFileLockSync(historyPath, () => {
        if (!this._historyLoadHealthy) {
          const check = readJsonFileSafe<unknown>(historyPath);
          if (check.status === 'error' || (check.status === 'ok' && !Array.isArray(check.data))) {
            const bakPath = path.join(path.dirname(historyPath), `quota-history.corrupt.${Date.now()}.bak`);
            fs.copyFileSync(historyPath, bakPath);
            logWarn('usageTracker.history.corruptBackup', { backup: bakPath });
          }
          this._historyLoadHealthy = true;
        }
        atomicWriteJsonSync(historyPath, this._quotaHistory, 0o600, true);
      });
      return true;
    } catch (err) {
      logError('usageTracker.history.saveFail', { file: historyPath, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  addHistoryListener(cb: () => void): { dispose(): void } {
    this._historyListeners.add(cb);
    return { dispose: () => { this._historyListeners.delete(cb); } };
  }

  private _notify(): void {
    for (const cb of this._historyListeners) { try { cb(); } catch (e) { logWarn('usageTracker.listener.fail', e instanceof Error ? e.message : String(e)); } }
  }

  recordSwitch(email: string): void { this._maybeResetDaily(); this._stats.totalSwitches++; this._ensureAccount(email).switchToCount++; this._debounceSave(); }
  recordRefresh(): void { this._maybeResetDaily(); this._stats.totalRefreshes++; this._debounceSave(); }

  recordUsage(email: string, minRemainingPercent: number, tierId?: string, pools?: QuotaPoolsSnapshot): void {
    if (!Number.isFinite(minRemainingPercent)) return;
    this._maybeResetDaily();
    const acct = this._ensureAccount(email);
    acct.usedPct = Math.max(0, 100 - minRemainingPercent); acct.lastCheckTs = Date.now(); acct.tierId = tierId;

    const remaining = Math.round(minRemainingPercent), normalizedPools = normalizePools(pools), poolSig = formatPoolSig(normalizedPools);
    const last = this._lastQuotaMap.get(email), lastPoolSig = this._lastPoolSigMap.get(email) ?? '';
    if (last === undefined || last !== remaining || (poolSig !== '' && lastPoolSig !== poolSig)) {
      this._syncEmailIndex();
      const entry: QuotaHistoryEntry = { ts: Date.now(), email, remaining, delta: last !== undefined ? remaining - last : 0, tierId, ...(normalizedPools ? { pools: normalizedPools } : {}) };
      this._quotaHistory.push(entry);
      this._pushToBucket(entry);
      if (this._quotaHistory.length > MAX_HISTORY) {
        const drop = this._quotaHistory.length - MAX_HISTORY;
        for (let i = 0; i < drop; i++) {
          const em = this._quotaHistory[i].email, b = this._byEmailHistory.get(em);
          if (b) { b.shift(); if (b.length === 0) this._byEmailHistory.delete(em); }
        }
        this._quotaHistory.splice(0, drop);
      }
      this._indexedLen = this._quotaHistory.length;
      this._lastQuotaMap.set(email, remaining);
      if (poolSig) this._lastPoolSigMap.set(email, poolSig);
      this._debounceHistorySave();
      this._notify();
    }
    this._debounceSave();
  }

  getStats(): PoolStats {
    this._maybeResetDaily();
    const accounts: Record<string, AccountStats> = {};
    for (const k in this._stats.accounts) accounts[k] = { ...this._stats.accounts[k] };
    return { ...this._stats, accounts };
  }

  getSummary(): StatsSummary {
    this._maybeResetDaily();
    const s = this._stats;
    let totalUsedPct = 0, accountCount = 0;
    for (const k in s.accounts) if (s.accounts[k].lastCheckTs > 0) { totalUsedPct += s.accounts[k].usedPct; accountCount++; }
    return {
      totalSwitches: s.totalSwitches, totalRefreshes: s.totalRefreshes,
      avgUsedPct: accountCount > 0 ? Math.round(totalUsedPct / accountCount) : 0,
      totalUsedPct: Math.round(totalUsedPct), accountCount, sessionStartTs: s.sessionStartTs, date: s.lastResetDate, perAccount: s.accounts,
    };
  }

  getQuotaHistory(email?: string, limit = 200): QuotaHistoryEntry[] {
    if (limit <= 0) return [];
    if (!email) return this._quotaHistory.slice(-limit);
    this._syncEmailIndex();
    return this._byEmailHistory.get(email)?.slice(-limit) ?? [];
  }

  clearQuotaHistory(email?: string): void {
    if (email) {
      this._quotaHistory = this._quotaHistory.filter((e) => e.email !== email);
      this._lastQuotaMap.delete(email); this._lastPoolSigMap.delete(email); this._byEmailHistory.delete(email);
    } else {
      this._quotaHistory = []; this._lastQuotaMap.clear(); this._lastPoolSigMap.clear(); this._byEmailHistory.clear();
    }
    this._indexedLen = this._quotaHistory.length;
    if (this._historySaveTimer) { clearTimeout(this._historySaveTimer); this._historySaveTimer = null; }
    this._historyDirty = !this._writeHistorySync();
    this._notify();
  }

  getHistoryEmails(): string[] { this._syncEmailIndex(); return Array.from(this._byEmailHistory.keys()); }

  private _debounceSave(): void {
    if (this._disposed) return;
    this._dirty = true;
    if (!this._saveTimer) this._saveTimer = setTimeout(() => { this._saveTimer = null; if (this._dirty) { this._dirty = false; void this._ctx.globalState.update(STORAGE_KEY, this._stats); } }, 2000);
  }

  private _debounceHistorySave(): void {
    if (this._disposed) return;
    this._historyDirty = true;
    if (!this._historySaveTimer) this._historySaveTimer = setTimeout(() => { this._historySaveTimer = null; if (this._historyDirty) this._historyDirty = !this._writeHistorySync(); }, 3000);
  }

  private _maybeResetDaily(): void {
    const today = todayStr();
    if (this._stats.lastResetDate === today) return;
    this._stats.totalSwitches = 0; this._stats.totalRefreshes = 0; this._stats.accounts = {}; this._stats.lastResetDate = today;
    this._debounceSave();
  }

  private _ensureAccount(email: string): AccountStats { return (this._stats.accounts[email] ??= { switchToCount: 0, usedPct: 0, lastCheckTs: 0 }); }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._historySaveTimer) { clearTimeout(this._historySaveTimer); this._historySaveTimer = null; }
    if (this._dirty) { this._dirty = false; void this._ctx.globalState.update(STORAGE_KEY, this._stats); }
    if (this._historyDirty) this._historyDirty = !this._writeHistorySync();
    this._historyListeners.clear();
  }
}

export function extractPoolsFromModels(models: ReadonlyArray<{ modelId: string; remainingPercent: number }>): QuotaPoolsSnapshot | undefined {
  const out: QuotaPoolsSnapshot = { claude: null, gemini: null, argon: null };
  let hasAny = false;
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    if (typeof m.remainingPercent !== 'number' || !Number.isFinite(m.remainingPercent)) continue;
    const colon = m.modelId.indexOf(':');
    if (colon <= 0) continue;
    const fam = m.modelId.slice(0, colon) as typeof POOL_KEYS[number], win = m.modelId.slice(colon + 1);
    if ((fam !== 'claude' && fam !== 'gemini' && fam !== 'argon') || (win !== '5h' && win !== 'weekly')) continue;
    const pct = Math.round(m.remainingPercent), cur = out[fam];
    out[fam] = cur === null || cur === undefined || pct < cur ? pct : cur;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}
