/**
 * Antigravity 双 SQLite（conversation_summaries.db + conversations/*.db）只读分析与金字塔聚合引擎
 */
import * as fs from 'fs';
import type { AccountTimeline } from './accountTimeline';
import { loadSqlite } from './ideStateDb';
import { ModelFamily, ModelRatesPerMillion, getModelRates, normalizeModelIdentity, parseGenMetadataBlob, parseStepTimestampSec } from './modelCatalog';
import type { LedgerSourceKind, TokenDailyRecord, TokenModelRecord, TokenPeriodBucket } from './tokenLedger';

export type CallScenarioKey = 'tools' | 'subagent' | 'chat' | 'planning' | 'memory' | 'internal';
export interface ConvSummaryMeta {
  conversationId: string; title: string; projectName: string; workspaceUri: string;
  source: LedgerSourceKind; agentName: string; parentConversationId: string; nestingDepth: number; lastModifiedMs: number;
}
export interface CachedCallBucket {
  dateKey: string; tsBucketSec: number; lastTsSec?: number; modelId: string; scenario: CallScenarioKey;
  input: number; cacheRead: number; output: number; thinking: number; steps: number;
  speedSamples?: number; tpsSum?: number; tpsMax?: number; ttftSum?: number; ttftCount?: number;
}
export interface CachedConversationEntry {
  fileKey: string; conversationId: string; source: LedgerSourceKind; title: string; projectName: string;
  agentName: string; parentConversationId: string; size: number; mtimeMs: number; dbSig: string;
  compactions: number; lastModifiedMs: number; labels?: Record<string, string>; buckets: CachedCallBucket[];
}
export interface ScenarioBreakdownItem { key: CallScenarioKey; input: number; cacheRead: number; output: number; weighted: number; costUsd: number; steps: number; sharePct: number; }
export interface SessionSubagentItem { conversationId: string; agentName: string; title: string; input: number; cacheRead: number; output: number; weighted: number; costUsd: number; steps: number; cacheHitPct: number; }
export interface SessionExplorerItem {
  conversationId: string; title: string; projectName: string; source: LedgerSourceKind; accountEmail: string; topModelDisplay: string;
  input: number; cacheRead: number; output: number; thinking: number; weighted: number; costUsd: number; steps: number;
  compactions: number; cacheHitPct: number; isLowCache: boolean; lastModifiedMs: number; activeDates: string[]; subagents: SessionSubagentItem[];
}
export interface AccountTokenSummary { todayTokens: number; todayWeighted: number; todayCostUsd: number; totalTokens: number; totalWeighted: number; totalCostUsd: number; steps: number; }
export interface LedgerFilterSlice { date: string; source: LedgerSourceKind; project: string; account: string; input: number; cacheRead: number; output: number; thinking: number; weighted: number; costUsd: number; savedUsd: number; steps: number; }
export interface ScenarioFilterSlice { date: string; source: LedgerSourceKind; project: string; account: string; scenario: CallScenarioKey; input: number; cacheRead: number; output: number; weighted: number; costUsd: number; steps: number; }
export interface ModelFilterSlice { date: string; source: LedgerSourceKind; project: string; account: string; modelKey: string; input: number; cacheRead: number; output: number; weighted: number; costUsd: number; steps: number; }
export interface SpeedModelEntry { samples: number; tpsSum: number; tpsMax: number; ttftSum: number; ttftCount: number; }

const roundUsd = (v: number): number => Math.round((v > 0 ? v : 0) * 10000) / 10000;
const pad2 = (n: number): string => (n < 10 ? '0' + n : String(n));
const pct1 = (num: number, den: number): number => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);
const addLocalDays = (d: Date, delta: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);

export function formatLocalDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

let _dkDayStartSec = 0, _dkDayEndSec = -1, _dkCached = '';
/** 极速本地日期格式化（同日秒级时间戳零 Date 分配 O(1) 命中） */
export function formatLocalDateKeySec(tsSec: number): string {
  if (tsSec >= _dkDayStartSec && tsSec < _dkDayEndSec) return _dkCached;
  const d = new Date(tsSec * 1000);
  const y = d.getFullYear(), m = d.getMonth(), day = d.getDate();
  _dkDayStartSec = Math.floor(new Date(y, m, day).getTime() / 1000);
  _dkDayEndSec = Math.floor(new Date(y, m, day + 1).getTime() / 1000);
  _dkCached = `${y}-${pad2(m + 1)}-${pad2(day)}`;
  return _dkCached;
}

