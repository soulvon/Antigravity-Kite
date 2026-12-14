/** 额度查询服务：活跃号优先本机 LS RPC，手动/回退走 Cloud Code 元数据接口 */
import { StoredAccount, UsageSnapshot, AccountHealth, ModelQuota } from './types';
import * as accountStore from './accountStore';
import { t } from './i18n';
import * as httpClient from './httpClient';
import { logWarn } from './logger';
import { computeTokenFingerprint, refreshGoogleAccessToken } from './googleOAuth';
import { DaemonHubInfo, daemonHubRpcPost, discoverAliveHubDaemons } from './liveContextMeter';

export { computeTokenFingerprint } from './googleOAuth';

const CLOUDCODE_DAILY_URL = 'https://daily-cloudcode-pa.googleapis.com', CLOUDCODE_PROD_URL = 'https://cloudcode-pa.googleapis.com';
const HTTP_TIMEOUT_MS = 12000, LOCAL_LS_STATUS_TIMEOUT_MS = 3000, LOCAL_LS_QUOTA_TIMEOUT_MS = 5000, WEEKLY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const TIER_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_LOCAL_LS_HUB_PROBES = 16;
const FALLBACK_IDE_VERSION = '2.35.2', GOOGLE_API_CLIENT_VERSION = '10.3.0', NODE_VERSION = '22.21.1', SUMMARY_CLIENT_ID = '1003475615';

interface CloudCodeQuotaResponse { models?: Record<string, { displayName?: string; model?: string; quotaInfo?: { remainingFraction?: number; resetTime?: string } }>; }
interface AvailableCredit { creditType?: string; creditAmount?: string; minimumCreditAmountForUsage?: string; }
interface LoadCodeAssistTier { id?: string; name?: string; availableCredits?: AvailableCredit[]; }
interface LoadCodeAssistResponse { currentTier?: LoadCodeAssistTier; paidTier?: LoadCodeAssistTier; cloudaicompanionProject?: string | { id?: string }; }
interface QuotaSummaryResponse { groups?: Array<{ displayName?: string; description?: string; buckets?: Array<{ bucketId?: string; displayName?: string; window?: string; resetTime?: string; remainingFraction?: number }> }>; }
interface ProjectInfo { projectId?: string; tierId: string; availableAICredits?: number; loadError?: string; }

const PLATFORM_MAP: Record<string, string> = {
  'darwin/amd64': 'DARWIN_AMD64', 'darwin/arm64': 'DARWIN_ARM64',
  'linux/amd64': 'LINUX_AMD64', 'linux/arm64': 'LINUX_ARM64', 'windows/amd64': 'WINDOWS_AMD64',
};
const getOsName = () => (process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux');
const getArchName = () => (process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch);

function resolveClientIdeVersion(): string {
  try {
    for (const hub of discoverAliveHubDaemons()) {
      const ver = typeof hub.lsVersion === 'string' ? hub.lsVersion.trim() : '';
      if (/^\d+\.\d+\.\d+/.test(ver)) return ver;
    }
  } catch {}
  return FALLBACK_IDE_VERSION;
}

function getCloudCodeMetadata(ideVersion = resolveClientIdeVersion()): Record<string, string> {
  return {
    ideName: 'antigravity', ideType: 'ANTIGRAVITY', ideVersion, pluginVersion: ideVersion,
    platform: PLATFORM_MAP[`${getOsName()}/${getArchName()}`] || 'PLATFORM_UNSPECIFIED',
    updateChannel: 'stable', pluginType: 'GEMINI',
  };
}

export async function refreshAccessToken(refreshToken: string): Promise<{ accessToken: string; idToken?: string; expiresIn?: number } | null> {
  const refreshed = await refreshGoogleAccessToken(refreshToken);
  return refreshed ? { accessToken: refreshed.accessToken, idToken: refreshed.idToken, expiresIn: refreshed.expiresIn } : null;
}

const tokenRefreshInFlight = new Map<string, Promise<string | null>>();

export async function ensureFreshToken(account: StoredAccount, minValidityMs = 60000, forceRefresh = false): Promise<string> {
  if (!forceRefresh && account.accessToken && account.expiresAt) {
    if (Date.now() < new Date(account.expiresAt).getTime() - minValidityMs) return account.accessToken;
  }
  if (account.refreshToken) {
    const key = account.email.toLowerCase();
    let pending = tokenRefreshInFlight.get(key);
    if (!pending) {
      const refreshToken = account.refreshToken;
      pending = (async () => {
        const refreshed = await refreshAccessToken(refreshToken);
        if (!refreshed) return null;
        const now = Date.now();
        const ttlSec = typeof refreshed.expiresIn === 'number' && Number.isFinite(refreshed.expiresIn) && refreshed.expiresIn > 0 ? refreshed.expiresIn : 3600;
        const updates: Partial<StoredAccount> = {
          accessToken: refreshed.accessToken,
          expiresAt: new Date(now + ttlSec * 1000).toISOString(),
          verifiedAtHash: computeTokenFingerprint(refreshed.accessToken),
          verifiedAt: now,
          ...(refreshed.idToken ? { idToken: refreshed.idToken } : {}),
        };
        Object.assign(account, updates);
        accountStore.update(account.email, updates);
        return refreshed.accessToken;
      })().finally(() => tokenRefreshInFlight.delete(key));
      tokenRefreshInFlight.set(key, pending);
    }
    const freshToken = await pending;
    if (freshToken) { account.accessToken = freshToken; return freshToken; }
  }
  if (!account.accessToken) throw new Error('AUTH_EXPIRED: token refresh failed');
  return account.accessToken;
}

interface CloudCodeFetchOpts {
  maxRetries?: number;
  timeoutMs?: number;
  retryDelayMs?: number;
}

function isRetryableCloudNetError(err: unknown): boolean {
  const code = String((err as NodeJS.ErrnoException)?.code || '');
  const msg = describeError(err);
  return NETWORK_FAIL_PATTERN.test(msg) || /^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND)$/i.test(code);
}

