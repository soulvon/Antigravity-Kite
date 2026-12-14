/**
 * 本地 Token 账本与模型测速归档器
 * - 双源融合：conversations/*.db + conversation_summaries.db，并衔接多针跳跃字节扫描 transcript.jsonl
 * - 内核递归目录监听（Win/macOS）实现零 stat 增量快路径
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AccountTimeline, getAccountTimeline } from './accountTimeline';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { LiveContextSnapshot } from './liveContextMeter';
import { logWarn } from './logger';
import { ModelFamily, getConversationDbSig, normalizeModelIdentity, readConversationStepMeta } from './modelCatalog';
import {
  AccountTokenSummary, CachedCallBucket, CachedConversationEntry, CallScenarioKey, ConvSummaryMeta,
  LedgerFilterSlice, ModelFilterSlice, ScenarioBreakdownItem, ScenarioFilterSlice, SessionExplorerItem,
  SpeedModelEntry, buildTokenLedgerSummary, formatLocalDateKey, formatLocalDateKeySec,
  readConversationDbAnalytics, readConversationSummariesMap,
} from './sqliteAnalytics';
import { getSharedStorageDir } from './storage';

export { formatLocalDateKey };
export type { AccountTokenSummary, CallScenarioKey, LedgerFilterSlice, ModelFilterSlice, ScenarioBreakdownItem, ScenarioFilterSlice, SessionExplorerItem };

const LEDGER_CACHE_FILE = 'token-ledger-v1.json';
const MEMORY_TTL_MS = 25_000;
const UNTAGGED_MODEL = 'untagged';

export type LedgerSourceKind = 'desktop' | 'cli';
export interface TokenPeriodBucket {
  input: number; cacheRead: number; output: number; thinking: number; weighted: number;
  total: number; steps: number; cacheHitPct: number; desktopTotal: number; cliTotal: number;
  costUsd: number; savedByCacheUsd: number;
}
export interface TokenDailyRecord {
  date: string; input: number; cacheRead: number; output: number; weighted: number;
  total: number; steps: number; desktopTotal: number; cliTotal: number;
  topModel: string; topModelDisplay: string; costUsd: number; isFuture?: boolean;
}
export interface TokenModelRecord {
  model: string; displayName: string; family: ModelFamily; routes: string[];
  input: number; cacheRead: number; output: number; thinking: number; weighted: number;
  total: number; steps: number; sharePct: number; costUsd: number;
  avgStreamingTps: number | null; maxStreamingTps: number | null; avgTtftSec: number | null; speedSamples: number;
}
export interface TokenLedgerSummary {
  scannedAt: number; scanElapsedMs: number; scannedFiles: number; totalSessions: number;
  firstDate: string | null; todayKey: string;
  totals: { today: TokenPeriodBucket; last7d: TokenPeriodBucket; last30d: TokenPeriodBucket; allTime: TokenPeriodBucket };
  heatmapDays: TokenDailyRecord[]; daily30: TokenDailyRecord[];
  models: TokenModelRecord[]; scenarios: ScenarioBreakdownItem[];
  projects: string[]; accounts: string[]; sessions: SessionExplorerItem[];
  slices: LedgerFilterSlice[]; scenarioSlices: ScenarioFilterSlice[]; modelSlices: ModelFilterSlice[];
  perAccount: Record<string, AccountTokenSummary>;
}
export interface TokenLedgerRoots {
  desktopBrainDir?: string; cliBrainDir?: string; cacheFilePath?: string;
  conversationsDir?: string; summariesDbPath?: string; timeline?: AccountTimeline;
}
interface PersistedSpeedAgg extends SpeedModelEntry { lastUpdatedAt: number; }
interface PersistedLedgerCache { version: 3; files: Record<string, CachedConversationEntry>; speeds: Record<string, PersistedSpeedAgg>; modelLabels?: Record<string, string>; }
interface ScanTarget { fileKey: string; conversationId: string; transcriptPath?: string; source: LedgerSourceKind; size: number; mtimeMs: number; dbPath?: string; dbSig: string; }
interface StepAccum { dateKey: string; tsBucketSec: number; tsSec: number; modelId: string; scenario: CallScenarioKey; input: number; cacheRead: number; output: number; streamingSec?: number; ttftSec?: number; }

const BUF_INPUT = Buffer.from('input_tokens'), BUF_OUTPUT = Buffer.from('output_tokens'), BUF_CACHE = Buffer.from('cache_read'), BUF_USAGE = Buffer.from('"usage"'), BUF_MODEL_SEL = Buffer.from('Model Selection');
const MODEL_SEL_RE = /Model Selection[\s\S]{0,120}?\bto\s+([A-Za-z0-9][A-Za-z0-9 ._()-]{2,48}?)(?:\.|,|\\n|"|$)/i;

function parseIsoUtcFast(s: string): number {
  const len = s.length;
  if (len >= 20 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45 && s.charCodeAt(10) === 84 && s.charCodeAt(13) === 58 && s.charCodeAt(16) === 58 && s.charCodeAt(len - 1) === 90 && (len === 20 || s.charCodeAt(19) === 46)) {
    const d2 = (i: number) => {
      const a = s.charCodeAt(i) - 48, b = s.charCodeAt(i + 1) - 48;
      return a >= 0 && a <= 9 && b >= 0 && b <= 9 ? a * 10 + b : -1;
    };
    const y1 = d2(0), y2 = d2(2), mo = d2(5), d = d2(8), h = d2(11), mi = d2(14), sc = d2(17);
    if (y1 >= 20 && y2 >= 0 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && sc >= 0 && sc <= 59) {
      let fracOk = true;
      for (let i = 20; i < len - 1; i++) { const c = s.charCodeAt(i); if (c < 48 || c > 57) { fracOk = false; break; } }
      if (fracOk) return Math.floor(Date.UTC(y1 * 100 + y2, mo - 1, d, h, mi, sc) / 1000);
    }
  }
  const p = Date.parse(s);
  return Number.isFinite(p) && p > 0 ? Math.floor(p / 1000) : 0;
}

function parseTsSec(rawTs: unknown, fallbackMs: number): number {
  if (typeof rawTs === 'string' && rawTs.length >= 10) {
    const sec = parseIsoUtcFast(rawTs.trim());
    if (sec > 0) return sec;
  } else if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) {
    return rawTs > 1e12 ? Math.floor(rawTs / 1000) : Math.floor(rawTs);
  }
  return Math.floor(fallbackMs / 1000);
}

const toSafeInt = (v: unknown): number => {
  if (typeof v === 'number') return v > 0 && Number.isFinite(v) ? Math.round(v) : 0;
  if (v == null) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};
const yieldLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

export class TokenLedger {
  private readonly _desktopBrainDir: string; private readonly _cliBrainDir: string;
  private readonly _conversationsDir: string; private readonly _summariesDbPath: string;
  private readonly _cacheFilePath: string; private readonly _timeline?: AccountTimeline;
  private _cache: PersistedLedgerCache = { version: 3, files: {}, speeds: {}, modelLabels: {} };
  private _cacheLoaded = false; private _cacheHealthy = true; private _dirty = false;
  private _saveTimer: NodeJS.Timeout | null = null; private _lastSummary: TokenLedgerSummary | null = null;
  private _lastScanAt = 0; private _speedsVer = 0; private _inFlight: Promise<TokenLedgerSummary> | null = null;
  private _cachedBuilt: { summary: TokenLedgerSummary; timelineVer: number; speedsVer: number; todayKey: string } | null = null;
  private readonly _seenSpeedKeys = new Set<string>();
  private _fsWatchers = new Map<string, fs.FSWatcher>();
  private _watchersActive = false; private _fsGen = 1; private _cleanGen = 0; private _lastRootSig = ''; private _disposed = false;

  constructor(roots: TokenLedgerRoots = {}) {
    const home = os.homedir();
    const isolated = Boolean(roots.desktopBrainDir || roots.cliBrainDir || roots.cacheFilePath);
    this._desktopBrainDir = roots.desktopBrainDir ?? path.join(home, '.gemini', 'antigravity', 'brain');
    this._cliBrainDir = roots.cliBrainDir ?? path.join(home, '.gemini', 'antigravity-cli', 'brain');
    this._conversationsDir = roots.conversationsDir ?? (isolated ? '' : path.join(home, '.gemini', 'antigravity', 'conversations'));
    this._summariesDbPath = roots.summariesDbPath ?? (isolated ? '' : path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
    this._cacheFilePath = roots.cacheFilePath ?? path.join(getSharedStorageDir(), LEDGER_CACHE_FILE);
    this._timeline = roots.timeline;
  }

  private _activeTimeline(): AccountTimeline { return this._timeline ?? getAccountTimeline(); }

  private _readRootSig(): string {
    let sig = '';
    const paths = [this._desktopBrainDir, this._cliBrainDir, this._conversationsDir, this._summariesDbPath, this._summariesDbPath ? `${this._summariesDbPath}-wal` : ''];
    for (const p of paths) {
      if (!p) { sig += '|'; continue; }
      try { const st = fs.statSync(p); sig += `|${st.size}:${Math.trunc(st.mtimeMs)}`; } catch { sig += '|0'; }
    }
    return sig;
  }

  private _ensureWatchers(): void {
    if (this._disposed || (process.platform !== 'win32' && process.platform !== 'darwin')) return;
    const dirs = [this._desktopBrainDir, this._cliBrainDir, this._conversationsDir].filter((d) => d && fs.existsSync(d));
    if (dirs.length === 0) { this._watchersActive = false; return; }
    let allOk = true;
    for (const dir of dirs) {
      if (this._fsWatchers.has(dir)) continue;
      try {
        const w = fs.watch(dir, { recursive: true }, () => { this._fsGen++; });
        w.on('error', () => { this._fsGen++; this._fsWatchers.delete(dir); this._watchersActive = false; try { w.close(); } catch {} });
        if (typeof w.unref === 'function') w.unref();
        this._fsWatchers.set(dir, w);
      } catch { allOk = false; }
    }
    this._watchersActive = allOk && dirs.every((d) => this._fsWatchers.has(d));
  }

  private _closeWatchers(): void {
    this._watchersActive = false;
    for (const w of this._fsWatchers.values()) { try { w.close(); } catch {} }
    this._fsWatchers.clear();
  }

  getCachedPerAccount(): Record<string, AccountTokenSummary> { return this._lastSummary?.perAccount ?? {}; }
  invalidateSummaryCache(): void { this._lastSummary = null; this._cachedBuilt = null; }

  recordSpeedSample(snapshot: LiveContextSnapshot | null): boolean {
    if (!snapshot || this._disposed || snapshot.isEstimated) return false;
    const tps = snapshot.streamingTps;
    if (tps === null || !Number.isFinite(tps) || tps <= 0 || tps > 5000) return false;
    const identity = normalizeModelIdentity(snapshot.modelName);
    const modelKey = identity.id;
    const dedupKey = `${snapshot.cascadeId}|${modelKey}|${snapshot.outputTokens ?? 0}|${snapshot.durationSec ?? 0}|${tps}`;
    if (this._seenSpeedKeys.has(dedupKey)) return false;
    if (this._seenSpeedKeys.size > 500) this._seenSpeedKeys.clear();
    this._seenSpeedKeys.add(dedupKey);

    this._ensureCacheLoaded();
    const cur = (this._cache.speeds[modelKey] ??= { samples: 0, tpsSum: 0, tpsMax: 0, ttftSum: 0, ttftCount: 0, lastUpdatedAt: 0 });
    cur.samples++;
    cur.tpsSum += tps;
    if (tps > cur.tpsMax) cur.tpsMax = tps;
    if (snapshot.ttftSec !== null && Number.isFinite(snapshot.ttftSec) && snapshot.ttftSec >= 0 && snapshot.ttftSec <= 300) {
      cur.ttftSum += snapshot.ttftSec;
      cur.ttftCount++;
    }
    cur.lastUpdatedAt = Date.now();
    if (identity.displayName && identity.displayName !== UNTAGGED_MODEL) (this._cache.modelLabels ??= {})[modelKey] ||= identity.displayName;
    this._speedsVer++; this._dirty = true; this._lastSummary = null; this._cachedBuilt = null;
    this._scheduleSave();
    return true;
  }

  async getSummary(forceRescan = false): Promise<TokenLedgerSummary> {
    if (!forceRescan && this._lastSummary) {
      const now = Date.now();
      const todayKey = formatLocalDateKeySec(Math.floor(now / 1000));
      const tlVer = this._activeTimeline().getVersion();
      if (now - this._lastScanAt < MEMORY_TTL_MS && this._lastSummary.todayKey === todayKey && (!this._cachedBuilt || this._cachedBuilt.timelineVer === tlVer)) {
        return this._lastSummary;
      }
    }
    if (this._inFlight) return this._inFlight;
    this._inFlight = this._runIncrementalScan(forceRescan)
      .catch((err) => {
        logWarn('tokenLedger.scan.fail', err instanceof Error ? err.message : String(err));
        return this._lastSummary ?? this._buildSummary(0);
      })
      .finally(() => { this._inFlight = null; });
    return this._inFlight;
  }

  private _ensureCacheLoaded(): void {
    if (this._cacheLoaded) return;
    this._cacheLoaded = true;
    const res = readJsonFileSafe<Partial<PersistedLedgerCache>>(this._cacheFilePath);
    if (res.status === 'ok' && res.data && typeof res.data === 'object') {
      const raw = res.data;
      const speeds: Record<string, PersistedSpeedAgg> = {};
      if (raw.speeds && typeof raw.speeds === 'object') {
        for (const [k, spd] of Object.entries(raw.speeds)) {
          if (!spd || typeof spd !== 'object') continue;
          const id = normalizeModelIdentity(k).id;
          const prev = speeds[id];
          if (!prev) speeds[id] = { ...spd };
          else {
            prev.samples += spd.samples; prev.tpsSum += spd.tpsSum; prev.tpsMax = Math.max(prev.tpsMax, spd.tpsMax);
            prev.ttftSum += spd.ttftSum; prev.ttftCount += spd.ttftCount; prev.lastUpdatedAt = Math.max(prev.lastUpdatedAt, spd.lastUpdatedAt);
          }
        }
      }
      if (raw.version === 3 && raw.files && typeof raw.files === 'object') {
        this._cache = { version: 3, files: raw.files, speeds, modelLabels: raw.modelLabels && typeof raw.modelLabels === 'object' ? raw.modelLabels : {} };
      } else {
        this._cache = { version: 3, files: {}, speeds, modelLabels: {} };
        this._dirty = true;
      }
      this._cacheHealthy = true;
      return;
    }
    if (res.status === 'error') {
      this._cacheHealthy = false;
      logWarn('tokenLedger.cache.loadFail', { file: this._cacheFilePath, error: res.error });
    }
  }

  private _scheduleSave(): void {
    if (this._disposed || !this._cacheHealthy || this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this._flushCacheSync(); }, 2500);
  }

  private _flushCacheSync(): void {
    if (!this._dirty || !this._cacheHealthy) return;
    try {
      withFileLockSync(this._cacheFilePath, () => { atomicWriteJsonSync(this._cacheFilePath, this._cache, 0o600, true); }, 1500);
      this._dirty = false;
    } catch (err) {
      logWarn('tokenLedger.cache.saveFail', err instanceof Error ? err.message : String(err));
    }
  }

  private _getOrBuildSummary(tlVer: number, todayKey: string, elapsedMs: number, reuseAllowed: boolean): TokenLedgerSummary {
    const c = this._cachedBuilt;
    if (reuseAllowed && c && c.timelineVer === tlVer && c.speedsVer === this._speedsVer && c.todayKey === todayKey) {
      return { ...c.summary, scannedAt: Date.now(), scanElapsedMs: elapsedMs };
    }
    const summary = this._buildSummary(elapsedMs);
    this._cachedBuilt = { summary, timelineVer: tlVer, speedsVer: this._speedsVer, todayKey };
    return summary;
  }

  private async _runIncrementalScan(forceRescan: boolean): Promise<TokenLedgerSummary> {
    const startMs = Date.now();
    this._ensureCacheLoaded();
    const tlVer = this._activeTimeline().getVersion();
    const todayKey = formatLocalDateKeySec(Math.floor(startMs / 1000));

    // 内核递归监听干净快路径：目录未写且根路径/summariesDb(-wal) 签名不变时，零 stat 复用聚合结果
    if (!forceRescan && this._watchersActive && this._fsGen === this._cleanGen && this._cachedBuilt) {
      if (this._readRootSig() === this._lastRootSig) {
        const summary = this._getOrBuildSummary(tlVer, todayKey, Date.now() - startMs, true);
        this._lastSummary = summary;
        this._lastScanAt = Date.now();
        return summary;
      }
      this._fsGen++;
    }

    const scanGen = this._fsGen;
    const summariesMap = readConversationSummariesMap(this._summariesDbPath);
    const targets = collectScanTargets(this._desktopBrainDir, this._cliBrainDir, this._conversationsDir, summariesMap, this._cache.files);
    const aliveKeys = new Set<string>();
    let changed = false, processed = 0, anyFailed = false;

    for (const target of targets) {
      aliveKeys.add(target.fileKey);
      const cached = this._cache.files[target.fileKey];
      const sMeta = summariesMap.get(target.conversationId);
      if (
        !forceRescan && cached && cached.size === target.size && cached.mtimeMs === Math.floor(target.mtimeMs) &&
        (cached.dbSig ?? '') === target.dbSig && cached.title === (sMeta?.title || '') &&
        cached.projectName === (sMeta?.projectName || '') && cached.parentConversationId === (sMeta?.parentConversationId || '') &&
        cached.agentName === (sMeta?.agentName || '')
      ) continue;

      const res = target.size <= 32 * 1024 * 1024 ? parseScanTargetSync(target, sMeta) : await parseScanTargetAsync(target, sMeta);
      if (res.failed) { anyFailed = true; continue; }
      const parsed = res.entry;
      this._cache.files[target.fileKey] = parsed;
      if (parsed.labels && Object.keys(parsed.labels).length > 0) Object.assign((this._cache.modelLabels ??= {}), parsed.labels);
      changed = true;
      if (++processed % 25 === 0) await yieldLoop();
    }

    for (const key of Object.keys(this._cache.files)) {
      if (!aliveKeys.has(key)) { delete this._cache.files[key]; changed = true; }
    }
    if (changed) { this._dirty = true; this._cachedBuilt = null; this._scheduleSave(); }

    const summary = this._getOrBuildSummary(tlVer, todayKey, Date.now() - startMs, !changed);
    this._ensureWatchers();
    this._lastRootSig = this._readRootSig();
    if (!anyFailed && this._fsGen === scanGen) this._cleanGen = scanGen;
    this._lastSummary = summary;
    this._lastScanAt = Date.now();
    return summary;
  }

  private _buildSummary(scanElapsedMs: number): TokenLedgerSummary {
    const entries = Object.values(this._cache.files);
    return buildTokenLedgerSummary(entries, this._cache.speeds, this._cache.modelLabels ?? {}, this._activeTimeline(), scanElapsedMs, entries.length);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._closeWatchers();
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this._flushCacheSync();
  }
}

function collectScanTargets(
  desktopBrainDir: string, cliBrainDir: string, conversationsDir: string,
  summariesMap: Map<string, ConvSummaryMeta>, cachedFiles: Record<string, CachedConversationEntry>,
): ScanTarget[] {
  const out: ScanTarget[] = [];
  const seenDbConvs = new Set<string>();
  const convFileSet = new Set<string>();
  const convDbFiles: string[] = [];
  if (conversationsDir) {
    try {
      for (const f of fs.readdirSync(conversationsDir)) {
        convFileSet.add(f);
        if (f.endsWith('.db')) convDbFiles.push(f);
      }
    } catch {}
  }

  const probeDbSig = (convId: string): { dbPath?: string; dbSig: string } => {
    const dbName = `${convId}.db`;
    if (!convFileSet.has(dbName)) return { dbSig: '' };
    const dbPath = path.join(conversationsDir, dbName);
    const dbSig = getConversationDbSig(dbPath, convFileSet.has(`${dbName}-wal`));
    return dbSig ? { dbPath, dbSig } : { dbSig: '' };
  };

  const tryPushTranscript = (fp: string, convId: string, source: LedgerSourceKind, dbPath?: string, dbSig = ''): boolean => {
    try {
      const st = fs.lstatSync(fp);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
        out.push({ fileKey: fp, conversationId: convId, transcriptPath: fp, source, size: st.size, mtimeMs: st.mtimeMs, dbPath, dbSig });
        return true;
      }
    } catch {}
    return false;
  };

  const pushDbOnlyTarget = (convId: string, dbPath: string, dbSig: string, fallbackSource: LedgerSourceKind) => {
    const sMeta = summariesMap.get(convId);
    let mtimeMs = sMeta?.lastModifiedMs || 0;
    if (!mtimeMs) { try { mtimeMs = fs.statSync(dbPath).mtimeMs; } catch { mtimeMs = Date.now(); } }
    out.push({ fileKey: dbPath, conversationId: convId, source: sMeta?.source ?? fallbackSource, size: 0, mtimeMs, dbPath, dbSig });
  };

  const scanBrain = (brainDir: string, source: LedgerSourceKind) => {
    if (!brainDir) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(brainDir, entry.name);
      if (entry.isFile() && entry.name === 'transcript.jsonl') { tryPushTranscript(full, 'root', source); continue; }
      if (!entry.isDirectory()) continue;
      const convId = entry.name;
      const { dbPath, dbSig } = source === 'desktop' ? probeDbSig(convId) : { dbPath: undefined, dbSig: '' };
      if (dbSig) seenDbConvs.add(convId);

      const nested = path.join(full, '.system_generated', 'logs', 'transcript.jsonl'), flat = path.join(full, 'transcript.jsonl');
      const checkList = cachedFiles[nested] && !cachedFiles[flat] ? [nested] : (cachedFiles[flat] && !cachedFiles[nested] ? [flat] : [nested, flat]);
      let foundFile = false;
      for (const fp of checkList) if (tryPushTranscript(fp, convId, source, dbPath, dbSig)) foundFile = true;
      if (!foundFile && checkList.length === 1) foundFile = tryPushTranscript(checkList[0] === nested ? flat : nested, convId, source, dbPath, dbSig);
      if (!foundFile && dbSig && dbPath) pushDbOnlyTarget(convId, dbPath, dbSig, source);
    }
  };

  scanBrain(desktopBrainDir, 'desktop');
  scanBrain(cliBrainDir, 'cli');

  for (const f of convDbFiles) {
    const convId = f.slice(0, -3);
    if (seenDbConvs.has(convId)) continue;
    const dbPath = path.join(conversationsDir, f);
    const dbSig = getConversationDbSig(dbPath, convFileSet.has(`${f}-wal`));
    if (dbSig) pushDbOnlyTarget(convId, dbPath, dbSig, 'desktop');
  }
  return out;
}

function tryResolveDbOrEmpty(target: ScanTarget, summaryMeta?: ConvSummaryMeta): { baseEntry: Omit<CachedConversationEntry, 'buckets'>; resolved?: CachedConversationEntry } {
  const baseEntry = {
    fileKey: target.fileKey, conversationId: target.conversationId, source: summaryMeta?.source ?? target.source,
    title: summaryMeta?.title || '', projectName: summaryMeta?.projectName || '',
    agentName: summaryMeta?.agentName || '', parentConversationId: summaryMeta?.parentConversationId || '',
    size: target.size, mtimeMs: Math.floor(target.mtimeMs), dbSig: target.dbSig,
    compactions: 0, lastModifiedMs: summaryMeta?.lastModifiedMs || Math.floor(target.mtimeMs),
  };
  if (target.dbPath) {
    const dbRes = readConversationDbAnalytics(target.dbPath, target.conversationId, target.mtimeMs, summaryMeta);
    if (dbRes.hasUsageData && dbRes.buckets.length > 0) {
      return { baseEntry, resolved: { ...baseEntry, compactions: dbRes.compactions, labels: dbRes.labels, buckets: dbRes.buckets } };
    }
  }
  if (!target.transcriptPath) return { baseEntry, resolved: { ...baseEntry, buckets: [] } };
  return { baseEntry };
}

interface TranscriptScanState { labels: Record<string, string>; stepBest: Map<string, StepAccum>; fallbackScenario: CallScenarioKey; fallbackIdx: number; activeFallbackModel?: string; }

const createTranscriptState = (target: ScanTarget, summaryMeta?: ConvSummaryMeta): TranscriptScanState => ({
  labels: {}, stepBest: new Map(), fallbackIdx: 0,
  fallbackScenario: (summaryMeta?.parentConversationId || summaryMeta?.agentName) ? 'subagent' : (target.source === 'cli' ? 'internal' : 'chat'),
});

function parseScanTargetSync(target: ScanTarget, summaryMeta?: ConvSummaryMeta): { entry: CachedConversationEntry; failed?: boolean } {
  const { baseEntry, resolved } = tryResolveDbOrEmpty(target, summaryMeta);
  if (resolved) return { entry: resolved };
  try {
    const state = createTranscriptState(target, summaryMeta);
    const stepMeta = target.dbPath ? readConversationStepMeta(target.dbPath) : new Map();
    scanTranscriptChunk(fs.readFileSync(target.transcriptPath!), state, target, stepMeta);
    const parsed = finalizeStepBuckets(state.stepBest, state.labels);
    return { entry: { ...baseEntry, labels: parsed.labels, buckets: parsed.buckets } };
  } catch { return { entry: { ...baseEntry, buckets: [] }, failed: true }; }
}

async function parseScanTargetAsync(target: ScanTarget, summaryMeta?: ConvSummaryMeta): Promise<{ entry: CachedConversationEntry; failed?: boolean }> {
  const { baseEntry, resolved } = tryResolveDbOrEmpty(target, summaryMeta);
  if (resolved) return { entry: resolved };
  const parsed = await parseTranscriptStream(target, summaryMeta);
  return { entry: { ...baseEntry, labels: parsed.labels, buckets: parsed.buckets }, failed: parsed.failed };
}

function finalizeStepBuckets(stepBest: Map<string, StepAccum>, labels: Record<string, string>): { buckets: CachedCallBucket[]; labels: Record<string, string> } {
  const bucketMap = new Map<string, CachedCallBucket>();
  for (const item of stepBest.values()) {
    const bKey = `${item.dateKey}|${item.tsBucketSec}|${item.modelId}|${item.scenario}`;
    let b = bucketMap.get(bKey);
    if (!b) {
      b = { dateKey: item.dateKey, tsBucketSec: item.tsBucketSec, lastTsSec: item.tsSec, modelId: item.modelId, scenario: item.scenario, input: 0, cacheRead: 0, output: 0, thinking: 0, steps: 0 };
      bucketMap.set(bKey, b);
    } else if (item.tsSec > (b.lastTsSec ?? 0)) b.lastTsSec = item.tsSec;
    b.input += item.input; b.cacheRead += item.cacheRead; b.output += item.output; b.steps++;
    if (item.streamingSec !== undefined && item.streamingSec > 0.05 && item.output > 0) {
      const tps = item.output / item.streamingSec;
      if (tps > 0 && tps <= 5000) {
        b.speedSamples = (b.speedSamples ?? 0) + 1;
        b.tpsSum = (b.tpsSum ?? 0) + tps;
        b.tpsMax = Math.max(b.tpsMax ?? 0, tps);
        if (item.ttftSec !== undefined && item.ttftSec >= 0 && item.ttftSec <= 300) {
          b.ttftSum = (b.ttftSum ?? 0) + item.ttftSec;
          b.ttftCount = (b.ttftCount ?? 0) + 1;
        }
      }
    }
  }
  return { buckets: Array.from(bucketMap.values()), labels };
}

/** O(N) 多针跳跃字节扫描：跨块共享 stepBest / activeFallbackModel / stepMeta */
function scanTranscriptChunk(buf: Buffer, state: TranscriptScanState, target: ScanTarget, stepMeta: Map<number, ReturnType<typeof readConversationStepMeta> extends Map<number, infer V> ? V : never>): void {
  const len = buf.length;
  let iIn = buf.indexOf(BUF_INPUT, 0), iOut = buf.indexOf(BUF_OUTPUT, 0), iCr = buf.indexOf(BUF_CACHE, 0), iUs = buf.indexOf(BUF_USAGE, 0), iMs = buf.indexOf(BUF_MODEL_SEL, 0);

  while (true) {
    let hit = len;
    if (iIn >= 0 && iIn < hit) hit = iIn;
    if (iOut >= 0 && iOut < hit) hit = iOut;
    if (iCr >= 0 && iCr < hit) hit = iCr;
    if (iUs >= 0 && iUs < hit) hit = iUs;
    if (iMs >= 0 && iMs < hit) hit = iMs;
    if (hit === len) break;

    const lineStart = hit === 0 ? 0 : buf.lastIndexOf(0x0a, hit - 1) + 1;
    let nl = buf.indexOf(0x0a, hit);
    if (nl === -1) nl = len;
    const end = nl > lineStart && buf[nl - 1] === 0x0d ? nl - 1 : nl;
    const hasMs = iMs >= lineStart && iMs < end;
    const hasUsage = (iIn >= lineStart && iIn < end) || (iOut >= lineStart && iOut < end) || (iCr >= lineStart && iCr < end) || (iUs >= lineStart && iUs < end);

    const nextPos = nl + 1;
    if (iIn >= 0 && iIn < nextPos) iIn = nextPos < len ? buf.indexOf(BUF_INPUT, nextPos) : -1;
    if (iOut >= 0 && iOut < nextPos) iOut = nextPos < len ? buf.indexOf(BUF_OUTPUT, nextPos) : -1;
    if (iCr >= 0 && iCr < nextPos) iCr = nextPos < len ? buf.indexOf(BUF_CACHE, nextPos) : -1;
    if (iUs >= 0 && iUs < nextPos) iUs = nextPos < len ? buf.indexOf(BUF_USAGE, nextPos) : -1;
    if (iMs >= 0 && iMs < nextPos) iMs = nextPos < len ? buf.indexOf(BUF_MODEL_SEL, nextPos) : -1;

    if (end - lineStart < 16) continue;
    const lineStr = buf.toString('utf8', lineStart, end);
    if (hasMs) {
      const cand = lineStr.match(MODEL_SEL_RE)?.[1]?.trim();
      if (cand && cand.length >= 3) state.activeFallbackModel = cand;
    }
    if (!hasUsage) continue;

    let obj: Record<string, unknown>;
    try { obj = JSON.parse(lineStr) as Record<string, unknown>; } catch { continue; }
    const u = obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null;
    const input = toSafeInt(obj.input_tokens ?? u?.input_tokens ?? u?.prompt_tokens) + toSafeInt(obj.cache_creation_tokens ?? u?.cache_creation_input_tokens);
    const cacheRead = toSafeInt(obj.cache_read_tokens ?? obj.cache_read_input_tokens ?? u?.cache_read_input_tokens ?? u?.cached_tokens);
    const output = toSafeInt(obj.output_tokens ?? u?.output_tokens ?? u?.completion_tokens);
    if (input === 0 && cacheRead === 0 && output === 0) continue;

    const rawStep = obj.step_index;
    const hasStep = rawStep !== null && rawStep !== undefined && rawStep !== '';
    const stepNum = typeof rawStep === 'number' ? rawStep : (hasStep && Number.isFinite(Number(rawStep)) ? Number(rawStep) : undefined);
    const meta = stepNum !== undefined ? stepMeta.get(stepNum) : undefined;
    const rawModel = typeof obj.model === 'string' ? obj.model.trim() : '';
    const identity = normalizeModelIdentity(rawModel || meta?.model || state.activeFallbackModel, meta?.label, meta?.modelEnum);
    if (identity.id !== UNTAGGED_MODEL && identity.displayName !== UNTAGGED_MODEL && (meta?.label || !state.labels[identity.id])) state.labels[identity.id] = identity.displayName;

    const tsSec = parseTsSec(obj.created_at ?? obj.timestamp, target.mtimeMs);
    state.stepBest.set(hasStep ? `s:${String(rawStep)}` : `line:${state.fallbackIdx++}`, {
      dateKey: formatLocalDateKeySec(tsSec), tsBucketSec: tsSec - (tsSec % 60), tsSec,
      modelId: identity.id, scenario: state.fallbackScenario, input, cacheRead, output,
      streamingSec: meta?.streamingSec, ttftSec: meta?.ttftSec,
    });
  }
}

/** 超大文件（>32MB）流式块扫描：跨块共享 stepBest / activeFallbackModel，仅读一次 stepMeta */
async function parseTranscriptStream(target: ScanTarget, summaryMeta?: ConvSummaryMeta): Promise<{ buckets: CachedCallBucket[]; labels: Record<string, string>; failed?: boolean }> {
  const state = createTranscriptState(target, summaryMeta);
  const stepMeta = target.dbPath ? readConversationStepMeta(target.dbPath) : new Map();
  try {
    let leftover: Buffer = Buffer.alloc(0);
    for await (const chunk of fs.createReadStream(target.transcriptPath!)) {
      const buf = leftover.length > 0 ? Buffer.concat([leftover, chunk as Buffer]) : (chunk as Buffer);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        scanTranscriptChunk(buf.subarray(0, lastNl + 1), state, target, stepMeta);
        leftover = lastNl + 1 < buf.length ? buf.subarray(lastNl + 1) : Buffer.alloc(0);
      } else leftover = buf;
    }
    if (leftover.length > 0) scanTranscriptChunk(leftover, state, target, stepMeta);
  } catch { return { buckets: [], labels: state.labels, failed: true }; }
  return finalizeStepBuckets(state.stepBest, state.labels);
}