export function extractProjectNameFromUris(rawUris: string): { projectName: string; workspaceUri: string } {
  if (!rawUris) return { projectName: '', workspaceUri: '' };
  let firstUri = '';
  try {
    const parsed = JSON.parse(rawUris);
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') firstUri = parsed[0];
  } catch {
    firstUri = String(rawUris).match(/file:\/\/\/[^"'\s\]]+/)?.[0] ?? '';
  }
  if (!firstUri) return { projectName: '', workspaceUri: '' };
  let clean = firstUri;
  try { clean = decodeURIComponent(clean); } catch {}
  clean = clean.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return { projectName: idx >= 0 ? clean.slice(idx + 1) : clean, workspaceUri: firstUri };
}

export function classifyCallScenario(opts: {
  source: LedgerSourceKind; agentName?: string; parentConversationId?: string; subagentType?: string; stepTypes: number[]; modelId?: string;
}): CallScenarioKey {
  if (opts.parentConversationId || opts.agentName || opts.subagentType) return 'subagent';
  if (opts.stepTypes.includes(23)) return 'memory';
  if (opts.source === 'cli') return 'internal';
  if (opts.stepTypes.includes(132)) return 'tools';
  if (opts.stepTypes.includes(101) || /orchestrator/i.test(opts.modelId || '')) return 'planning';
  return 'chat';
}

function openReadOnlyDb(dbPath: string): any | null {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const sqlite = loadSqlite();
  if (!sqlite?.DatabaseSync) return null;
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout = 200'); } catch {}
  return db;
}

export function readConversationSummariesMap(summariesDbPath: string): Map<string, ConvSummaryMeta> {
  const out = new Map<string, ConvSummaryMeta>();
  let db: any = null;
  try {
    db = openReadOnlyDb(summariesDbPath);
    if (!db) return out;
    const rows = db.prepare('SELECT conversation_id, title, last_modified_time, workspace_uris, source, agent_name, parent_conversation_id, nesting_depth FROM conversation_summaries').all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      const id = String(r.conversation_id || '').trim();
      if (!id) continue;
      const { projectName, workspaceUri } = extractProjectNameFromUris(String(r.workspace_uris || ''));
      const tsMs = r.last_modified_time ? Date.parse(String(r.last_modified_time)) : NaN;
      out.set(id, {
        conversationId: id, title: String(r.title || '').trim(), projectName, workspaceUri,
        source: String(r.source || '') === 'CORTEX_TRAJECTORY_SOURCE_CLI' ? 'cli' : 'desktop',
        agentName: String(r.agent_name || '').trim(), parentConversationId: String(r.parent_conversation_id || '').trim(),
        nestingDepth: Number(r.nesting_depth) || 0, lastModifiedMs: Number.isFinite(tsMs) ? tsMs : 0,
      });
    }
    try {
      for (const p of db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all() as Array<{ conversation_id?: string; parent_id?: string }>) {
        const existing = out.get(String(p.conversation_id || '').trim());
        const pid = String(p.parent_id || '').trim();
        if (existing && !existing.parentConversationId && pid) existing.parentConversationId = pid;
      }
    } catch {}
  } catch {} finally { try { db?.close(); } catch {} }
  return out;
}

export function readConversationDbAnalytics(
  dbPath: string, _convId: string, fallbackMtimeMs: number, summaryMeta?: ConvSummaryMeta,
): { hasUsageData: boolean; compactions: number; labels: Record<string, string>; buckets: CachedCallBucket[] } {
  const empty = { hasUsageData: false, compactions: 0, labels: {}, buckets: [] as CachedCallBucket[] };
  let db: any = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return empty;
    const stepMap = new Map<number, { stepType: number; tsSec: number }>();
    let compactions = 0;
    try {
      for (const sr of db.prepare('SELECT idx, step_type, metadata FROM steps').all() as Array<{ idx?: number; step_type?: number; metadata?: Uint8Array | Buffer }>) {
        if (typeof sr.idx !== 'number') continue;
        const stepType = Number(sr.step_type) || 0;
        if (stepType === 23) compactions++;
        stepMap.set(sr.idx, { stepType, tsSec: parseStepTimestampSec(sr.metadata) });
      }
    } catch {}

    const bucketMap = new Map<string, CachedCallBucket>();
    const labels: Record<string, string> = {};
    let hasUsageData = false;
    const source: LedgerSourceKind = summaryMeta?.source ?? 'desktop';
    const fallbackSec = Math.floor((summaryMeta?.lastModifiedMs || fallbackMtimeMs || Date.now()) / 1000);

    for (const row of db.prepare('SELECT data FROM gen_metadata').all() as Array<{ data?: Uint8Array | Buffer }>) {
      if (!row?.data) continue;
      const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength);
      const { stepIndices, meta } = parseGenMetadataBlob(buf);
      const input = meta.inputTokens ?? 0, cacheRead = meta.cacheReadTokens ?? 0, output = meta.outputTokens ?? 0;
      if (input + cacheRead + output <= 0) continue;
      hasUsageData = true;

      const stepTypes: number[] = [];
      let callTsSec = 0;
      const collectStep = (idx: number) => { const st = stepMap.get(idx); if (st) { stepTypes.push(st.stepType); if (st.tsSec > callTsSec) callTsSec = st.tsSec; } };
      for (const idx of stepIndices) collectStep(idx);
      if (meta.lastStepIndex !== undefined && !stepIndices.includes(meta.lastStepIndex)) collectStep(meta.lastStepIndex);
      if (callTsSec <= 0) callTsSec = fallbackSec;

      const ident = normalizeModelIdentity(meta.model, meta.label, meta.modelEnum);
      if (ident.id !== 'untagged' && ident.displayName !== 'untagged' && (meta.label || !labels[ident.id])) labels[ident.id] = ident.displayName;
      const scenario = classifyCallScenario({
        source, agentName: summaryMeta?.agentName,
        parentConversationId: meta.parentCascadeId || summaryMeta?.parentConversationId,
        subagentType: meta.subagentType, stepTypes, modelId: ident.id,
      });

      const dateKey = formatLocalDateKeySec(callTsSec), tsBucketSec = callTsSec - (callTsSec % 60);
      const bKey = `${dateKey}|${tsBucketSec}|${ident.id}|${scenario}`;
      let b = bucketMap.get(bKey);
      if (!b) {
        b = { dateKey, tsBucketSec, lastTsSec: callTsSec, modelId: ident.id, scenario, input: 0, cacheRead: 0, output: 0, thinking: 0, steps: 0 };
        bucketMap.set(bKey, b);
      } else if (callTsSec > (b.lastTsSec ?? 0)) b.lastTsSec = callTsSec;
      b.input += input; b.cacheRead += cacheRead; b.output += output; b.thinking += meta.thinkingTokens ?? 0; b.steps++;

      if (meta.streamingSec !== undefined && meta.streamingSec > 0.05 && output > 0) {
        const tps = output / meta.streamingSec;
        if (tps > 0 && tps <= 5000) {
          b.speedSamples = (b.speedSamples ?? 0) + 1; b.tpsSum = (b.tpsSum ?? 0) + tps; b.tpsMax = Math.max(b.tpsMax ?? 0, tps);
          if (meta.ttftSec !== undefined && meta.ttftSec >= 0 && meta.ttftSec <= 300) { b.ttftSum = (b.ttftSum ?? 0) + meta.ttftSec; b.ttftCount = (b.ttftCount ?? 0) + 1; }
        }
      }
    }
    return { hasUsageData, compactions, labels, buckets: Array.from(bucketMap.values()) };
  } catch { return empty; } finally { try { db?.close(); } catch {} }
}

