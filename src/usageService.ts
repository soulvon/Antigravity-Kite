/** 额度查询服务：活跃号优先本机 LS RPC，手动/回退走 Cloud Code 元数据接口（兼容 2.40+ Unified 消费轨道头） */
import { OAuthClientKey, StoredAccount, UsageSnapshot, AccountHealth, ModelQuota } from './types';
import * as accountStore from './accountStore';
import { t } from './i18n';
import * as httpClient from './httpClient';
import { logWarn } from './logger';
import * as googleOAuth from './googleOAuth';
import {
  BUILTIN_PERSONAL_CLIENT_KEY, BUILTIN_UNIFIED_CLIENT_KEY, computeTokenFingerprint, isGcpEnterpriseAccount,
  normalizeOAuthClientKey, RefreshTokenOutcome, resolveAccountPrimaryClientKey,
} from './googleOAuth';
import { DaemonHubInfo, daemonHubRpcPost, discoverAliveHubDaemons } from './liveContextMeter';

export { computeTokenFingerprint } from './googleOAuth';

const CLOUDCODE_DAILY_URL = 'https://daily-cloudcode-pa.googleapis.com', CLOUDCODE_PROD_URL = 'https://cloudcode-pa.googleapis.com';
const HTTP_TIMEOUT_MS = 12000, CREDITS_TIMEOUT_MS = 5000, LOCAL_LS_STATUS_TIMEOUT_MS = 1500, LOCAL_LS_QUOTA_TIMEOUT_MS = 4000, WEEKLY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const TIER_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_LOCAL_LS_HUB_PROBES = 16;
const FALLBACK_IDE_VERSION = '2.43.1', GOOGLE_API_CLIENT_VERSION = '10.3.0', NODE_VERSION = '22.21.1', SUMMARY_CLIENT_ID = '1003475615';
const CONSUMER_PROJECT_ID = 'aicode-consumers';
const CONSUMER_TRACK_HEADER = 'X-Aicode-Account-Track';

interface CloudCodeQuotaResponse { models?: Record<string, { displayName?: string; model?: string; quotaInfo?: { remainingFraction?: number; resetTime?: string } }>; }
interface AvailableCredit { creditType?: string; creditAmount?: string; minimumCreditAmountForUsage?: string; }
interface LoadCodeAssistTier { id?: string; name?: string; usesGcpTos?: boolean; isDefault?: boolean; availableCredits?: AvailableCredit[]; }
interface LoadCodeAssistIneligibleTier { reasonCode?: string; }
interface LoadCodeAssistResponse {
  currentTier?: LoadCodeAssistTier;
  paidTier?: LoadCodeAssistTier;
  allowedTiers?: LoadCodeAssistTier[];
  ineligibleTiers?: LoadCodeAssistIneligibleTier[];
  isWorkspaceUser?: boolean;
  cloudaicompanionProject?: string | { id?: string };
}
interface QuotaSummaryResponse { groups?: Array<{ displayName?: string; description?: string; buckets?: Array<{ bucketId?: string; displayName?: string; window?: string; resetTime?: string; remainingFraction?: number }> }>; }
interface ProjectInfo {
  projectId?: string;
  tierId: string;
  availableAICredits?: number;
  loadError?: string;
  consumerTrack?: boolean;
  creditsTask?: Promise<{ availableAICredits?: number; loadError?: string }>;
}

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

export async function refreshAccessToken(
  refreshToken: string,
  opts?: { clientKey?: OAuthClientKey; isGcpTos?: boolean },
): Promise<{ accessToken: string; refreshToken?: string; idToken?: string; expiresIn?: number; oauthClientKey?: OAuthClientKey } | null> {
  const refreshed = opts && (opts.clientKey || opts.isGcpTos !== undefined)
    ? await googleOAuth.refreshGoogleAccessToken(refreshToken, { clientKey: opts.clientKey, isGcpTos: opts.isGcpTos })
    : await googleOAuth.refreshGoogleAccessToken(refreshToken);
  return refreshed
    ? { accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken, idToken: refreshed.idToken, expiresIn: refreshed.expiresIn, oauthClientKey: refreshed.oauthClientKey }
    : null;
}

