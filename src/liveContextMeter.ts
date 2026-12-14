/** 本机实时上下文与 Token 速度探测器（直连 Antigravity daemon Hub RPC） */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { httpRequest } from './httpClient';
import { logWarn } from './logger';

export interface DaemonHubInfo { fileName: string; pid: number; httpPort: number; httpsPort?: number; csrfToken: string; lsVersion?: string; mtimeMs: number; }
export interface RawWorkspaceRef { workspaceFolderAbsoluteUri?: string; gitRootAbsoluteUri?: string; }
export interface RawTrajectorySummary { summary?: string; stepCount?: number; lastModifiedTime?: string; status?: string; workspaces?: RawWorkspaceRef[]; }
export interface TrajectoryCandidate { hub: DaemonHubInfo; cascadeId: string; summary: RawTrajectorySummary; workspaceMatched: boolean; isRunning: boolean; lastModifiedMs: number; activeSubagents?: number; totalSubagents?: number; }
export interface TokenBreakdownGroup { groupLabel?: string; type?: string; tokenCount?: number; numTokens?: number; tokens?: number; }
export interface LiveContextSnapshot {
  cascadeId: string; title: string; modelName: string; isRunning: boolean; workspaceMatched: boolean;
  usedTokens: number | null; budgetTokens: number | null; percent: number | null; isEstimated: boolean; estimatedTokens: number | null;
  inputTokens: number | null; cacheReadTokens: number | null; outputTokens: number | null; thinkingTokens: number | null; responseTokens: number | null;
  ttftSec: number | null; streamingSec: number | null; durationSec: number | null; streamingTps: number | null; tps: number | null; isPreviousSpeed: boolean;
  breakdownGroups: { label: string; tokens: number }[]; remainingToCompactTokens?: number | null;
  turnStepCount?: number; turnThinkingTokens?: number | null; turnResponseTokens?: number | null; turnDurationSec?: number | null;
  activeSubagents?: number; totalSubagents?: number; updatedAt: number;
}
export interface LiveContextRpcDeps {
  daemonDir?: string; isPidAlive?: (pid: number) => boolean;
  rpcPost?: (hub: DaemonHubInfo, method: string, body: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  getWorkspaceUris?: () => string[]; isWindowFocused?: () => boolean;
}
interface RawChatModel {
  model?: string; responseModel?: string; modelDisplayName?: string; error?: unknown;
  retryInfos?: { error?: unknown; usage?: Record<string, unknown> }[]; usage?: Record<string, unknown>;
  timeToFirstToken?: unknown; streamingDuration?: unknown;
  chatStartMetadata?: { contextWindowMetadata?: { estimatedTokensUsed?: unknown; maxContextTokens?: unknown; tokenBreakdown?: { groups?: Record<string, unknown>[] } } };
}

const HUB_FILE_RE = /^hub_\d+\.json$/;
const RPC_TIMEOUT_MS = 1500, FAST_POLL_MS = 1500, IDLE_POLL_MS = 6000, DORMANT_POLL_MS = 15000, RECENT_ACTIVE_HOLD_MS = 15_000;

export const getDefaultDaemonDir = (): string => path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');

export function isPidAliveDefault(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

export function parseDurationSec(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const match = String(value).trim().match(/^([\d.]+)\s*s?$/i);
  const num = match ? Number(match[1]) : NaN;
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function toNonNegInt(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
}

export function normalizeWorkspaceUri(rawUri: string): string {
  if (!rawUri || typeof rawUri !== 'string') return '';
  let decoded = rawUri.trim();
  try { decoded = decodeURIComponent(decoded); } catch {}
  decoded = decoded.replace(/\\/g, '/').replace(/\/+$/, '');
  return (process.platform === 'win32' || /^file:\/\/\/[a-zA-Z]:/.test(decoded)) ? decoded.toLowerCase() : decoded;
}

function matchesOpenWorkspaces(wsRefs: RawWorkspaceRef[] | undefined, normOpens: string[]): boolean {
  if (normOpens.length === 0 || !Array.isArray(wsRefs)) return false;
  return wsRefs.some((w) => [w?.workspaceFolderAbsoluteUri, w?.gitRootAbsoluteUri].some((raw) => {
    const norm = normalizeWorkspaceUri(raw || '');
    return Boolean(norm) && normOpens.some((open) => norm === open || norm.startsWith(open + '/') || open.startsWith(norm + '/'));
  }));
}

export function parseDaemonHubJson(rawText: string, fileName: string, mtimeMs: number): DaemonHubInfo | null {
  try {
    const p = JSON.parse(rawText) as Record<string, unknown>;
    const pid = Number(p?.pid), httpPort = Number(p?.httpPort);
    const httpsPort = p?.httpsPort !== undefined ? Number(p.httpsPort) : undefined;
    const csrfToken = typeof p?.csrfToken === 'string' ? p.csrfToken.trim() : '';
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535 || !csrfToken) return null;
    return {
      fileName, pid, httpPort, csrfToken, mtimeMs,
      ...(httpsPort && Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort <= 65535 ? { httpsPort } : {}),
      lsVersion: typeof p?.lsVersion === 'string' ? p.lsVersion : undefined,
    };
  } catch { return null; }
}

export function discoverAliveHubDaemons(
  daemonDir = getDefaultDaemonDir(),
  isPidAlive: (pid: number) => boolean = isPidAliveDefault,
): DaemonHubInfo[] {
  if (!daemonDir || !fs.existsSync(daemonDir)) return [];
  let files: string[];
  try { files = fs.readdirSync(daemonDir); }
  catch (err) {
    logWarn('liveContext.readDaemonDirFail', { daemonDir, error: err instanceof Error ? err.message : String(err) });
    return [];
  }
  const alive: DaemonHubInfo[] = [];
  for (const fileName of files) {
    if (!HUB_FILE_RE.test(fileName)) continue;
    try {
      const fullPath = path.join(daemonDir, fileName);
      const st = fs.statSync(fullPath);
      if (!st.isFile()) continue;
      const parsed = parseDaemonHubJson(fs.readFileSync(fullPath, 'utf8'), fileName, st.mtimeMs);
      if (parsed && isPidAlive(parsed.pid)) alive.push(parsed);
    } catch {}
  }
  return alive.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function pickBestTrajectory(
  entries: { hub: DaemonHubInfo; summaries: Record<string, RawTrajectorySummary> }[],
  openWorkspaceUris: string[],
): TrajectoryCandidate | null {
  const normOpens = openWorkspaceUris.map(normalizeWorkspaceUri).filter(Boolean);
  const candidates: TrajectoryCandidate[] = [];
  for (const entry of entries) {
    if (!entry.summaries || typeof entry.summaries !== 'object') continue;
    for (const [cascadeId, summary] of Object.entries(entry.summaries)) {
      if (!summary || typeof summary !== 'object') continue;
      const ts = summary.lastModifiedTime ? Date.parse(summary.lastModifiedTime) : NaN;
      candidates.push({
        hub: entry.hub, cascadeId, summary,
        workspaceMatched: matchesOpenWorkspaces(summary.workspaces, normOpens),
        isRunning: summary.status === 'CASCADE_RUN_STATUS_RUNNING',
        lastModifiedMs: Number.isFinite(ts) ? ts : 0,
      });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) =>
    (normOpens.length > 0 && a.workspaceMatched !== b.workspaceMatched ? (a.workspaceMatched ? -1 : 1) : 0)
    || (a.isRunning !== b.isRunning ? (a.isRunning ? -1 : 1) : 0)
    || (b.lastModifiedMs - a.lastModifiedMs)
    || (b.hub.mtimeMs - a.hub.mtimeMs),
  );
  return candidates[0];
}

function getEffectiveUsage(cm: RawChatModel | null | undefined) {
  if (!cm) return { usage: undefined as Record<string, unknown> | undefined, hasErr: false };
  const lastRetry = Array.isArray(cm.retryInfos) && cm.retryInfos.length > 0 ? cm.retryInfos[cm.retryInfos.length - 1] : undefined;
  return { usage: lastRetry?.usage || cm.usage, hasErr: Boolean(lastRetry?.error || cm.error) };
}

function extractBreakdownGroups(cm: RawChatModel | null): { label: string; tokens: number }[] {
  const groups = cm?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown?.groups;
  if (!Array.isArray(groups)) return [];
  const out: { label: string; tokens: number }[] = [];
  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const tokens = toNonNegInt(g.tokenCount ?? g.numTokens ?? g.tokens);
    if (tokens === null || tokens <= 0) continue;
    const raw = g.groupLabel ?? g.label ?? g.type ?? g.groupType ?? g.category;
    out.push({ label: typeof raw === 'string' && raw.trim() ? raw.trim() : 'Other', tokens });
  }
  return out;
}

function computeSpeedMetrics(cm: RawChatModel | null) {
  if (!cm) return null;
  const output = toNonNegInt(getEffectiveUsage(cm).usage?.outputTokens) ?? 0;
  const ttft = parseDurationSec(cm.timeToFirstToken);
  const stream = parseDurationSec(cm.streamingDuration);
  const dur = ttft !== null && stream !== null ? ttft + stream : (ttft ?? stream ?? null);
  const streamingTps = output > 0 && stream !== null && stream > 0.05 ? Number((output / stream).toFixed(1)) : null;
  const tps = output > 0 && dur !== null && dur > 0 ? Number((output / dur).toFixed(1)) : null;
  if (streamingTps === null && tps === null && ttft === null) return null;
  return {
    ttftSec: ttft !== null ? Number(ttft.toFixed(2)) : null,
    streamingSec: stream !== null ? Number(stream.toFixed(2)) : null,
    durationSec: dur !== null ? Number(dur.toFixed(2)) : null,
    streamingTps, tps,
  };
}

export function extractLiveContextSnapshot(
  metadataList: { chatModel?: RawChatModel }[],
  candidate: Pick<TrajectoryCandidate, 'cascadeId' | 'summary' | 'workspaceMatched' | 'isRunning' | 'activeSubagents' | 'totalSubagents'>,
  previousValid?: LiveContextSnapshot | null,
  nowMs = Date.now(),
): LiveContextSnapshot | null {
  const prev = previousValid?.cascadeId === candidate.cascadeId ? previousValid : null;
  const list = Array.isArray(metadataList) ? metadataList : [];
  let latestCm: RawChatModel | null = null;
  let reportedCm: RawChatModel | null = null;
  let speedMetrics: ReturnType<typeof computeSpeedMetrics> = null;
  let speedIsFromLatest = false;

  for (let i = list.length - 1; i >= 0; i--) {
    const cm = list[i]?.chatModel;
    if (!cm || typeof cm !== 'object') continue;
    if (!latestCm) latestCm = cm;
    const { usage, hasErr } = getEffectiveUsage(cm);
    if (!reportedCm && !hasErr && ((toNonNegInt(usage?.inputTokens) ?? 0) + (toNonNegInt(usage?.cacheReadTokens) ?? 0)) > 0) {
      reportedCm = cm;
    }
    if (!speedMetrics) {
      const sp = computeSpeedMetrics(cm);
      if (sp && (sp.streamingTps !== null || sp.tps !== null)) { speedMetrics = sp; speedIsFromLatest = cm === latestCm; }
    }
    if (reportedCm && speedMetrics) break;
  }
  if (!latestCm && !prev) return null;

  const { usage: latestUsage, hasErr: latestHasErr } = getEffectiveUsage(latestCm);
  const latestInp = toNonNegInt(latestUsage?.inputTokens);
  const latestCached = toNonNegInt(latestUsage?.cacheReadTokens);
  const latestHasUsage = !latestHasErr && ((latestInp ?? 0) + (latestCached ?? 0)) > 0;
  const ctxMeta = latestCm?.chatStartMetadata?.contextWindowMetadata;
  const reportedCtxMeta = reportedCm?.chatStartMetadata?.contextWindowMetadata;
  const latestEstimated = toNonNegInt(ctxMeta?.estimatedTokensUsed);
  const estimatedTokens = latestEstimated ?? prev?.estimatedTokens ?? null;
  const budgetTokens = toNonNegInt(ctxMeta?.maxContextTokens) ?? toNonNegInt(reportedCtxMeta?.maxContextTokens) ?? prev?.budgetTokens ?? null;

  const fillFromUsage = (u: Record<string, unknown> | undefined) => {
    const inp = toNonNegInt(u?.inputTokens) ?? 0, cached = toNonNegInt(u?.cacheReadTokens) ?? 0, out = toNonNegInt(u?.outputTokens) ?? 0;
    return { inputTokens: inp, cacheReadTokens: cached, outputTokens: out, thinkingTokens: toNonNegInt(u?.thinkingOutputTokens), responseTokens: toNonNegInt(u?.responseOutputTokens) ?? out, usedTokens: inp + cached + out, isEstimated: false };
  };
  const fromPrev = (usedTokens: number | null, isEstimated: boolean) => ({
    usedTokens, isEstimated, inputTokens: prev?.inputTokens ?? null, cacheReadTokens: prev?.cacheReadTokens ?? null,
    outputTokens: prev?.outputTokens ?? null, thinkingTokens: prev?.thinkingTokens ?? null, responseTokens: prev?.responseTokens ?? null,
  });

  const tok = latestHasUsage ? fillFromUsage(latestUsage)
    : latestEstimated !== null && latestEstimated > 0 ? fromPrev(latestEstimated, true)
    : reportedCm ? fillFromUsage(getEffectiveUsage(reportedCm).usage)
    : prev && prev.usedTokens !== null ? fromPrev(prev.usedTokens, prev.isEstimated)
    : { usedTokens: null as number | null, isEstimated: false, inputTokens: null as number | null, cacheReadTokens: null as number | null, outputTokens: null as number | null, thinkingTokens: null as number | null, responseTokens: null as number | null };

  let isPreviousSpeed = false;
  if (!speedMetrics && prev && (prev.streamingTps !== null || prev.tps !== null)) {
    speedMetrics = { ttftSec: prev.ttftSec, streamingSec: prev.streamingSec, durationSec: prev.durationSec, streamingTps: prev.streamingTps, tps: prev.tps };
    isPreviousSpeed = true;
  } else if (speedMetrics && !speedIsFromLatest) {
    isPreviousSpeed = true;
  }
  if (tok.usedTokens === null && !speedMetrics) return null;

  let turnStepCount = 0, turnThinkingAcc = 0, turnResponseAcc = 0, turnDurAcc = 0;
  for (let i = Math.max(0, list.length - 8); i < list.length; i++) {
    const cm = list[i]?.chatModel;
    if (!cm || typeof cm !== 'object') continue;
    const { usage } = getEffectiveUsage(cm);
    const uIn = toNonNegInt(usage?.inputTokens) ?? 0, uCache = toNonNegInt(usage?.cacheReadTokens) ?? 0, uOut = toNonNegInt(usage?.outputTokens) ?? 0;
    if (uIn + uCache + uOut <= 0) continue;
    turnStepCount++;
    turnThinkingAcc += toNonNegInt(usage?.thinkingOutputTokens) ?? 0;
    turnResponseAcc += toNonNegInt(usage?.responseOutputTokens) ?? uOut;
    turnDurAcc += (parseDurationSec(cm.timeToFirstToken) ?? 0) + (parseDurationSec(cm.streamingDuration) ?? 0);
  }

  const hasBudget = tok.usedTokens !== null && budgetTokens !== null && budgetTokens > 0;
  const latestGroups = extractBreakdownGroups(latestCm);
  const breakdownGroups = latestGroups.length > 0 ? latestGroups : extractBreakdownGroups(reportedCm);
  return {
    cascadeId: candidate.cascadeId,
    title: String(candidate.summary?.summary || prev?.title || '').trim(),
    modelName: String(latestCm?.modelDisplayName || latestCm?.responseModel || latestCm?.model || prev?.modelName || '').trim(),
    isRunning: candidate.isRunning, workspaceMatched: candidate.workspaceMatched,
    ...tok, budgetTokens, estimatedTokens,
    percent: hasBudget ? Number(((tok.usedTokens! / budgetTokens!) * 100).toFixed(1)) : null,
    remainingToCompactTokens: hasBudget ? Math.max(0, Math.round(budgetTokens! * 0.85) - tok.usedTokens!) : null,
    ttftSec: speedMetrics?.ttftSec ?? null, streamingSec: speedMetrics?.streamingSec ?? null,
    durationSec: speedMetrics?.durationSec ?? null, streamingTps: speedMetrics?.streamingTps ?? null,
    tps: speedMetrics?.tps ?? null, isPreviousSpeed,
    breakdownGroups: breakdownGroups.length > 0 ? breakdownGroups : (prev?.breakdownGroups ?? []),
    turnStepCount: turnStepCount > 0 ? turnStepCount : (prev?.turnStepCount ?? 0),
    turnThinkingTokens: turnStepCount > 0 ? turnThinkingAcc : (prev?.turnThinkingTokens ?? null),
    turnResponseTokens: turnStepCount > 0 ? turnResponseAcc : (prev?.turnResponseTokens ?? null),
    turnDurationSec: turnStepCount > 0 && turnDurAcc > 0 ? Number(turnDurAcc.toFixed(1)) : (prev?.turnDurationSec ?? null),
    activeSubagents: candidate.activeSubagents ?? 0, totalSubagents: candidate.totalSubagents ?? 0,
    updatedAt: nowMs,
  };
}

export async function daemonHubRpcPost(
  hub: DaemonHubInfo, method: string, body: Record<string, unknown>, timeoutMs: number,
): Promise<unknown> {
  const res = await httpRequest(`http://127.0.0.1:${hub.httpPort}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST', timeoutMs,
    headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': hub.csrfToken, 'Connect-Protocol-Version': '1' },
    body: JSON.stringify(body || {}),
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(res.body);
}

export class LiveContextMeter implements vscode.Disposable {
  private _snapshot: LiveContextSnapshot | null = null;
  private _knownOffsetMap = new Map<string, number>();
  private _lastRunningAt = 0;
  private _inFlight: Promise<LiveContextSnapshot | null> | null = null;
  private _timer: NodeJS.Timeout | null = null;
  private _active = false; private _disposed = false;
  private _disposables: vscode.Disposable[] = [];
  private _emitter = new vscode.EventEmitter<LiveContextSnapshot | null>();
  public readonly onDidChange = this._emitter.event;

  constructor(private readonly _deps: LiveContextRpcDeps = {}) {
    this._disposables.push(
      this._emitter,
      vscode.window.onDidChangeWindowState((s) => { if (s.focused && this._active) void this.refreshNow(); }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => { if (this._active) void this.refreshNow(); }),
    );
  }

  getSnapshot(): LiveContextSnapshot | null { return this._snapshot; }

  setEnabled(enabled: boolean): void {
    if (this._disposed || enabled === this._active) return;
    this._active = enabled;
    if (!enabled) this._clearTimer();
    else this._scheduleNext(300);
  }

  async refreshNow(): Promise<LiveContextSnapshot | null> {
    if (this._disposed) return null;
    if (this._inFlight) return this._inFlight;
    this._inFlight = this._pollOnce().finally(() => {
      this._inFlight = null;
      if (this._active && !this._disposed) this._scheduleNext(this._computeNextIntervalMs());
    });
    return this._inFlight;
  }

  private _computeNextIntervalMs(): number {
    const focused = this._deps.isWindowFocused ? this._deps.isWindowFocused() : vscode.window.state.focused;
    if (!focused) return DORMANT_POLL_MS;
    if (this._snapshot?.isRunning || Date.now() - this._lastRunningAt < RECENT_ACTIVE_HOLD_MS) return FAST_POLL_MS;
    return this._snapshot ? IDLE_POLL_MS : DORMANT_POLL_MS;
  }

  private _clearTimer(): void { if (this._timer) { clearTimeout(this._timer); this._timer = null; } }

  private _scheduleNext(delayMs: number): void {
    this._clearTimer();
    if (!this._active || this._disposed) return;
    this._timer = setTimeout(() => { this._timer = null; void this.refreshNow(); }, delayMs);
  }

  private async _pollOnce(): Promise<LiveContextSnapshot | null> {
    const rpcPost = this._deps.rpcPost || daemonHubRpcPost;
    const hubs = discoverAliveHubDaemons(this._deps.daemonDir || getDefaultDaemonDir(), this._deps.isPidAlive || isPidAliveDefault);
    if (hubs.length === 0) { this._setSnapshot(null); return null; }

    const validEntries = (await Promise.all(hubs.slice(0, 4).map(async (hub) => {
      try {
        const resp = (await rpcPost(hub, 'GetAllCascadeTrajectories', {}, RPC_TIMEOUT_MS)) as { trajectorySummaries?: Record<string, RawTrajectorySummary> };
        return { hub, summaries: resp?.trajectorySummaries || {} };
      } catch { return null; }
    }))).filter((r): r is { hub: DaemonHubInfo; summaries: Record<string, RawTrajectorySummary> } => r !== null);

    if (validEntries.length === 0) { this._setSnapshot(null); return null; }
    const openUris = this._deps.getWorkspaceUris ? this._deps.getWorkspaceUris() : (vscode.workspace.workspaceFolders || []).map((f) => f.uri.toString());
    const best = pickBestTrajectory(validEntries, openUris);
    if (!best) { this._setSnapshot(null); return null; }

    const normOpens = openUris.map(normalizeWorkspaceUri).filter(Boolean);
    let activeSubagents = 0, totalSubagents = 0;
    for (const entry of validEntries) {
      for (const [cid, sum] of Object.entries(entry.summaries || {})) {
        if (!sum || cid === best.cascadeId) continue;
        if (normOpens.length > 0 && !matchesOpenWorkspaces(sum.workspaces, normOpens)) continue;
        totalSubagents++;
        if (sum.status === 'CASCADE_RUN_STATUS_RUNNING') activeSubagents++;
      }
    }
    best.activeSubagents = activeSubagents;
    best.totalSubagents = totalSubagents;
    if (best.isRunning) this._lastRunningAt = Date.now();

    const knownCount = this._knownOffsetMap.get(best.cascadeId) || 0;
    const offset = knownCount > 8 ? knownCount - 8 : 0;
    let list: { chatModel?: RawChatModel }[];
    try {
      const fetchMeta = async (off: number) => {
        const r = (await rpcPost(best.hub, 'GetCascadeTrajectoryGeneratorMetadata', { cascadeId: best.cascadeId, generatorMetadataOffset: off, includeMessages: false }, RPC_TIMEOUT_MS)) as { generatorMetadata?: { chatModel?: RawChatModel }[] };
        return Array.isArray(r?.generatorMetadata) ? r.generatorMetadata : [];
      };
      list = await fetchMeta(offset);
      const nextCount = offset > 0 && list.length === 0 ? (list = await fetchMeta(0)).length : offset + list.length;
      this._knownOffsetMap.delete(best.cascadeId);
      this._knownOffsetMap.set(best.cascadeId, nextCount);
      if (this._knownOffsetMap.size > 64) {
        const oldest = this._knownOffsetMap.keys().next().value;
        if (oldest !== undefined) this._knownOffsetMap.delete(oldest);
      }
    } catch { return this._snapshot; }

    const next = extractLiveContextSnapshot(list, best, this._snapshot);
    this._setSnapshot(next);
    return next;
  }

  private _setSnapshot(next: LiveContextSnapshot | null): void {
    const key = (s: LiveContextSnapshot | null) => (s ? JSON.stringify({ ...s, updatedAt: 0 }) : '');
    const changed = key(this._snapshot) !== key(next);
    this._snapshot = next;
    if (changed) this._emitter.fire(next);
  }

  dispose(): void {
    this._disposed = true;
    this._active = false;
    this._clearTimer();
    for (const d of this._disposables) { try { d.dispose(); } catch {} }
    this._disposables = [];
  }
}