interface BaseSliceNode { slice: LedgerFilterSlice; scenarios: Record<string, ScenarioFilterSlice>; models: Record<string, ModelFilterSlice>; }

export function buildTokenLedgerSummary(
  entries: CachedConversationEntry[], speedsCache: Record<string, SpeedModelEntry>, modelLabels: Record<string, string>,
  timeline: AccountTimeline | null, scanElapsedMs: number, scannedFiles: number,
) {
  const now = new Date();
  const todayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayKey = formatLocalDateKey(todayDate);
  const key7dStart = formatLocalDateKey(addLocalDays(todayDate, -6));
  const key30dStart = formatLocalDateKey(addLocalDays(todayDate, -29));

  type DayAgg = { input: number; cacheRead: number; output: number; thinking: number; weighted: number; steps: number; desktopTotal: number; cliTotal: number; costUsd: number; savedUsd: number; modelTotals: Record<string, number> };
  type ModelAgg = { rawIds: Set<string>; primaryRawId: string; primaryTokens: number; displayName: string; family: ModelFamily; input: number; cacheRead: number; output: number; thinking: number; weighted: number; steps: number; costUsd: number; speedSamples: number; tpsSum: number; tpsMax: number; ttftSum: number; ttftCount: number };
  type ScenAgg = { input: number; cacheRead: number; output: number; weighted: number; costUsd: number; steps: number };
  type LocalModelInfo = { displayName: string; family: ModelFamily; mergeKey: string; rates: ModelRatesPerMillion; cacheDiff: number; agg: ModelAgg | null; rawTokens: number };

  const dayMap: Record<string, DayAgg> = Object.create(null);
  const modelAggMap: Record<string, ModelAgg> = Object.create(null);
  const scenarioMap: Record<string, ScenAgg> = Object.create(null);
  const projSourceSliceMap = new Map<string, Record<string, Record<string, BaseSliceNode>>>();
  const allBaseNodes: BaseSliceNode[] = [];
  const perAccount: Record<string, AccountTokenSummary> = {};
  const projectSet = new Set<string>(), accountSet = new Set<string>();
  const sessionAggMap = new Map<string, { entry: CachedConversationEntry; input: number; cacheRead: number; output: number; thinking: number; weighted: number; costUsd: number; steps: number; compactions: number; lastModifiedMs: number; modelVals: Record<string, number>; primaryModel: string; accountEmail: string; dates: Set<string> }>();
  const localModelInfo: Record<string, LocalModelInfo> = Object.create(null);

  const getLocalModel = (modelId: string): LocalModelInfo => {
    let info = localModelInfo[modelId];
    if (!info) {
      const label = modelLabels[modelId];
      const ident = normalizeModelIdentity(modelId, label);
      const rates = getModelRates(label ? `${label} ${modelId}` : modelId);
      const diff = rates.input - rates.cacheRead;
      info = { displayName: ident.displayName, family: ident.family, mergeKey: ident.id === 'untagged' ? 'untagged' : ident.displayName.toLowerCase(), rates, cacheDiff: diff > 0 ? diff : 0, agg: null, rawTokens: 0 };
      localModelInfo[modelId] = info;
    }
    return info;
  };
  const createModelAgg = (rawId: string, primaryTokens: number, mi: LocalModelInfo): ModelAgg => ({
    rawIds: new Set([rawId]), primaryRawId: rawId, primaryTokens, displayName: mi.displayName, family: mi.family,
    input: 0, cacheRead: 0, output: 0, thinking: 0, weighted: 0, steps: 0, costUsd: 0, speedSamples: 0, tpsSum: 0, tpsMax: 0, ttftSum: 0, ttftCount: 0,
  });

  const pickTopModel = (vals: Record<string, number>, fallbackUntagged = false): string => {
    let topM = '', topV = -1;
    for (const m in vals) if (m !== 'untagged' && vals[m] > topV) { topV = vals[m]; topM = m; }
    return topM || (fallbackUntagged && vals.untagged !== undefined ? 'untagged' : '');
  };

  let grandTotal = 0, grandWeighted = 0, lastDayKey = '', lastDayObj: DayAgg | null = null, lastModelId = '', lastModelInfo: LocalModelInfo | null = null;

  for (let ei = 0; ei < entries.length; ei++) {
    const entry = entries[ei], project = entry.projectName || '', source = entry.source, isCli = source === 'cli';
    if (project) projectSet.add(project);
    const psKey = (isCli ? 'c|' : 'd|') + project;
    let accDict = projSourceSliceMap.get(psKey);
    if (!accDict) { accDict = Object.create(null) as Record<string, Record<string, BaseSliceNode>>; projSourceSliceMap.set(psKey, accDict); }

    let sIn = 0, sCache = 0, sOut = 0, sThink = 0, sWeighted = 0, sCost = 0, sSteps = 0, sLastEmail = '', sLastDk = '';
    const sModelVals: Record<string, number> = Object.create(null), sDates = new Set<string>();
    let lastAccKey = '', lastDateDict: Record<string, BaseSliceNode> | null = null, lastNodeDk = '', lastNode: BaseSliceNode | null = null;

    const buckets = entry.buckets;
    for (let bi = 0; bi < buckets.length; bi++) {
      const b = buckets[bi], inp = b.input, cr = b.cacheRead, outTok = b.output, think = b.thinking, steps = b.steps;
      const total = inp + cr + outTok;
      const weighted = Math.round((inp > 0 ? inp : 0) + 0.1 * (cr > 0 ? cr : 0) + 6 * (outTok > 0 ? outTok : 0));
      const mid = b.modelId;
      const mi = mid === lastModelId && lastModelInfo ? lastModelInfo : (lastModelId = mid, lastModelInfo = getLocalModel(mid));
      const r = mi.rates;
      const costUsd = ((inp > 0 ? inp : 0) * r.input + (cr > 0 ? cr : 0) * r.cacheRead + (outTok > 0 ? outTok : 0) * r.output) * 1e-6;
      const savedUsd = cr > 0 && mi.cacheDiff > 0 ? cr * mi.cacheDiff * 1e-6 : 0;
      const resolvedEmail = timeline ? timeline.resolveEmailAt(b.lastTsSec ?? b.tsBucketSec) : '';
      const accountKey = resolvedEmail || 'unattributed';
      if (resolvedEmail) accountSet.add(resolvedEmail);

      grandTotal += total; grandWeighted += weighted;
      sIn += inp; sCache += cr; sOut += outTok; sThink += think; sWeighted += weighted; sCost += costUsd; sSteps += steps;
      const dk = b.dateKey;
      if (dk && dk !== sLastDk) { sDates.add(dk); sLastDk = dk; }
      if (resolvedEmail) sLastEmail = resolvedEmail;
      sModelVals[mid] = (sModelVals[mid] || 0) + total;

      let day: DayAgg;
      if (dk === lastDayKey && lastDayObj) day = lastDayObj;
      else {
        day = dayMap[dk] ?? (dayMap[dk] = { input: 0, cacheRead: 0, output: 0, thinking: 0, weighted: 0, steps: 0, desktopTotal: 0, cliTotal: 0, costUsd: 0, savedUsd: 0, modelTotals: Object.create(null) });
        lastDayKey = dk; lastDayObj = day;
      }
      day.input += inp; day.cacheRead += cr; day.output += outTok; day.thinking += think;
      day.weighted += weighted; day.steps += steps; day.costUsd += costUsd; day.savedUsd += savedUsd;
      if (isCli) day.cliTotal += total; else day.desktopTotal += total;
      day.modelTotals[mid] = (day.modelTotals[mid] || 0) + total;

      const mergeKey = mi.mergeKey;
      mi.rawTokens += total;
      let mAgg = mi.agg;
      if (!mAgg) {
        mAgg = modelAggMap[mergeKey];
        if (!mAgg) { mAgg = createModelAgg(mid, mi.rawTokens, mi); modelAggMap[mergeKey] = mAgg; }
        else { mAgg.rawIds.add(mid); if (mi.rawTokens > mAgg.primaryTokens) { mAgg.primaryTokens = mi.rawTokens; mAgg.primaryRawId = mid; } }
        mi.agg = mAgg;
      } else if (mi.rawTokens > mAgg.primaryTokens) { mAgg.primaryTokens = mi.rawTokens; mAgg.primaryRawId = mid; }
      mAgg.input += inp; mAgg.cacheRead += cr; mAgg.output += outTok; mAgg.thinking += think; mAgg.weighted += weighted; mAgg.steps += steps; mAgg.costUsd += costUsd;
      if (b.speedSamples) {
        mAgg.speedSamples += b.speedSamples; mAgg.tpsSum += b.tpsSum ?? 0;
        if ((b.tpsMax ?? 0) > mAgg.tpsMax) mAgg.tpsMax = b.tpsMax!;
        mAgg.ttftSum += b.ttftSum ?? 0; mAgg.ttftCount += b.ttftCount ?? 0;
      }

      const bsc = b.scenario;
      const sc = scenarioMap[bsc] ?? (scenarioMap[bsc] = { input: 0, cacheRead: 0, output: 0, weighted: 0, costUsd: 0, steps: 0 });
      sc.input += inp; sc.cacheRead += cr; sc.output += outTok; sc.weighted += weighted; sc.costUsd += costUsd; sc.steps += steps;

      let node: BaseSliceNode;
      if (accountKey === lastAccKey && dk === lastNodeDk && lastNode) node = lastNode;
      else {
        let dDict: Record<string, BaseSliceNode>;
        if (accountKey === lastAccKey && lastDateDict) dDict = lastDateDict;
        else { dDict = accDict[accountKey] ?? (accDict[accountKey] = Object.create(null)); lastAccKey = accountKey; lastDateDict = dDict; }
        node = dDict[dk];
        if (!node) {
          node = { slice: { date: dk, source, project, account: accountKey, input: 0, cacheRead: 0, output: 0, thinking: 0, weighted: 0, costUsd: 0, savedUsd: 0, steps: 0 }, scenarios: Object.create(null), models: Object.create(null) };
          dDict[dk] = node; allBaseNodes.push(node);
        }
        lastNodeDk = dk; lastNode = node;
      }
      const sl = node.slice;
      sl.input += inp; sl.cacheRead += cr; sl.output += outTok; sl.thinking += think; sl.weighted += weighted; sl.costUsd += costUsd; sl.savedUsd += savedUsd; sl.steps += steps;

      const scSl = node.scenarios[bsc] ?? (node.scenarios[bsc] = { date: dk, source, project, account: accountKey, scenario: bsc, input: 0, cacheRead: 0, output: 0, weighted: 0, costUsd: 0, steps: 0 });
      scSl.input += inp; scSl.cacheRead += cr; scSl.output += outTok; scSl.weighted += weighted; scSl.costUsd += costUsd; scSl.steps += steps;

      const mSl = node.models[mergeKey] ?? (node.models[mergeKey] = { date: dk, source, project, account: accountKey, modelKey: mergeKey, input: 0, cacheRead: 0, output: 0, weighted: 0, costUsd: 0, steps: 0 });
      mSl.input += inp; mSl.cacheRead += cr; mSl.output += outTok; mSl.weighted += weighted; mSl.costUsd += costUsd; mSl.steps += steps;

      if (resolvedEmail) {
        const acct = perAccount[resolvedEmail] ?? (perAccount[resolvedEmail] = { todayTokens: 0, todayWeighted: 0, todayCostUsd: 0, totalTokens: 0, totalWeighted: 0, totalCostUsd: 0, steps: 0 });
        acct.totalTokens += total; acct.totalWeighted += weighted; acct.totalCostUsd += costUsd; acct.steps += steps;
        if (dk === todayKey) { acct.todayTokens += total; acct.todayWeighted += weighted; acct.todayCostUsd += costUsd; }
      }
    }

    if (sSteps > 0 || entry.parentConversationId) {
      const prev = sessionAggMap.get(entry.conversationId);
      if (prev) {
        prev.input += sIn; prev.cacheRead += sCache; prev.output += sOut; prev.thinking += sThink;
        prev.weighted += sWeighted; prev.costUsd += sCost; prev.steps += sSteps; prev.compactions += entry.compactions || 0;
        const lm = entry.lastModifiedMs || entry.mtimeMs || 0;
        if (lm > prev.lastModifiedMs) { prev.lastModifiedMs = lm; if (sLastEmail) prev.accountEmail = sLastEmail; }
        else if (!prev.accountEmail && sLastEmail) prev.accountEmail = sLastEmail;
        if (!prev.entry.title && entry.title) prev.entry = { ...prev.entry, title: entry.title };
        if (!prev.entry.projectName && entry.projectName) prev.entry = { ...prev.entry, projectName: entry.projectName };
        for (const m in sModelVals) prev.modelVals[m] = (prev.modelVals[m] || 0) + sModelVals[m];
        for (const dk of sDates) prev.dates.add(dk);
        const topM = pickTopModel(prev.modelVals);
        prev.primaryModel = topM ? getLocalModel(topM).displayName : '';
      } else {
        const topM = pickTopModel(sModelVals);
        sessionAggMap.set(entry.conversationId, {
          entry, input: sIn, cacheRead: sCache, output: sOut, thinking: sThink, weighted: sWeighted, costUsd: sCost, steps: sSteps,
          compactions: entry.compactions || 0, lastModifiedMs: entry.lastModifiedMs || entry.mtimeMs || 0, modelVals: sModelVals,
          primaryModel: topM ? getLocalModel(topM).displayName : '', accountEmail: sLastEmail, dates: sDates,
        });
      }
    }
  }

  for (const k in perAccount) { perAccount[k].todayCostUsd = roundUsd(perAccount[k].todayCostUsd); perAccount[k].totalCostUsd = roundUsd(perAccount[k].totalCostUsd); }

  for (const rawId in speedsCache) {
    const spd = speedsCache[rawId];
    if (!spd || spd.samples <= 0) continue;
    const mi = getLocalModel(rawId);
    let mAgg = modelAggMap[mi.mergeKey];
    if (!mAgg) { mAgg = createModelAgg(rawId, 0, mi); modelAggMap[mi.mergeKey] = mAgg; }
    else mAgg.rawIds.add(rawId);
    mAgg.speedSamples += spd.samples; mAgg.tpsSum += spd.tpsSum;
    if (spd.tpsMax > mAgg.tpsMax) mAgg.tpsMax = spd.tpsMax;
    mAgg.ttftSum += spd.ttftSum; mAgg.ttftCount += spd.ttftCount;
  }

  const models: TokenModelRecord[] = [];
  for (const mk in modelAggMap) {
    const agg = modelAggMap[mk], total = agg.input + agg.cacheRead + agg.output;
    models.push({
      model: agg.primaryRawId, displayName: agg.displayName, family: agg.family, routes: Array.from(agg.rawIds),
      input: agg.input, cacheRead: agg.cacheRead, output: agg.output, thinking: agg.thinking, weighted: agg.weighted, total, steps: agg.steps,
      sharePct: pct1(total, grandTotal), costUsd: roundUsd(agg.costUsd),
      avgStreamingTps: agg.speedSamples > 0 ? Math.round((agg.tpsSum / agg.speedSamples) * 10) / 10 : null,
      maxStreamingTps: agg.tpsMax > 0 ? Math.round(agg.tpsMax * 10) / 10 : null,
      avgTtftSec: agg.ttftCount > 0 ? Math.round((agg.ttftSum / agg.ttftCount) * 100) / 100 : null, speedSamples: agg.speedSamples,
    });
  }
  models.sort((a, b) => (b.weighted - a.weighted) || (b.total - a.total) || ((b.avgStreamingTps ?? 0) - (a.avgStreamingTps ?? 0)));

  const emptyAcc = () => ({ input: 0, cacheRead: 0, output: 0, thinking: 0, weighted: 0, steps: 0, desktopTotal: 0, cliTotal: 0, costUsd: 0, savedUsd: 0 });
  const addAcc = (a: ReturnType<typeof emptyAcc>, d: DayAgg) => {
    a.input += d.input; a.cacheRead += d.cacheRead; a.output += d.output; a.thinking += d.thinking; a.weighted += d.weighted;
    a.steps += d.steps; a.desktopTotal += d.desktopTotal; a.cliTotal += d.cliTotal; a.costUsd += d.costUsd; a.savedUsd += d.savedUsd;
  };
  const toBucket = (a: ReturnType<typeof emptyAcc>): TokenPeriodBucket => ({
    input: a.input, cacheRead: a.cacheRead, output: a.output, thinking: a.thinking, weighted: a.weighted,
    total: a.input + a.cacheRead + a.output, steps: a.steps, cacheHitPct: pct1(a.cacheRead, a.input + a.cacheRead),
    desktopTotal: a.desktopTotal, cliTotal: a.cliTotal, costUsd: roundUsd(a.costUsd), savedByCacheUsd: roundUsd(a.savedUsd),
  });

  const accToday = emptyAcc(), acc7d = emptyAcc(), acc30d = emptyAcc(), accAll = emptyAcc();
  let firstDate: string | null = null;
  for (const dk in dayMap) {
    const d = dayMap[dk];
    if (!firstDate || dk < firstDate) firstDate = dk;
    addAcc(accAll, d);
    if (dk >= key30dStart && dk <= todayKey) addAcc(acc30d, d);
    if (dk >= key7dStart && dk <= todayKey) addAcc(acc7d, d);
    if (dk === todayKey) addAcc(accToday, d);
  }

  const mkDaily = (date: string, d: DayAgg | undefined, isFuture: boolean): TokenDailyRecord => {
    if (!d) return { date, input: 0, cacheRead: 0, output: 0, weighted: 0, total: 0, steps: 0, desktopTotal: 0, cliTotal: 0, topModel: '', topModelDisplay: '', costUsd: 0, isFuture };
    const topModel = pickTopModel(d.modelTotals, true);
    return {
      date, input: d.input, cacheRead: d.cacheRead, output: d.output, weighted: d.weighted,
      total: d.input + d.cacheRead + d.output, steps: d.steps, desktopTotal: d.desktopTotal, cliTotal: d.cliTotal,
      topModel, topModelDisplay: topModel ? getLocalModel(topModel).displayName : '', costUsd: roundUsd(d.costUsd), isFuture,
    };
  };

  const todayMs = todayDate.getTime();
  const gridStart = addLocalDays(addLocalDays(todayDate, -((todayDate.getDay() + 6) % 7)), -51 * 7);
  const heatmapDays: TokenDailyRecord[] = Array.from({ length: 364 }, (_, i) => {
    const cur = addLocalDays(gridStart, i), dk = formatLocalDateKey(cur);
    return mkDaily(dk, dayMap[dk], cur.getTime() > todayMs);
  });
  const daily30: TokenDailyRecord[] = Array.from({ length: 30 }, (_, i) => {
    const dk = formatLocalDateKey(addLocalDays(todayDate, i - 29));
    return mkDaily(dk, dayMap[dk], false);
  });

  const scenarios: ScenarioBreakdownItem[] = Object.keys(scenarioMap).map((key) => {
    const sc = scenarioMap[key];
    return { key: key as CallScenarioKey, input: sc.input, cacheRead: sc.cacheRead, output: sc.output, weighted: sc.weighted, costUsd: roundUsd(sc.costUsd), steps: sc.steps, sharePct: pct1(sc.weighted, grandWeighted) };
  }).sort((a, b) => b.weighted - a.weighted);

  const rootSessions = new Map<string, SessionExplorerItem>();
  const rootDateSets = new Map<string, Set<string>>();
  const ensureRoot = (cid: string): SessionExplorerItem => {
    let r = rootSessions.get(cid);
    if (r) return r;
    const agg = sessionAggMap.get(cid), pt = agg ? agg.input + agg.cacheRead : 0, hit = agg ? pct1(agg.cacheRead, pt) : 0;
    rootDateSets.set(cid, new Set<string>(agg?.dates ?? []));
    r = {
      conversationId: cid, title: agg?.entry.title || cid.slice(0, 8), projectName: agg?.entry.projectName || '',
      source: agg?.entry.source || 'desktop', accountEmail: agg?.accountEmail || '', topModelDisplay: agg?.primaryModel || '',
      input: agg?.input || 0, cacheRead: agg?.cacheRead || 0, output: agg?.output || 0, thinking: agg?.thinking || 0,
      weighted: agg?.weighted || 0, costUsd: agg ? roundUsd(agg.costUsd) : 0, steps: agg?.steps || 0,
      compactions: agg?.compactions || 0, cacheHitPct: hit, isLowCache: pt >= 1000 && hit < 50,
      lastModifiedMs: agg?.lastModifiedMs || 0, activeDates: [], subagents: [],
    };
    rootSessions.set(cid, r);
    return r;
  };
  const resolveTopRoot = (cid: string): string => {
    let cur = cid;
    const seen = new Set<string>([cid]);
    while (true) {
      const p = sessionAggMap.get(cur)?.entry.parentConversationId;
      if (!p || seen.has(p)) return cur;
      seen.add(p); cur = p;
    }
  };

  for (const [cid, agg] of sessionAggMap) {
    const pid = agg.entry.parentConversationId;
    if (pid && pid !== cid) {
      const rootId = resolveTopRoot(pid);
      const parent = ensureRoot(rootId);
      const pDates = rootDateSets.get(rootId);
      if (pDates) for (const dk of agg.dates) pDates.add(dk);
      parent.subagents.push({
        conversationId: cid, agentName: agg.entry.agentName || 'subagent', title: agg.entry.title || agg.entry.agentName || cid.slice(0, 8),
        input: agg.input, cacheRead: agg.cacheRead, output: agg.output, weighted: agg.weighted, costUsd: roundUsd(agg.costUsd),
        steps: agg.steps, cacheHitPct: pct1(agg.cacheRead, agg.input + agg.cacheRead),
      });
      if (!parent.projectName && agg.entry.projectName) parent.projectName = agg.entry.projectName;
      if (!parent.accountEmail && agg.accountEmail) parent.accountEmail = agg.accountEmail;
      if (agg.lastModifiedMs > parent.lastModifiedMs) parent.lastModifiedMs = agg.lastModifiedMs;
    } else ensureRoot(cid);
  }
  for (const [cid, item] of rootSessions) {
    const dSet = rootDateSets.get(cid);
    if (dSet?.size) item.activeDates = Array.from(dSet).sort();
  }

  const sessions = Array.from(rootSessions.values()).filter((s) => s.steps > 0 || s.subagents.length > 0).sort((a, b) => (b.lastModifiedMs - a.lastModifiedMs) || (b.weighted - a.weighted)).slice(0, 120);
  const round6 = (v: number): number => Math.round((v > 0 ? v : 0) * 1e6) / 1e6;
  const slices: LedgerFilterSlice[] = new Array(allBaseNodes.length);
  const scenarioSlices: ScenarioFilterSlice[] = [], modelSlices: ModelFilterSlice[] = [];
  for (let i = 0; i < allBaseNodes.length; i++) {
    const node = allBaseNodes[i];
    node.slice.costUsd = round6(node.slice.costUsd);
    node.slice.savedUsd = round6(node.slice.savedUsd);
    slices[i] = node.slice;
    for (const k in node.scenarios) { const s = node.scenarios[k]; s.costUsd = round6(s.costUsd); scenarioSlices.push(s); }
    for (const k in node.models) { const m = node.models[k]; m.costUsd = round6(m.costUsd); modelSlices.push(m); }
  }

  return {
    scannedAt: Date.now(), scanElapsedMs, scannedFiles, totalSessions: entries.length, firstDate, todayKey,
    totals: { today: toBucket(accToday), last7d: toBucket(acc7d), last30d: toBucket(acc30d), allTime: toBucket(accAll) },
    heatmapDays, daily30, models, scenarios,
    projects: Array.from(projectSet).sort(), accounts: Array.from(accountSet).sort(),
    sessions, slices, scenarioSlices, modelSlices, perAccount,
  };
}