async function refreshSlotDetailed(slot: RefreshSlotCandidate): Promise<RefreshTokenOutcome> {
  if ((googleOAuth.refreshGoogleAccessToken as { __kiteNative?: boolean }).__kiteNative) {
    return googleOAuth.refreshGoogleAccessTokenDetailed(slot.refreshToken, { clientKey: slot.key, isGcpTos: slot.isGcpTos });
  }
  const simple = await googleOAuth.refreshGoogleAccessToken(slot.refreshToken, { clientKey: slot.key, isGcpTos: slot.isGcpTos });
  return simple
    ? { ok: true, accessToken: simple.accessToken, refreshToken: simple.refreshToken, idToken: simple.idToken, expiresIn: simple.expiresIn, oauthClientKey: simple.oauthClientKey, attempts: 1 }
    : { ok: false, kind: 'auth_rejected', detail: 'token refresh failed', attempts: 1 };
}

const tokenRefreshInFlight = new Map<string, Promise<string>>();

interface RefreshSlotCandidate {
  key: OAuthClientKey;
  refreshToken: string;
  isGcpTos?: boolean;
  isPrimary: boolean;
}

function collectQuotaRefreshSlots(account: StoredAccount): RefreshSlotCandidate[] {
  const slots: RefreshSlotCandidate[] = [];
  const seenRt = new Set<string>();
  const primaryKey = resolveAccountPrimaryClientKey(account) || BUILTIN_PERSONAL_CLIENT_KEY;
  if (account.refreshToken) {
    slots.push({ key: primaryKey, refreshToken: account.refreshToken, isGcpTos: account.isGcpTos, isPrimary: true });
    seenRt.add(account.refreshToken);
  }
  if (account.channelTokens) {
    const entries = Object.entries(account.channelTokens)
      .map(([rawKey, ch]) => ({ key: normalizeOAuthClientKey(rawKey, ch?.isGcpTos), ch }))
      .filter((x): x is { key: OAuthClientKey; ch: NonNullable<typeof x.ch> } => Boolean(x.key && x.ch?.refreshToken && !seenRt.has(x.ch.refreshToken)));
    // 备用通道优先尝试 2.40+ Unified 884
    entries.sort((a, b) => (a.key === BUILTIN_UNIFIED_CLIENT_KEY ? -1 : b.key === BUILTIN_UNIFIED_CLIENT_KEY ? 1 : 0));
    for (const { key, ch } of entries) {
      seenRt.add(ch.refreshToken);
      slots.push({ key, refreshToken: ch.refreshToken, isGcpTos: ch.isGcpTos, isPrimary: false });
    }
  }
  return slots;
}

