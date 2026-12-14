/**
 * 底部状态栏纯格式化与排序辅助模块
 */
import { getLang, t } from './i18n';
import { AccountHealth, ModelQuota, StoredAccount, UsageSnapshot } from './types';

export type StatusBarStyle = 'pulse' | 'smart' | 'dot' | 'percent' | 'compact' | 'dual' | 'labeled' | 'full';
export type StatusBarPosition = 'left' | 'right';
export const VALID_STYLES: StatusBarStyle[] = ['pulse', 'smart', 'dot', 'percent', 'compact', 'dual', 'labeled', 'full'];
export const VALID_POSITIONS: StatusBarPosition[] = ['left', 'right'];
export const validateStyle = (v: string): StatusBarStyle => (VALID_STYLES.includes(v as StatusBarStyle) ? (v as StatusBarStyle) : 'pulse');
export const colorDot = (pct: number): string => (pct >= 50 ? '🟢' : pct >= 30 ? '🟡' : pct >= 10 ? '🟠' : '🔴');
export const barColor = (pct: number): string => (pct >= 50 ? '#10b981' : pct >= 30 ? '#f59e0b' : pct >= 10 ? '#f97316' : '#ef4444');
export const displayName = (email: string, privacy: boolean): string => (privacy ? maskEmailStr(email) : email);

export function pickHealthMark(health?: AccountHealth): { icon: string; bg: 'error' | 'warning' | undefined; banner: boolean } {
  switch (health?.status) {
    case 'banned': return { icon: '🚫', bg: 'error', banner: true };
    case 'auth_invalid': return { icon: '🔑', bg: 'warning', banner: true };
    case 'unknown': return { icon: '❓', bg: undefined, banner: false };
    case 'unreachable': return { icon: '$(cloud-offline)', bg: undefined, banner: false };
    default: return { icon: '', bg: undefined, banner: false };
  }
}

let _wkLang = '', _wkShort = '';
export function getWeeklyShortLabel(): string {
  const lang = getLang();
  if (lang !== _wkLang) { _wkLang = lang; _wkShort = t('quotaWeeklyShort'); }
  return _wkShort;
}

const windowShort = (modelId: string): string => (modelId.charCodeAt(modelId.length - 1) === 121 && modelId.endsWith(':weekly') ? getWeeklyShortLabel() : '5h');
const FAMILY_LABELS: Record<string, string> = { claude: 'Claude', gemini: 'Gemini', argon: 'Gemini 4' };
const FAMILIES: ReadonlyArray<{ key: 'claude' | 'gemini' | 'argon'; label: string }> = [
  { key: 'claude', label: 'Claude' }, { key: 'gemini', label: 'Gemini' }, { key: 'argon', label: 'Gemini 4' },
];
const resetTsCache = new Map<string, number>();

export function parseResetMsCached(iso?: string): number {
  if (!iso) return NaN;
  const hit = resetTsCache.get(iso);
  if (hit !== undefined) return hit;
  const ts = Date.parse(iso);
  if (resetTsCache.size >= 512) resetTsCache.clear();
  resetTsCache.set(iso, ts);
  return ts;
}

export function fmtDuration(ms: number): string {
  if (!(ms > 0) || ms === Infinity) return '';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = (m / 60) | 0;
  return h < 48 ? `${h}h ${m - h * 60}m` : `${(h / 24) | 0}d ${h % 24}h`;
}

export function formatResetHint(models: ModelQuota[]): string {
  const now = Date.now();
  let bestId = '', bestT = Infinity;
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    if (!m.resetTime) continue;
    const ts = parseResetMsCached(m.resetTime);
    if (ts > now && ts < bestT) { bestT = ts; bestId = m.modelId || ''; }
  }
  if (bestT === Infinity) return '';
  const c0 = bestId.charCodeAt(0);
  const famLabel = c0 === 99 && bestId.startsWith('claude') ? 'Claude'
    : c0 === 103 && bestId.startsWith('gemini') ? 'Gemini'
    : c0 === 97 && bestId.startsWith('argon') ? 'Gemini 4'
    : (FAMILY_LABELS[bestId.includes(':') ? bestId.slice(0, bestId.indexOf(':')) : bestId] || bestId.split(':')[0]);
  return `🕐 ${famLabel} ${windowShort(bestId)} ${fmtDuration(bestT - now)}`;
}

export function formatResetHintIn(models: ModelQuota[], familyKey: string): string {
  const now = Date.now(), prefix = familyKey + ':';
  let bestId = '', bestT = Infinity;
  for (let i = 0; i < models.length; i++) {
    const id = models[i].modelId || '';
    if (id !== familyKey && !id.startsWith(prefix)) continue;
    const ts = parseResetMsCached(models[i].resetTime);
    if (ts > now && ts < bestT) { bestT = ts; bestId = id; }
  }
  return bestT === Infinity ? '' : `🕐 ${windowShort(bestId)} ${fmtDuration(bestT - now)}`;
}