async function cloudCodeFetch<T>(
  url: string,
  body: object,
  accessToken: string,
  extraHeaders: Record<string, string>,
  optsOrRetries: number | CloudCodeFetchOpts = 1,
): Promise<T> {
  const opts = typeof optsOrRetries === 'number' ? { maxRetries: optsOrRetries } : optsOrRetries;
  const maxRetries = Math.max(1, opts.maxRetries ?? 1);
  const timeoutMs = opts.timeoutMs ?? HTTP_TIMEOUT_MS;
  const baseRetryDelay = opts.retryDelayMs ?? 800;
  const payloadStr = JSON.stringify(body);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    let shouldRetry = false;
    try {
      // 走统一的 httpClient.httpRequest（Node https.request）+ 外层硬超时兜底，
      // 避开 VS Code 扩展宿主 @vscode/proxy-agent createFetchPatch 无 AbortSignal 的 IPC 挂死风险
      const res = await new Promise<httpClient.HttpResponse>((resolve, reject) => {
        let settled = false;
        const hardTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const err = new Error(`CloudCode request timeout after ${timeoutMs}ms`) as NodeJS.ErrnoException;
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timeoutMs + 500);
        httpClient.httpRequest(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'Accept-Encoding': 'gzip',
            ...extraHeaders,
          },
          body: payloadStr,
          timeoutMs,
          freshConnection: attempt > 1,
        }).then(
          (r) => { if (!settled) { settled = true; clearTimeout(hardTimer); resolve(r); } },
          (e) => { if (!settled) { settled = true; clearTimeout(hardTimer); reject(e); } },
        );
      });

      if (res.status === 401) throw new Error('AUTH_EXPIRED');
      if (res.status < 200 || res.status >= 300) {
        if (attempt < maxRetries && (res.status === 429 || res.status >= 500)) shouldRetry = true;
        else throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 800)}`);
      } else {
        return res.body ? JSON.parse(res.body) as T : {} as T;
      }
    } catch (err) {
      if (attempt < maxRetries && isRetryableCloudNetError(err)) {
        shouldRetry = true;
        logWarn('usage.cloud.retry', { url, attempt, maxRetries, error: describeError(err).slice(0, 180) });
      } else {
        throw err;
      }
    }
    if (shouldRetry) await new Promise((r) => setTimeout(r, baseRetryDelay * attempt));
  }
  throw new Error(`${url}: max retries exceeded`);
}

export const cloudCodePostForTest = cloudCodeFetch;

function loadCodeAssistRequest<T>(body: object, accessToken: string, useProductionUrl = false): Promise<T> {
  const ideVersion = resolveClientIdeVersion(), base = useProductionUrl ? CLOUDCODE_PROD_URL : CLOUDCODE_DAILY_URL;
  return cloudCodeFetch<T>(`${base}/v1internal:loadCodeAssist`, body, accessToken, {
    'User-Agent': `antigravity/${ideVersion} ${getOsName()}/${getArchName()} google-api-nodejs-client/${GOOGLE_API_CLIENT_VERSION}`,
    'x-goog-api-client': `gl-node/${NODE_VERSION}`, Accept: '*/*', 'Accept-Encoding': 'gzip, deflate, br',
  }, 2);
}

function isFreeOrStarterTier(tier?: LoadCodeAssistTier): boolean {
  if (!tier) return true;
  const combined = `${tier.id || ''} ${tier.name || ''}`.toLowerCase();
  return !combined.trim() || /\bfree\b|free-tier|starter/.test(combined);
}

function sumAvailableCredits(credits?: AvailableCredit[]): number | undefined {
  if (!Array.isArray(credits) || credits.length === 0) return undefined;
  let total = 0, hasValid = false;
  for (const c of credits) {
    if (!c.creditAmount) continue;
    const parsed = parseFloat(c.creditAmount.replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed > 0) { total += parsed; hasValid = true; }
  }
  return hasValid ? Math.round(total) : undefined;
}

async function loadProjectInfo(accessToken: string): Promise<ProjectInfo> {
  const data1 = await loadCodeAssistRequest<LoadCodeAssistResponse>({ metadata: getCloudCodeMetadata(), mode: 'FULL_ELIGIBILITY_CHECK' }, accessToken);
  const proj = data1.cloudaicompanionProject;
  const projectId = typeof proj === 'string' && proj ? proj : (proj && typeof proj === 'object' ? proj.id : undefined);
  const tierId = data1.paidTier?.id ? (data1.paidTier.name || data1.paidTier.id) : 'FREE';
  const isPaid = Boolean(data1.paidTier?.id) && !isFreeOrStarterTier(data1.paidTier);

  let availableAICredits: number | undefined;
  let loadError: string | undefined;
  if (projectId && isPaid) {
    try {
      const data2 = await loadCodeAssistRequest<LoadCodeAssistResponse>(
        { metadata: getCloudCodeMetadata(), mode: 'FULL_ELIGIBILITY_CHECK', cloudaicompanionProject: projectId },
        accessToken,
        true,
      );
      availableAICredits = sumAvailableCredits(data2.paidTier?.availableCredits);
    } catch (e) {
      loadError = t('errCreditsFetch') + (e instanceof Error ? e.message : String(e));
      console.warn('[UsageService]', loadError);
    }
  }
  return { projectId, tierId, availableAICredits, loadError };
}

const SUMMARY_BUCKET_MAP: Record<string, { family: 'claude' | 'gemini' | 'argon'; window: '5h' | 'weekly' }> = {
  '3p-5h': { family: 'claude', window: '5h' }, '3p-weekly': { family: 'claude', window: 'weekly' },
  'gemini-5h': { family: 'gemini', window: '5h' }, 'gemini-weekly': { family: 'gemini', window: 'weekly' },
  'gemini-argon-5h': { family: 'argon', window: '5h' }, 'gemini-argon-wtu-weekly': { family: 'argon', window: 'weekly' },
};
const FAMILY_LABELS: Record<'claude' | 'gemini' | 'argon', string> = { claude: 'Claude', gemini: 'Gemini', argon: 'Gemini 4' };

function mapSummaryBucket(bucketId: string): { family: 'claude' | 'gemini' | 'argon'; window: '5h' | 'weekly' } | undefined {
  if (SUMMARY_BUCKET_MAP[bucketId]) return SUMMARY_BUCKET_MAP[bucketId];
  if (bucketId.startsWith('gemini-argon-')) {
    if (bucketId.endsWith('weekly')) return { family: 'argon', window: 'weekly' };
    if (bucketId.endsWith('5h')) return { family: 'argon', window: '5h' };
  }
  return undefined;
}

function resolveQuotaPercent(fraction: unknown, resetTime?: string): number | null {
  if (typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1) return Math.round(fraction * 100);
  if (typeof resetTime === 'string' && resetTime.trim().length > 0 && Number.isFinite(Date.parse(resetTime))) return 0;
  return null;
}

export function extractQuotaFromSummary(response: QuotaSummaryResponse): ModelQuota[] {
  const modelQuotas: ModelQuota[] = [];
  const unmapped: string[] = [];
  for (const group of response?.groups || []) {
    for (const bucket of group.buckets || []) {
      const mapped = bucket.bucketId ? mapSummaryBucket(bucket.bucketId) : undefined;
      if (!mapped) { unmapped.push(`${group.displayName || '?'}/${bucket.bucketId || '(no id)'}`); continue; }
      const percent = resolveQuotaPercent(bucket.remainingFraction, bucket.resetTime);
      if (percent === null) continue;
      const fl = FAMILY_LABELS[mapped.family];
      modelQuotas.push({
        label: mapped.window === '5h' ? `${fl} 5h` : `${fl} ${t('quotaWeekly')}`,
        modelId: `${mapped.family}:${mapped.window}`,
        remainingPercent: percent,
        resetTime: bucket.resetTime,
      });
    }
  }
  if (unmapped.length > 0) console.warn('[UsageService] 未识别的配额分组（已忽略）:', unmapped.join(', '));
  return modelQuotas;
}

const MODEL_BLACKLIST = new Set([
  'chat_20706', 'chat_23310', 'gemini-2.5-flash', 'gemini-2.5-flash-thinking', 'gemini-2.5-flash-lite', 'gemini-2.5-pro',
  'model_chat_20706', 'model_chat_23310', 'model_google_gemini_2_5_flash', 'model_google_gemini_2_5_flash_thinking',
  'model_google_gemini_2_5_flash_lite', 'model_google_gemini_2_5_pro', 'model_placeholder_m19', 'model_placeholder_m28',
]);

export function extractQuotaFromModels(response: CloudCodeQuotaResponse['models']): UsageSnapshot {
  const windows = new Map<string, { minPct: number; resetTime?: string }>();
  if (response) {
    const now = Date.now();
    for (const [key, model] of Object.entries(response)) {
      const rawKey = key.toLowerCase();
      const rawModel = (model.model || '').toLowerCase();
      if (MODEL_BLACKLIST.has(rawKey) || MODEL_BLACKLIST.has(rawModel)) continue;
      const haystack = `${rawKey} ${rawModel} ${(model.displayName || '').toLowerCase()}`;
      const isClaude = /claude|anthropic|gpt|openai/.test(haystack);
      if (!isClaude && !/gemini/.test(haystack)) continue;
      const quota = model.quotaInfo;
      const percent = resolveQuotaPercent(quota?.remainingFraction, quota?.resetTime);
      if (percent === null) continue;
      const resetMs = quota?.resetTime ? Date.parse(quota.resetTime) : NaN;
      const win = Number.isFinite(resetMs) && resetMs - now > WEEKLY_WINDOW_MS ? 'weekly' : '5h';
      const mapKey = `${isClaude ? 'claude' : 'gemini'}:${win}`;
      const existing = windows.get(mapKey);
      if (!existing || percent < existing.minPct) windows.set(mapKey, { minPct: percent, resetTime: quota?.resetTime });
    }
  }
  const modelQuotas: ModelQuota[] = [];
  let minPercent = 100;
  for (const [fKey, fLabel] of [['claude', 'Claude'], ['gemini', 'Gemini']] as const) {
    for (const [wKey, wLabel] of [['5h', '5h'], ['weekly', t('quotaWeekly')]] as const) {
      const entry = windows.get(`${fKey}:${wKey}`);
      if (!entry) continue;
      modelQuotas.push({ label: `${fLabel} ${wLabel}`, modelId: `${fKey}:${wKey}`, remainingPercent: entry.minPct, resetTime: entry.resetTime });
      if (entry.minPct < minPercent) minPercent = entry.minPct;
    }
  }
  return { minRemainingPercent: modelQuotas.length > 0 ? minPercent : 0, models: modelQuotas, updatedAt: Date.now() };
}

export interface LocalLsQuotaDeps { discoverHubs?: () => DaemonHubInfo[]; rpcPost?: (hub: DaemonHubInfo, method: string, body: Record<string, unknown>, timeoutMs: number) => Promise<unknown>; }
interface LocalUserStatusResponse { userStatus?: { email?: string; name?: string; userTier?: LoadCodeAssistTier; planStatus?: { planInfo?: { planName?: string; teamsTier?: string } } }; }

export async function fetchUsageFromLocalLs(email: string, deps: LocalLsQuotaDeps = {}): Promise<UsageSnapshot | null> {
  const targetLower = String(email || '').trim().toLowerCase();
  if (!targetLower) return null;
  const rawHubs = (deps.discoverHubs || discoverAliveHubDaemons)();
  const rpcPost = deps.rpcPost || daemonHubRpcPost;

  // 按端口去重并并行探测 GetUserStatus，避免 Windows 下旧 PID 复用产生的死 hub_*.json 堵死前 4 个槽位
  const seenPorts = new Set<number>();
  const candidates: DaemonHubInfo[] = [];
  for (const h of rawHubs) {
    if (seenPorts.has(h.httpPort)) continue;
    seenPorts.add(h.httpPort);
    candidates.push(h);
    if (candidates.length >= MAX_LOCAL_LS_HUB_PROBES) break;
  }
  if (candidates.length === 0) return null;

  const statusResults = await Promise.allSettled(
    candidates.map((hub) => rpcPost(hub, 'GetUserStatus', {}, LOCAL_LS_STATUS_TIMEOUT_MS) as Promise<LocalUserStatusResponse>),
  );

  for (let i = 0; i < candidates.length; i++) {
    const settled = statusResults[i];
    if (settled.status !== 'fulfilled') continue;
    const userStatus = settled.value?.userStatus;
    const hubEmail = typeof userStatus?.email === 'string' ? userStatus.email.trim().toLowerCase() : '';
    if (!hubEmail || hubEmail !== targetLower) continue;

    let summaryModels: ModelQuota[];
    try {
      const summaryRpc = (await rpcPost(candidates[i], 'RetrieveUserQuotaSummary', {}, LOCAL_LS_QUOTA_TIMEOUT_MS)) as { response?: QuotaSummaryResponse; groups?: QuotaSummaryResponse['groups'] };
      summaryModels = extractQuotaFromSummary(summaryRpc?.response ?? { groups: summaryRpc?.groups });
      if (summaryModels.length === 0) continue;
    } catch { continue; }

    const now = Date.now();
    const userTier = userStatus?.userTier;
    return {
      minRemainingPercent: Math.min(...summaryModels.map((m) => m.remainingPercent)),
      models: summaryModels,
      tierId: userTier?.name || userTier?.id || userStatus?.planStatus?.planInfo?.planName || 'FREE',
      tierCheckedAt: now,
      availableAICredits: sumAvailableCredits(userTier?.availableCredits),
      updatedAt: now,
    };
  }
  return null;
}

export interface FetchUsageOptions {
  existingTierId?: string;
  existingCredits?: number;
  existingTierCheckedAt?: number;
  /** 强制重新查询 loadCodeAssist 刷新订阅档位与 AI 积分（单号手动刷新或旧快照带错误时开启） */
  forceTierRefresh?: boolean;
}

export async function fetchUsage(account: StoredAccount, opts: FetchUsageOptions = {}): Promise<UsageSnapshot> {
  if (!account.accessToken && !account.refreshToken) throw new Error('No access token');
  let accessToken = await ensureFreshToken(account);
  const withAuthRetry = async <T>(fn: (tok: string) => Promise<T>): Promise<T> => {
    try { return await fn(accessToken); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (account.refreshToken && /AUTH_EXPIRED|HTTP 401\b/i.test(msg)) {
        const renewed = await ensureFreshToken(account, 60000, true);
        if (renewed && renewed !== accessToken) { accessToken = renewed; return fn(accessToken); }
      }
      throw err;
    }
  };

  let projectInfo: ProjectInfo;
  const tierAgeOk = typeof opts.existingTierCheckedAt === 'number'
    && Number.isFinite(opts.existingTierCheckedAt)
    && Date.now() - opts.existingTierCheckedAt < TIER_REFRESH_TTL_MS;
  const canSkipProjectInfo = !opts.forceTierRefresh && Boolean(account.projectId) && Boolean(opts.existingTierId) && tierAgeOk;
  let tierCheckedAt = opts.existingTierCheckedAt;
  if (canSkipProjectInfo) {
    projectInfo = { projectId: account.projectId, tierId: opts.existingTierId!, availableAICredits: opts.existingCredits };
  } else {
    projectInfo = await withAuthRetry((tok) => loadProjectInfo(tok));
    tierCheckedAt = Date.now();
    if (projectInfo.projectId && projectInfo.projectId !== account.projectId) {
      account.projectId = projectInfo.projectId;
      accountStore.update(account.email, { projectId: projectInfo.projectId });
    }
  }

  const ideVer = resolveClientIdeVersion();
  const payload = projectInfo.projectId ? { project: projectInfo.projectId } : {};
  let snapshot: UsageSnapshot;
  try {
    const summary = await withAuthRetry((tok) =>
      cloudCodeFetch<QuotaSummaryResponse>(
        `${CLOUDCODE_DAILY_URL}/v1internal:retrieveUserQuotaSummary`, payload, tok,
        { 'User-Agent': `antigravity/${ideVer} (aidev_client; os_type=${getOsName()}; arch=${getArchName()}; cl=${SUMMARY_CLIENT_ID})` }, 2,
      ));
    const summaryModels = extractQuotaFromSummary(summary);
    if (summaryModels.length === 0) throw new Error(t('usNoQuotaBuckets'));
    snapshot = { minRemainingPercent: Math.min(...summaryModels.map((m) => m.remainingPercent)), models: summaryModels, updatedAt: Date.now() };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    if (AUTH_FAIL_PATTERN.test(reason) || TOS_BAN_PATTERN.test(reason)) throw e;
    console.warn('[UsageService] 周限摘要获取失败，退回模型级推断:', reason);
    const modelsResponse = await withAuthRetry((tok) => cloudCodeFetch<CloudCodeQuotaResponse>(
      `${CLOUDCODE_DAILY_URL}/v1internal:fetchAvailableModels`, payload, tok,
      { 'User-Agent': `antigravity/${ideVer} ${getOsName()}/${getArchName()}` }, 2,
    ));
    snapshot = extractQuotaFromModels(modelsResponse.models);
    snapshot.loadError = t('errQuotaSummaryFallback') + reason;
  }

  snapshot.tierId = projectInfo.tierId;
  snapshot.tierCheckedAt = tierCheckedAt;
  snapshot.availableAICredits = projectInfo.availableAICredits;
  if (projectInfo.loadError) snapshot.loadError = snapshot.loadError ? `${snapshot.loadError}；${projectInfo.loadError}` : projectInfo.loadError;
  if (snapshot.models.length === 0 && !snapshot.loadError) snapshot.loadError = t('usNoQuotaModels');
  return snapshot;
}

const TOS_BAN_PATTERN = /tos_violation|violation of terms of service|disabled in this account/i;
const AUTH_FAIL_PATTERN = /auth_expired|invalid_grant|invalid_credentials|unauthenticated|http 401\b|no access token/i;
const NETWORK_FAIL_PATTERN = /fetch failed|und_err_|econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|ehostunreach|enetunreach|socket hang up|network (error|unavailable|unreachable)|proxy|tls|ssl|certificate|timeout|timed out|aborted|abort/i;

export function describeError(e: unknown): string {
  const err = e instanceof Error ? e : new Error(String(e));
  const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
  const parts = cause ? [cause.code, cause.message].filter(Boolean).join(' ') : '';
  return parts ? `${err.message} | cause: ${parts}` : err.message;
}

export function classifyAccountError(message: string): AccountHealth['status'] {
  if (TOS_BAN_PATTERN.test(message)) return 'banned';
  if (AUTH_FAIL_PATTERN.test(message)) return 'auth_invalid';
  if (NETWORK_FAIL_PATTERN.test(message)) return 'unreachable';
  return 'unknown';
}