export async function ensureFreshToken(account: StoredAccount, minValidityMs = 60000, forceRefresh = false): Promise<string> {
  if (!forceRefresh && account.accessToken && account.expiresAt) {
    if (Date.now() < new Date(account.expiresAt).getTime() - minValidityMs) return account.accessToken;
  }
  const slots = collectQuotaRefreshSlots(account);
  if (slots.length > 0) {
    const key = `${account.email.toLowerCase()}:${forceRefresh ? 'force' : 'soft'}`;
    let pending = tokenRefreshInFlight.get(key);
    if (!pending) {
      pending = (async (): Promise<string> => {
        let lastNetworkErr = '';
        let lastAuthErr = '';
        let lastOtherErr = '';
        for (const slot of slots) {
          const res = await refreshSlotDetailed(slot);
          if (res.ok) {
            const now = Date.now();
            const ttlSec = typeof res.expiresIn === 'number' && Number.isFinite(res.expiresIn) && res.expiresIn > 0 ? res.expiresIn : 3600;
            const expiresAt = new Date(now + ttlSec * 1000).toISOString();
            const verifiedAtHash = computeTokenFingerprint(res.accessToken);
            const resolvedKey = res.oauthClientKey || slot.key;
            if (slot.isPrimary) {
              const updates: Partial<StoredAccount> = {
                accessToken: res.accessToken,
                expiresAt,
                verifiedAtHash,
                verifiedAt: now,
                ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
                ...(res.idToken ? { idToken: res.idToken } : {}),
                ...(resolvedKey && resolvedKey !== account.oauthClientKey ? { oauthClientKey: resolvedKey } : {}),
              };
              Object.assign(account, updates);
              accountStore.update(account.email, updates);
            } else {
              logWarn('usage.token.channelFallbackOk', { email: account.email, primaryKey: slots[0]?.key, fallbackKey: resolvedKey });
              accountStore.updateChannelToken(account.email, resolvedKey, {
                accessToken: res.accessToken,
                refreshToken: res.refreshToken || slot.refreshToken,
                expiresAt,
                ...(res.idToken ? { idToken: res.idToken } : {}),
                verifiedAtHash,
                verifiedAt: now,
              });
              account.accessToken = res.accessToken;
            }
            return res.accessToken;
          }
          if (res.kind === 'network') {
            lastNetworkErr = res.detail || 'network error';
            // 纯网络/代理故障无需对同一账号所有通道重复空等超时
            break;
          } else if (res.kind === 'invalid_grant' || res.kind === 'auth_rejected') {
            lastAuthErr = res.detail || res.oauthError || res.kind;
          } else {
            lastOtherErr = res.detail || 'token refresh failed';
          }
        }
        if (lastNetworkErr && !lastAuthErr) throw new Error(lastNetworkErr);
        if (lastAuthErr) throw new Error(`AUTH_EXPIRED: ${lastAuthErr}`);
        if (!forceRefresh && account.accessToken) return account.accessToken;
        throw new Error(lastOtherErr ? `AUTH_EXPIRED: ${lastOtherErr}` : 'AUTH_EXPIRED: token refresh failed');
      })().finally(() => tokenRefreshInFlight.delete(key));
      tokenRefreshInFlight.set(key, pending);
    }
    const freshToken = await pending;
    account.accessToken = freshToken;
    return freshToken;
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

function withConsumerTrackHeader(headers: Record<string, string>, enabled: boolean): Record<string, string> {
  return enabled ? { ...headers, [CONSUMER_TRACK_HEADER]: 'consumer' } : headers;
}

function shouldUseConsumerTrack(account: StoredAccount, existingTierId?: string): boolean {
  if (isGcpEnterpriseAccount(account)) return false;
  if (account.projectId === CONSUMER_PROJECT_ID) return true;
  if (resolveAccountPrimaryClientKey(account) === BUILTIN_UNIFIED_CLIENT_KEY) return true;
  if (account.channelTokens?.antigravity_unified?.refreshToken) return true;
  if (typeof existingTierId === 'string' && existingTierId.toLowerCase().startsWith('ws-')) return true;
  return false;
}

function extractProjectIdFromLoadResponse(data: LoadCodeAssistResponse): string | undefined {
  const proj = data.cloudaicompanionProject;
  return typeof proj === 'string' && proj.trim()
    ? proj.trim()
    : (proj && typeof proj === 'object' && typeof proj.id === 'string' && proj.id.trim() ? proj.id.trim() : undefined);
}

function shouldRetryLoadProjectWithConsumerTrack(data: LoadCodeAssistResponse): boolean {
  if (extractProjectIdFromLoadResponse(data)) return false;
  const ineligible = Array.isArray(data.ineligibleTiers) ? data.ineligibleTiers : [];
  if (ineligible.some((t) => t?.reasonCode === 'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT')) return true;
  const hasActiveTier = Boolean(data.paidTier?.id || data.currentTier?.id);
  const allowed = Array.isArray(data.allowedTiers) ? data.allowedTiers : [];
  return !hasActiveTier && allowed.length > 0 && allowed.every((t) => t?.usesGcpTos === true);
}

function isSubscriptionTrackMismatchError(reason: string): boolean {
  if (TOS_BAN_PATTERN.test(reason) || VALIDATION_CHALLENGE_PATTERN.test(reason)) return false;
  return /\bHTTP 403\b/i.test(reason) && /\bSUBSCRIPTION_REQUIRED\b/i.test(reason);
}

function loadCodeAssistRequest<T>(
  body: object, accessToken: string, useProductionUrl = false, consumerTrack = false, fetchOpts: number | CloudCodeFetchOpts = 2,
): Promise<T> {
  const ideVersion = resolveClientIdeVersion(), base = useProductionUrl ? CLOUDCODE_PROD_URL : CLOUDCODE_DAILY_URL;
  return cloudCodeFetch<T>(`${base}/v1internal:loadCodeAssist`, body, accessToken, withConsumerTrackHeader({
    'User-Agent': `antigravity/${ideVersion} ${getOsName()}/${getArchName()} google-api-nodejs-client/${GOOGLE_API_CLIENT_VERSION}`,
    'x-goog-api-client': `gl-node/${NODE_VERSION}`, Accept: '*/*', 'Accept-Encoding': 'gzip, deflate, br',
  }, consumerTrack), fetchOpts);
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

async function loadProjectInfo(accessToken: string, initialConsumerTrack: boolean, allowConsumerRetry: boolean): Promise<ProjectInfo> {
  let consumerTrack = initialConsumerTrack;
  let data1 = await loadCodeAssistRequest<LoadCodeAssistResponse>(
    { metadata: getCloudCodeMetadata(), mode: 'FULL_ELIGIBILITY_CHECK' },
    accessToken,
    false,
    consumerTrack,
  );
  if (!consumerTrack && allowConsumerRetry && shouldRetryLoadProjectWithConsumerTrack(data1)) {
    try {
      const retried = await loadCodeAssistRequest<LoadCodeAssistResponse>(
        { metadata: getCloudCodeMetadata(), mode: 'FULL_ELIGIBILITY_CHECK' },
        accessToken,
        false,
        true,
      );
      if (extractProjectIdFromLoadResponse(retried) || retried.paidTier?.id || retried.currentTier?.id) {
        data1 = retried;
        consumerTrack = true;
      }
    } catch (e) {
      logWarn('usage.loadCodeAssist.consumerRetryFail', e instanceof Error ? e.message : String(e));
    }
  }

  const projectId = extractProjectIdFromLoadResponse(data1);
  if (projectId === CONSUMER_PROJECT_ID && allowConsumerRetry) consumerTrack = true;
  const tierId = data1.paidTier?.id
    ? (data1.paidTier.name || data1.paidTier.id)
    : (data1.isWorkspaceUser === true ? 'ENTERPRISE' : 'FREE');
  const isPaid = Boolean(data1.paidTier?.id) && !isFreeOrStarterTier(data1.paidTier);
  const directCredits = sumAvailableCredits(data1.paidTier?.availableCredits);

  // 若首次响应未含积分且为付费号，将 prod 积分查询挂为异步任务与配额摘要并行执行，避免串行拖慢 6~12s
  let creditsTask: Promise<{ availableAICredits?: number; loadError?: string }> | undefined;
  if (directCredits === undefined && projectId && isPaid) {
    creditsTask = loadCodeAssistRequest<LoadCodeAssistResponse>(
      { metadata: getCloudCodeMetadata(), mode: 'FULL_ELIGIBILITY_CHECK', cloudaicompanionProject: projectId },
      accessToken,
      true,
      consumerTrack,
      { maxRetries: 1, timeoutMs: CREDITS_TIMEOUT_MS },
    ).then(
      (data2) => ({ availableAICredits: sumAvailableCredits(data2.paidTier?.availableCredits) }),
      (e) => {
        const loadError = t('errCreditsFetch') + (e instanceof Error ? e.message : String(e));
        console.warn('[UsageService]', loadError);
        return { loadError };
      },
    );
  }
  return { projectId, tierId, availableAICredits: directCredits, consumerTrack, creditsTask };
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

  const seenPorts = new Set<number>();
  const candidates: DaemonHubInfo[] = [];
  for (const h of rawHubs) {
    if (seenPorts.has(h.httpPort)) continue;
    seenPorts.add(h.httpPort);
    candidates.push(h);
    if (candidates.length >= MAX_LOCAL_LS_HUB_PROBES) break;
  }
  if (candidates.length === 0) return null;

  // 并发竞速探测：首个匹配目标邮箱且读出有效配额的 Hub 立即返回，不再等待其余挂起/僵尸 Hub 超时
  return new Promise<UsageSnapshot | null>((resolve) => {
    let settled = false;
    let remaining = candidates.length;
    const finishMiss = () => {
      remaining--;
      if (!settled && remaining <= 0) { settled = true; resolve(null); }
    };
    for (const hub of candidates) {
      void (async () => {
        try {
          const statusRes = (await rpcPost(hub, 'GetUserStatus', {}, LOCAL_LS_STATUS_TIMEOUT_MS)) as LocalUserStatusResponse;
          if (settled) return;
          const userStatus = statusRes?.userStatus;
          const hubEmail = typeof userStatus?.email === 'string' ? userStatus.email.trim().toLowerCase() : '';
          if (!hubEmail || hubEmail !== targetLower) { finishMiss(); return; }
          const summaryRpc = (await rpcPost(hub, 'RetrieveUserQuotaSummary', {}, LOCAL_LS_QUOTA_TIMEOUT_MS)) as { response?: QuotaSummaryResponse; groups?: QuotaSummaryResponse['groups'] };
          if (settled) return;
          const summaryModels = extractQuotaFromSummary(summaryRpc?.response ?? { groups: summaryRpc?.groups });
          if (summaryModels.length === 0) { finishMiss(); return; }
          const now = Date.now();
          const userTier = userStatus?.userTier;
          settled = true;
          resolve({
            minRemainingPercent: Math.min(...summaryModels.map((m) => m.remainingPercent)),
            models: summaryModels,
            tierId: userTier?.name || userTier?.id || userStatus?.planStatus?.planInfo?.planName || 'FREE',
            tierCheckedAt: now,
            availableAICredits: sumAvailableCredits(userTier?.availableCredits),
            updatedAt: now,
          });
        } catch {
          finishMiss();
        }
      })();
    }
  });
}

export interface FetchUsageOptions {
  existingTierId?: string;
  existingCredits?: number;
  existingTierCheckedAt?: number;
  forceTierRefresh?: boolean;
}

export async function fetchUsage(account: StoredAccount, opts: FetchUsageOptions = {}): Promise<UsageSnapshot> {
  if (!account.accessToken && !account.refreshToken && !account.channelTokens) throw new Error('No access token');
  let accessToken = await ensureFreshToken(account);
  const hasAnyRefresh = Boolean(account.refreshToken || (account.channelTokens && Object.values(account.channelTokens).some((c) => Boolean(c?.refreshToken))));
  const withAuthRetry = async <T>(fn: (tok: string) => Promise<T>): Promise<T> => {
    try { return await fn(accessToken); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (hasAnyRefresh && /AUTH_EXPIRED|HTTP 401\b/i.test(msg)) {
        const renewed = await ensureFreshToken(account, 60000, true);
        if (renewed && renewed !== accessToken) { accessToken = renewed; return fn(accessToken); }
      }
      throw err;
    }
  };

  const allowConsumerTrack = !isGcpEnterpriseAccount(account);
  let useConsumerTrack = shouldUseConsumerTrack(account, opts.existingTierId);

  let projectInfo: ProjectInfo;
  const tierAgeOk = typeof opts.existingTierCheckedAt === 'number'
    && Number.isFinite(opts.existingTierCheckedAt)
    && Date.now() - opts.existingTierCheckedAt < TIER_REFRESH_TTL_MS;
  const canSkipProjectInfo = !opts.forceTierRefresh && Boolean(account.projectId) && Boolean(opts.existingTierId) && tierAgeOk;
  let tierCheckedAt = opts.existingTierCheckedAt;
  if (canSkipProjectInfo) {
    projectInfo = { projectId: account.projectId, tierId: opts.existingTierId!, availableAICredits: opts.existingCredits, consumerTrack: useConsumerTrack };
  } else {
    projectInfo = await withAuthRetry((tok) => loadProjectInfo(tok, useConsumerTrack, allowConsumerTrack));
    useConsumerTrack = Boolean(projectInfo.consumerTrack);
    tierCheckedAt = Date.now();
    if (projectInfo.projectId && projectInfo.projectId !== account.projectId) {
      account.projectId = projectInfo.projectId;
      accountStore.update(account.email, { projectId: projectInfo.projectId });
    }
  }
  if (allowConsumerTrack && projectInfo.projectId === CONSUMER_PROJECT_ID) useConsumerTrack = true;

  const ideVer = resolveClientIdeVersion();
  const payload = projectInfo.projectId ? { project: projectInfo.projectId } : {};
  const postQuotaWithTrackRetry = async <T>(url: string, baseHeaders: Record<string, string>): Promise<T> => {
    try {
      return await withAuthRetry((tok) => cloudCodeFetch<T>(url, payload, tok, withConsumerTrackHeader(baseHeaders, useConsumerTrack), 2));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!useConsumerTrack && allowConsumerTrack && isSubscriptionTrackMismatchError(reason)) {
        useConsumerTrack = true;
        return await withAuthRetry((tok) => cloudCodeFetch<T>(url, payload, tok, withConsumerTrackHeader(baseHeaders, true), 2));
      }
      throw err;
    }
  };

  const fetchQuotaTask = async (): Promise<UsageSnapshot> => {
    try {
      const summary = await postQuotaWithTrackRetry<QuotaSummaryResponse>(
        `${CLOUDCODE_DAILY_URL}/v1internal:retrieveUserQuotaSummary`,
        { 'User-Agent': `antigravity/${ideVer} (aidev_client; os_type=${getOsName()}; arch=${getArchName()}; cl=${SUMMARY_CLIENT_ID})` },
      );
      const summaryModels = extractQuotaFromSummary(summary);
      if (summaryModels.length === 0) throw new Error(t('usNoQuotaBuckets'));
      return { minRemainingPercent: Math.min(...summaryModels.map((m) => m.remainingPercent)), models: summaryModels, updatedAt: Date.now() };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (AUTH_FAIL_PATTERN.test(reason) || TOS_BAN_PATTERN.test(reason)) throw e;
      console.warn('[UsageService] 周限摘要获取失败，退回模型级推断:', reason);
      const modelsResponse = await postQuotaWithTrackRetry<CloudCodeQuotaResponse>(
        `${CLOUDCODE_DAILY_URL}/v1internal:fetchAvailableModels`,
        { 'User-Agent': `antigravity/${ideVer} ${getOsName()}/${getArchName()}` },
      );
      const fallback = extractQuotaFromModels(modelsResponse.models);
      fallback.loadError = t('errQuotaSummaryFallback') + reason;
      return fallback;
    }
  };

  const [snapshot, creditsRes] = await Promise.all([
    fetchQuotaTask(),
    projectInfo.creditsTask ?? Promise.resolve(undefined),
  ]);

  snapshot.tierId = projectInfo.tierId;
  snapshot.tierCheckedAt = tierCheckedAt;
  snapshot.availableAICredits = creditsRes ? creditsRes.availableAICredits : projectInfo.availableAICredits;
  const creditsErr = creditsRes?.loadError || projectInfo.loadError;
  if (creditsErr) snapshot.loadError = snapshot.loadError ? `${snapshot.loadError}；${creditsErr}` : creditsErr;
  if (snapshot.models.length === 0 && !snapshot.loadError) snapshot.loadError = t('usNoQuotaModels');
  return snapshot;
}

const TOS_BAN_PATTERN = /tos_violation|violation of terms of service|disabled in this account/i;
const VALIDATION_CHALLENGE_PATTERN = /validation_required|account_verification|verify your account|validation_url/i;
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