export function formatFamilySegments(models: ModelQuota[], families?: Set<string>, resetHints?: boolean): string {
  const segments: string[] = [];
  for (const fam of FAMILIES) {
    if (families && !families.has(fam.key)) continue;
    let five: number | undefined, week: number | undefined;
    const k5 = fam.key + ':5h', kw = fam.key + ':weekly';
    for (let i = 0; i < models.length; i++) {
      const pct = models[i].remainingPercent;
      if (typeof pct !== 'number' || !Number.isFinite(pct)) continue;
      if (five === undefined && models[i].modelId === k5) five = pct;
      else if (week === undefined && models[i].modelId === kw) week = pct;
    }
    if (five === undefined && week === undefined) continue;
    const minP = five !== undefined && week !== undefined ? Math.min(five, week) : (five ?? week)!;
    const pair = five !== undefined && week !== undefined ? `${five}%/${week}%` : `${minP}%`;
    const hint = resetHints ? formatResetHintIn(models, fam.key) : '';
    segments.push(`${colorDot(minP)} ${fam.label} ${pair}${hint ? ' ' + hint : ''}`);
  }
  return segments.join(' · ');
}

export function maskEmailStr(email: string): string {
  if (!email) return '';
  const at = email.indexOf('@');
  if (at <= 0) return email.slice(0, 2) + '***';
  const name = email.slice(0, at);
  return (name.length <= 2 ? name[0] + '***' : name.slice(0, 2) + '***' + name.slice(-1)) + '@***';
}

export const formatCredits = (v: number | null | undefined): string =>
  v != null && Number.isFinite(v) && v > 0 ? '🪙 ' + (Number.isInteger(v) ? v : Math.round(v * 100) / 100) : '';

export function displayTierLabel(tierId: string): string {
  const s = String(tierId), low = s.toLowerCase(), mult = /(\d+x)/i.exec(s);
  if (low.includes('ultra') || low.includes('helium')) return 'Ultra' + (mult ? ' ' + mult[1] : '');
  if (low.includes('plus')) return 'Plus';
  if (low.includes('free') || low.includes('starter')) return 'Free';
  if (low.includes('pro') || low.includes('premium') || low.includes('advanced')) return 'Pro';
  if (low.includes('trial')) return 'Trial';
  if (low.includes('enterprise') || low.includes('standard') || low.includes('business') || low.startsWith('gcp_') || low.includes('vertex')) return 'Enterprise';
  if (low.includes('team')) return 'Team';
  return s;
}

export function degradeFlat(build: (withReset: boolean, withCredits: boolean) => string | null, fallback: string, limit = 180): string {
  const effLen = (txt: string): number => txt.replace(/\$\([a-z0-9-]+\)/gi, '@').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '@@').length;
  for (const cand of [build(true, true), build(false, true), build(false, false)]) if (cand && effLen(cand) <= limit) return cand;
  return fallback;
}

export function sortPoolForQuickPick(accounts: StoredAccount[], getUsage: (email: string) => UsageSnapshot | undefined, currentEmail: string): StoredAccount[] {
  const curLow = currentEmail.toLowerCase();
  const rank = (a: StoredAccount): number => {
    if (a.disabled) return 4;
    if (a.email.toLowerCase() === curLow) return 0;
    const h = a.health?.status;
    return h === 'banned' || h === 'auth_invalid' ? 3 : (h === 'unknown' || h === 'unreachable' ? 2 : 1);
  };
  return [...accounts].sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 1) {
      const diff = (getUsage(b.email)?.minRemainingPercent ?? -1) - (getUsage(a.email)?.minRemainingPercent ?? -1);
      if (diff !== 0) return diff;
    }
    return a.email.localeCompare(b.email);
  });
}

export function formatWindowShort(m: { label?: string; modelId?: string }): string {
  if (m.label) return m.label;
  const id = m.modelId || '';
  const family = id.startsWith('argon') ? 'Gemini 4' : id.startsWith('claude') ? 'Claude' : 'Gemini';
  return `${family} ${id.endsWith(':weekly') ? t('quotaWeekly') : t('quota5h')}`;
}

export function formatPulseMainText(opts: {
  short: string; minPct: number; healthBanner: boolean; healthIcon: string; healthLabel: string; resetStr: string; showAccount: boolean; showModels: boolean;
}): string | null {
  if (opts.healthBanner) return `${opts.healthIcon} ${opts.short} ${opts.healthLabel}`.trim();
  const accPart = opts.showAccount ? `$(account) ${opts.short}` : '';
  const quotaPart = opts.showModels ? `${colorDot(opts.minPct)} ${opts.minPct}%${opts.minPct < 30 && opts.resetStr ? ' ' + opts.resetStr : ''}` : '';
  return accPart && quotaPart ? `${accPart} · ${quotaPart}` : (accPart || quotaPart || null);
}
