import { StoredAccount } from './types';

const LEGACY_AUTO_TAG_KEYS = new Set(['cockpit-tools', 'antigravity-manager', 'json-import', '需要重新授权', 'needs re-auth']);

export const isLegacyAutoTag = (tag: unknown): boolean => typeof tag === 'string' && LEGACY_AUTO_TAG_KEYS.has(tag.trim().toLowerCase());

const readRawTags = (account: StoredAccount): unknown[] =>
  Array.isArray(account.tags) ? account.tags : (typeof account.tag === 'string' && account.tag.trim() ? [account.tag] : []);

function compactTags(raw: unknown[], stripLegacy: boolean, excludeTag?: string): string[] {
  const out: string[] = [], seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim();
    if (!cleaned || (stripLegacy && isLegacyAutoTag(cleaned)) || (excludeTag !== undefined && cleaned === excludeTag) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function normalizeAccountTags(account: StoredAccount, options?: { stripLegacy?: boolean }): boolean {
  const origTags = Array.isArray(account.tags) ? account.tags : undefined;
  const cleaned = compactTags(readRawTags(account), options?.stripLegacy !== false);
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(account, 'tag')) { delete account.tag; changed = true; }
  const prev = origTags ?? [];
  const same = cleaned.length === prev.length && cleaned.every((v, i) => v === prev[i]);
  if (cleaned.length > 0) { if (!origTags || !same) { account.tags = cleaned; changed = true; } }
  else if (Object.prototype.hasOwnProperty.call(account, 'tags')) { delete account.tags; changed = true; }
  return changed;
}

export function sanitizeStoredAccounts(accounts: StoredAccount[], options?: { stripLegacy?: boolean }): number {
  let modified = 0;
  for (const account of accounts) if (account && normalizeAccountTags(account, options)) modified++;
  return modified;
}

export function removeTagFromAccounts(accounts: StoredAccount[], targetTag: string): number {
  const target = targetTag.trim();
  if (!target) return 0;
  let affected = 0;
  for (const account of accounts) {
    if (!account) continue;
    const has = (Array.isArray(account.tags) && account.tags.some((v) => typeof v === 'string' && v.trim() === target))
      || (typeof account.tag === 'string' && account.tag.trim() === target);
    if (!has) continue;
    const remaining = compactTags(readRawTags(account), false, target);
    delete account.tag;
    if (remaining.length > 0) account.tags = remaining; else delete account.tags;
    affected++;
  }
  return affected;
}
