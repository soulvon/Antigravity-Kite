/**
 * 账号池持久化存储（运行期零 vscode 依赖）
 * - O(1) 邮箱索引 + Copy-on-Write 单账号密文/JSON 碎片缓存 + 高精度磁盘签名免重读快路径
 * - 跨窗口/跨进程文件锁、AES-256-GCM 静态加密（含双通道 channelTokens）、平滑明文迁移、防损坏抹空熔断
 */
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import { OAuthClientKey, StoredAccount, StoredChannelToken } from './types';
import { migrateDataIfNeeded, getSharedStorageDir } from './storage';
import { logInfo, logWarn, logError } from './logger';
import { normalizeAccountTags, removeTagFromAccounts, sanitizeStoredAccounts } from './tagSanitizer';
import { atomicWriteFileSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import {
  ENC_PREFIX, accountHasEncryptedSecret, decryptAccountFromDisk,
  encryptChannelTokensWithKey, encryptWithKey, resolveMasterKey,
} from './accountCrypto';
import {
  BUILTIN_GCP_CLIENT_KEY, BUILTIN_PERSONAL_CLIENT_KEY, BUILTIN_UNIFIED_CLIENT_KEY,
  normalizeOAuthClientKey, resolveAccountPrimaryClientKey,
} from './googleOAuth';

interface EncMemo { ref: StoredAccount | null; at: string; rt: string; id: string; encAt: string; encRt: string; encId: string; json: string; }

let _accounts: StoredAccount[] = [], _byEmail = new Map<string, StoredAccount>(), _encMemo = new Map<string, EncMemo>(), _encMemoKey: Buffer | null = null;
let _storageDir = '', _loadHealthy = true, _watcher: fs.FSWatcher | null = null, _watchTimer: NodeJS.Timeout | null = null, _lastDiskSig = '';
const _listeners = new Set<() => void>(), ACCOUNTS_FILE = 'accounts.json', PRE_ENCRYPT_BAK = 'accounts.pre-encrypt.bak';
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const ensureDir = (): string => (_storageDir ||= getSharedStorageDir());
const toEmailSet = (emails: string[]): Set<string> => new Set(emails.filter(Boolean).map((e) => e.toLowerCase()));

function readDiskSig(filePath: string): string {
  try { const st = fs.statSync(filePath, { bigint: true }); return `${st.mtimeNs}:${st.size}:${st.ino}`; }
  catch (e) { return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : ''; }
}

function cloneChannelTokens(channels?: StoredAccount['channelTokens']): StoredAccount['channelTokens'] {
  if (!channels || typeof channels !== 'object') return undefined;
  const out: Partial<Record<OAuthClientKey, StoredChannelToken>> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(channels)) {
    const norm = normalizeOAuthClientKey(k, v?.isGcpTos);
    if (!norm || !v || typeof v !== 'object') continue;
    out[norm] = { ...v };
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function cloneAccount(acc: StoredAccount): StoredAccount {
  const out: StoredAccount = { ...acc };
  if (acc.tags) out.tags = acc.tags.slice();
  if (acc.importMeta) out.importMeta = { ...acc.importMeta };
  if (acc.health) out.health = { ...acc.health };
  if (acc.channelTokens) out.channelTokens = cloneChannelTokens(acc.channelTokens);
  return out;
}

function snapshotPrimaryAsChannel(acc: StoredAccount): { key: OAuthClientKey; token: StoredChannelToken } | null {
  if (!acc.refreshToken) return null;
  const key = resolveAccountPrimaryClientKey(acc) || BUILTIN_PERSONAL_CLIENT_KEY;
  return {
    key,
    token: {
      accessToken: acc.accessToken || '',
      refreshToken: acc.refreshToken,
      ...(acc.expiresAt ? { expiresAt: acc.expiresAt } : {}),
      ...(acc.idToken ? { idToken: acc.idToken } : {}),
      isGcpTos: acc.isGcpTos === true || key === BUILTIN_GCP_CLIENT_KEY,
      ...(acc.verifiedAtHash ? { verifiedAtHash: acc.verifiedAtHash } : {}),
      ...(acc.verifiedAt ? { verifiedAt: acc.verifiedAt } : {}),
    },
  };
}

/** 合并同邮箱的多通道授权凭据：不同通道自动并存入 channelTokens，绝不互相覆盖丢失 */
function mergeAccountChannels(existing: StoredAccount, incoming: StoredAccount): void {
  const existingKey = resolveAccountPrimaryClientKey(existing);
  const incomingKey = resolveAccountPrimaryClientKey(incoming);
  const mergedMap: Partial<Record<OAuthClientKey, StoredChannelToken>> = {};

  const put = (key: OAuthClientKey, tok?: StoredChannelToken) => {
    if (!tok || !tok.refreshToken) return;
    const prev = mergedMap[key];
    if (!prev || prev.refreshToken !== tok.refreshToken || tok.accessToken) {
      mergedMap[key] = { ...prev, ...tok };
    }
  };

  if (existing.channelTokens) {
    for (const [k, v] of Object.entries(existing.channelTokens)) {
      const nk = normalizeOAuthClientKey(k, v?.isGcpTos);
      if (nk && v) put(nk, v);
    }
  }
  const exSnap = snapshotPrimaryAsChannel(existing);
  if (exSnap) put(exSnap.key, exSnap.token);

  if (incoming.channelTokens) {
    for (const [k, v] of Object.entries(incoming.channelTokens)) {
      const nk = normalizeOAuthClientKey(k, v?.isGcpTos);
      if (nk && v) put(nk, v);
    }
  }
  const incSnap = snapshotPrimaryAsChannel(incoming);
  if (incSnap) put(incSnap.key, incSnap.token);

  const distinctKeys = Object.keys(mergedMap) as OAuthClientKey[];
  const hasMultipleChannels = distinctKeys.length > 1 || Boolean(existing.channelTokens || incoming.channelTokens);
  if (hasMultipleChannels && distinctKeys.length > 0) {
    existing.channelTokens = mergedMap;
  }

  // 主槽位选择：若本次传入了新版 Unified/GCP 授权，升级为主槽位；若原本已是 Unified 且本次补旧版 personal，主槽位仍保留 Unified（旧版保存在 channelTokens）
  const keepExistingUnifiedPrimary = existingKey === BUILTIN_UNIFIED_CLIENT_KEY
    && incomingKey === BUILTIN_PERSONAL_CLIENT_KEY
    && Boolean(existing.refreshToken);

  if (!keepExistingUnifiedPrimary) {
    const rtChanged = Boolean(incoming.refreshToken && incoming.refreshToken !== existing.refreshToken);
    const prevAT = existing.accessToken;
    if (incoming.accessToken) existing.accessToken = incoming.accessToken;
    else if (rtChanged) { existing.accessToken = ''; delete existing.expiresAt; }
    if (incoming.refreshToken) existing.refreshToken = incoming.refreshToken;
    if (incoming.expiresAt) existing.expiresAt = incoming.expiresAt;
    if (incoming.idToken) existing.idToken = incoming.idToken;
    if (incomingKey) {
      existing.oauthClientKey = incomingKey;
      existing.isGcpTos = incoming.isGcpTos === true || incomingKey === BUILTIN_GCP_CLIENT_KEY;
    } else if (incoming.isGcpTos !== undefined) {
      existing.isGcpTos = incoming.isGcpTos;
    }
    const atChanged = Boolean(incoming.accessToken && incoming.accessToken !== prevAT);
    if (atChanged || rtChanged) {
      if (atChanged && incoming.verifiedAtHash && incoming.verifiedAt) {
        existing.verifiedAtHash = incoming.verifiedAtHash;
        existing.verifiedAt = incoming.verifiedAt;
      } else {
        delete existing.verifiedAtHash;
        delete existing.verifiedAt;
      }
    }
  }
}

function rebuildIndex(list: StoredAccount[]): void {
  _accounts = list;
  _byEmail = new Map();
  for (let i = 0; i < list.length; i++) if (list[i].email) _byEmail.set(list[i].email.toLowerCase(), list[i]);
}

function backupFile(filePath: string, destPath: string, logTag: string, skipIfExists: boolean): string | undefined {
  if (!fs.existsSync(filePath) || (skipIfExists && fs.existsSync(destPath))) return undefined;
  try {
    fs.copyFileSync(filePath, destPath);
    if (skipIfExists && process.platform !== 'win32') { try { fs.chmodSync(destPath, 0o600); } catch {} }
    if (skipIfExists) logInfo(logTag, { backup: destPath });
    return destPath;
  } catch (err) { logWarn(`${logTag}.fail`, errMsg(err)); return undefined; }
}

function decodeDiskList(rawList: unknown[], dir: string): { accounts: StoredAccount[]; anyPlaintext: boolean; cleanedTags: number } {
  const decrypted: StoredAccount[] = [];
  const nextMemo = new Map<string, EncMemo>();
  let anyPlaintext = false, key: Buffer | undefined;

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') throw new Error('Invalid account record in accounts.json');
    const raw = item as StoredAccount;
    const hasEnc = accountHasEncryptedSecret(raw);
    if (hasEnc && !key) key = resolveMasterKey(dir, false);
    const { account, wasPlaintext } = decryptAccountFromDisk(raw, dir, key);
    if (wasPlaintext) anyPlaintext = true;
    else if (account.email && hasEnc && !account.channelTokens) {
      nextMemo.set(account.email.toLowerCase(), {
        ref: null, at: account.accessToken || '', rt: account.refreshToken || '', id: account.idToken || '',
        encAt: raw.accessToken || '', encRt: raw.refreshToken || '', encId: raw.idToken || '', json: '',
      });
    }
    decrypted.push(account);
  }
  const cleanedTags = sanitizeStoredAccounts(decrypted);
  _encMemo = nextMemo;
  _encMemoKey = key ?? null;
  return { accounts: decrypted, anyPlaintext, cleanedTags };
}

function encryptAndWriteList(filePath: string, dir: string, list: StoredAccount[]): void {
  const key = resolveMasterKey(dir, true);
  if (_encMemoKey !== key) { _encMemo.clear(); _encMemoKey = key; }
  const nextMemo = new Map<string, EncMemo>();
  const parts = new Array<string>(list.length);

  for (let i = 0; i < list.length; i++) {
    const acc = list[i], lk = (acc.email || '').toLowerCase(), m = _encMemo.get(lk);
    if (m && m.ref === acc && m.json) { parts[i] = m.json; nextMemo.set(lk, m); continue; }
    const at = typeof acc.accessToken === 'string' ? acc.accessToken : '';
    const rt = typeof acc.refreshToken === 'string' ? acc.refreshToken : '';
    const id = typeof acc.idToken === 'string' ? acc.idToken : '';
    const encAt = !at ? '' : (m && m.at === at && m.encAt.startsWith(ENC_PREFIX) ? m.encAt : encryptWithKey(at, key));
    const encRt = !rt ? '' : (m && m.rt === rt && m.encRt.startsWith(ENC_PREFIX) ? m.encRt : encryptWithKey(rt, key));
    const encId = !id ? '' : (m && m.id === id && m.encId.startsWith(ENC_PREFIX) ? m.encId : encryptWithKey(id, key));
    const out: StoredAccount = { ...acc };
    delete out.usage;
    if (at) out.accessToken = encAt;
    if (rt) out.refreshToken = encRt;
    if (id) out.idToken = encId;
    if (acc.channelTokens) out.channelTokens = encryptChannelTokensWithKey(acc.channelTokens, key);
    const json = JSON.stringify(out);
    parts[i] = json;
    if (lk) nextMemo.set(lk, { ref: acc, at, rt, id, encAt, encRt, encId, json });
  }
  atomicWriteFileSync(filePath, '[' + parts.join(',') + ']', 0o600);
  _lastDiskSig = readDiskSig(filePath);
  _encMemo = nextMemo;
}

export function init(context: vscode.ExtensionContext): void {
  if (_watchTimer) { clearTimeout(_watchTimer); _watchTimer = null; }
  _watcher?.close(); _watcher = null; rebuildIndex([]); _encMemo.clear(); _encMemoKey = null; _lastDiskSig = '';
  migrateDataIfNeeded(context, ACCOUNTS_FILE);
  _storageDir = getSharedStorageDir();
  load();
  try {
    const target = path.join(_storageDir, ACCOUNTS_FILE);
    _watcher = fs.watch(_storageDir, (_ev, filename) => {
      if (filename && filename !== ACCOUNTS_FILE) return;
      if (_watchTimer) clearTimeout(_watchTimer);
      _watchTimer = setTimeout(() => {
        _watchTimer = null;
        const sig = readDiskSig(target);
        if (sig && sig === _lastDiskSig) return;
        load(); notifyChange();
      }, 80);
    });
    logInfo('accountStore.watch', { ok: true, dir: _storageDir });
  } catch (e) { logWarn('accountStore.watch', e); }
}

export const getStorageDirPath = (): string => ensureDir();
export const isLoadHealthy = (): boolean => _loadHealthy;
export function dispose(): void { if (_watchTimer) { clearTimeout(_watchTimer); _watchTimer = null; } _watcher?.close(); _watcher = null; _listeners.clear(); }
export function onChange(callback: () => void): { dispose(): void } { _listeners.add(callback); return { dispose: () => { _listeners.delete(callback); } }; }
function notifyChange(): void { for (const cb of _listeners) { try { cb(); } catch (e) { logWarn('accountStore.onChange.fail', errMsg(e)); } } }

function load(): void {
  const dir = ensureDir(), filePath = path.join(dir, ACCOUNTS_FILE);
  const res = readJsonFileSafe<unknown>(filePath);
  if (res.status === 'missing') {
    rebuildIndex([]); _encMemo.clear(); _loadHealthy = true; _lastDiskSig = 'missing';
    logWarn('accountStore.load', { file: filePath, exists: false, count: 0 });
    return;
  }
  if (res.status === 'error' || !Array.isArray(res.data)) {
    _loadHealthy = false;
    logError('accountStore.load.fail', { file: filePath, error: res.status === 'error' ? res.error : 'accounts.json root is not an array' });
    return;
  }
  try {
    const { accounts, anyPlaintext, cleanedTags } = decodeDiskList(res.data, dir);
    rebuildIndex(accounts); _loadHealthy = true; _lastDiskSig = readDiskSig(filePath);
    logInfo('accountStore.load', { file: filePath, exists: true, bytes: res.rawBytes, count: _accounts.length, cleanedLegacyTags: cleanedTags, migratedFromPlaintext: anyPlaintext });
    if (anyPlaintext || cleanedTags > 0) {
      try {
        withFileLockSync(filePath, () => {
          const latest = readJsonFileSafe<unknown>(filePath);
          if (latest.status !== 'ok' || !Array.isArray(latest.data)) return;
          const dec = decodeDiskList(latest.data, dir);
          if (dec.anyPlaintext) backupFile(filePath, path.join(dir, PRE_ENCRYPT_BAK), 'accountStore.migrate.backup', true);
          if (dec.anyPlaintext || dec.cleanedTags > 0) encryptAndWriteList(filePath, dir, dec.accounts);
          else _lastDiskSig = readDiskSig(filePath);
          rebuildIndex(dec.accounts);
        });
      } catch (e) { logError('accountStore.migrate.fail', { file: filePath, error: errMsg(e) }); }
    }
  } catch (e) { _loadHealthy = false; logError('accountStore.load.fail', { file: filePath, error: errMsg(e) }); }
}

function mutateAndSave<R>(mutator: (accounts: StoredAccount[]) => { changed: boolean; result: R }): { ok: true; result: R } | { ok: false; error: string } {
  const dir = ensureDir(), filePath = path.join(dir, ACCOUNTS_FILE);
  const blockCorrupt = (tag: string, errText: string, prefix: string) => {
    _loadHealthy = false;
    const backup = backupFile(filePath, path.join(dir, `accounts.corrupt.${Date.now()}.bak`), 'accountStore.corruptBackup', false);
    logError(tag, { file: filePath, backup, error: errText });
    return { ok: false as const, error: `${prefix}: ${errText}` };
  };
  try {
    const outcome = withFileLockSync(filePath, () => {
      const currentSig = readDiskSig(filePath);
      const fastPath = _loadHealthy && _lastDiskSig !== '' && currentSig === _lastDiskSig;
      let workingList: StoredAccount[], needsDiskNormalize = false;

      if (fastPath) {
        workingList = _accounts.slice();
      } else {
        const disk = readJsonFileSafe<unknown>(filePath);
        if (disk.status === 'error' || (disk.status === 'ok' && !Array.isArray(disk.data))) {
          return blockCorrupt('accountStore.write.blockedCorrupt', disk.status === 'error' ? disk.error : 'non-array accounts.json', 'Refused to overwrite corrupt accounts.json');
        }
        if (disk.status === 'ok') {
          try {
            const dec = decodeDiskList(disk.data as unknown[], dir);
            if (dec.anyPlaintext) backupFile(filePath, path.join(dir, PRE_ENCRYPT_BAK), 'accountStore.migrate.backup', true);
            needsDiskNormalize = dec.anyPlaintext || dec.cleanedTags > 0;
            workingList = dec.accounts;
          } catch (decodeErr) { return blockCorrupt('accountStore.write.blockedDecrypt', errMsg(decodeErr), 'Refused to overwrite undecryptable accounts.json'); }
        } else { workingList = []; _encMemo.clear(); }
      }

      const { changed, result } = mutator(workingList);
      if (changed || needsDiskNormalize) encryptAndWriteList(filePath, dir, workingList);
      else _lastDiskSig = currentSig;
      rebuildIndex(workingList); _loadHealthy = true;
      return { ok: true as const, result, changed };
    });
    if (!outcome.ok) return outcome;
    if (outcome.changed) notifyChange();
    return { ok: true as const, result: outcome.result };
  } catch (err) {
    const msg = errMsg(err);
    logError('accountStore.save.fail', { file: filePath, error: msg });
    return { ok: false as const, error: msg };
  }
}

const mustSucceed = <R>(o: { ok: true; result: R } | { ok: false; error: string }): R => { if (!o.ok) throw new Error(o.error); return o.result; };
function mutateTargets(emails: string[], fn: (list: StoredAccount[], targets: Set<string>) => number): number {
  const targets = toEmailSet(emails);
  return targets.size ? mustSucceed(mutateAndSave((list) => { const n = fn(list, targets); return { changed: n > 0, result: n }; })) : 0;
}

export const getAll = (): StoredAccount[] => _accounts.map(cloneAccount);
export const getByEmail = (email: string): StoredAccount | undefined => { const f = _byEmail.get(email.toLowerCase()); return f ? cloneAccount(f) : undefined; };

export function add(account: StoredAccount): boolean {
  const hasExplicitTags = Object.prototype.hasOwnProperty.call(account, 'tags') || Object.prototype.hasOwnProperty.call(account, 'tag');
  const incoming = cloneAccount(account);
  delete incoming.usage;
  normalizeAccountTags(incoming, { stripLegacy: true });
  const res = mutateAndSave((list) => {
    const lower = incoming.email.toLowerCase(), idx = list.findIndex((a) => a.email.toLowerCase() === lower);
    if (idx >= 0) {
      const existing = cloneAccount(list[idx]), prevTags = existing.tags, prevHealth = existing.health;
      mergeAccountChannels(existing, incoming);
      if (incoming.name) existing.name = incoming.name;
      if (incoming.projectId) existing.projectId = incoming.projectId;
      if (incoming.apiServerUrl) existing.apiServerUrl = incoming.apiServerUrl;
      if (incoming.importMeta) existing.importMeta = incoming.importMeta;
      if (incoming.disabled !== undefined) existing.disabled = incoming.disabled;
      if (incoming.health) existing.health = incoming.health;
      if (hasExplicitTags) existing.tags = incoming.tags?.slice();
      else if (prevTags?.length) existing.tags = prevTags.slice();
      if (!incoming.disabled && (incoming.accessToken || incoming.refreshToken) && !incoming.health && prevHealth?.status === 'auth_invalid') delete existing.health;
      normalizeAccountTags(existing, { stripLegacy: true });
      list[idx] = existing;
    } else list.push(incoming);
    return { changed: true, result: true };
  });
  return res.ok ? res.result : false;
}

export function remove(email: string): boolean {
  const lower = email.toLowerCase();
  const res = mutateAndSave((list) => {
    const idx = list.findIndex((a) => a.email.toLowerCase() === lower);
    if (idx < 0) return { changed: false, result: false };
    list.splice(idx, 1);
    return { changed: true, result: true };
  });
  return res.ok ? res.result : false;
}

export function update(email: string, updates: Partial<StoredAccount>): boolean {
  const lower = email.toLowerCase(), clean: Partial<StoredAccount> = { ...updates };
  delete clean.usage;
  if (Array.isArray(clean.tags)) clean.tags = clean.tags.slice();
  if (clean.health) clean.health = { ...clean.health };
  if (clean.importMeta) clean.importMeta = { ...clean.importMeta };
  if (clean.channelTokens) clean.channelTokens = cloneChannelTokens(clean.channelTokens);
  const res = mutateAndSave((list) => {
    const idx = list.findIndex((a) => a.email.toLowerCase() === lower);
    if (idx < 0) return { changed: false, result: false };
    const next = cloneAccount(list[idx]);
    Object.assign(next, clean);
    // 同步更新主通道在 channelTokens 中的镜像，防止双通道快照漂移
    if (next.channelTokens && next.refreshToken) {
      const pKey = resolveAccountPrimaryClientKey(next) || BUILTIN_PERSONAL_CLIENT_KEY;
      const mirror = next.channelTokens[pKey];
      if (mirror && (mirror.refreshToken === next.refreshToken || 'accessToken' in clean || 'refreshToken' in clean)) {
        next.channelTokens[pKey] = {
          ...mirror,
          accessToken: next.accessToken || mirror.accessToken,
          refreshToken: next.refreshToken,
          ...(next.expiresAt ? { expiresAt: next.expiresAt } : {}),
          ...(next.idToken ? { idToken: next.idToken } : {}),
          isGcpTos: next.isGcpTos === true || pKey === BUILTIN_GCP_CLIENT_KEY,
          ...(next.verifiedAtHash ? { verifiedAtHash: next.verifiedAtHash } : {}),
          ...(next.verifiedAt ? { verifiedAt: next.verifiedAt } : {}),
        };
      }
    }
    if ('tags' in clean || 'tag' in clean) normalizeAccountTags(next, { stripLegacy: false });
    list[idx] = next;
    return { changed: true, result: true };
  });
  return res.ok ? res.result : false;
}

/** 更新账号某个特定通道槽位（若该槽位正是主槽位则一并同步顶层字段） */
export function updateChannelToken(email: string, key: OAuthClientKey, patch: Partial<StoredChannelToken>): boolean {
  const acc = getByEmail(email);
  if (!acc) return false;
  const pKey = resolveAccountPrimaryClientKey(acc) || BUILTIN_PERSONAL_CLIENT_KEY;
  const channels = cloneChannelTokens(acc.channelTokens) || {};
  const existingCh = channels[key] || (pKey === key && acc.refreshToken
    ? { accessToken: acc.accessToken, refreshToken: acc.refreshToken, expiresAt: acc.expiresAt, idToken: acc.idToken, isGcpTos: acc.isGcpTos }
    : undefined);
  if (!existingCh) return false;
  const merged: StoredChannelToken = { ...existingCh, ...patch };
  channels[key] = merged;
  const updates: Partial<StoredAccount> = { channelTokens: channels };
  if (pKey === key || acc.refreshToken === merged.refreshToken) {
    updates.accessToken = merged.accessToken;
    updates.refreshToken = merged.refreshToken;
    if (merged.expiresAt) updates.expiresAt = merged.expiresAt;
    if (merged.idToken) updates.idToken = merged.idToken;
    if (merged.verifiedAtHash) updates.verifiedAtHash = merged.verifiedAtHash;
    if (merged.verifiedAt) updates.verifiedAt = merged.verifiedAt;
    updates.oauthClientKey = key;
  }
  return update(email, updates);
}

function shouldOverwriteToken(existing: StoredAccount, incoming: StoredAccount): boolean {
  if (!incoming.accessToken && !incoming.refreshToken && !incoming.channelTokens) return false;
  const exKey = resolveAccountPrimaryClientKey(existing);
  const incKey = resolveAccountPrimaryClientKey(incoming);
  if (incKey && exKey && incKey !== exKey) return true;
  if (incoming.channelTokens) {
    for (const [k, ch] of Object.entries(incoming.channelTokens)) {
      const nk = normalizeOAuthClientKey(k, ch?.isGcpTos);
      if (!nk || !ch?.refreshToken) continue;
      const curCh = existing.channelTokens?.[nk];
      if (!curCh || curCh.refreshToken !== ch.refreshToken || (ch.accessToken && ch.accessToken !== curCh.accessToken)) return true;
    }
  }
  const sameAT = (incoming.accessToken || '') === (existing.accessToken || '');
  const sameRT = (incoming.refreshToken || '') === (existing.refreshToken || '');
  const sameId = !incoming.idToken || incoming.idToken === existing.idToken;
  if (sameAT && sameRT && sameId) return false;
  if (!incoming.accessToken && sameRT && sameId && existing.accessToken) return false;
  if (sameRT && existing.accessToken && existing.expiresAt && incoming.expiresAt) {
    const oldExp = Date.parse(existing.expiresAt), newExp = Date.parse(incoming.expiresAt);
    if (Number.isFinite(oldExp) && Number.isFinite(newExp) && newExp < oldExp - 60_000) return false;
  }
  return true;
}

export function upsertBatch(accounts: StoredAccount[], opts?: { overwriteTokens?: boolean }): { added: number; updated: number; skipped: number } {
  const overwrite = opts?.overwriteTokens === true;
  return mustSucceed(mutateAndSave((list) => {
    const idxByEmail = new Map<string, number>();
    for (let i = 0; i < list.length; i++) if (list[i].email) idxByEmail.set(list[i].email.toLowerCase(), i);
    let added = 0, updated = 0, skipped = 0;

    for (const raw of accounts) {
      if (!raw?.email) continue;
      const inc = cloneAccount(raw);
      delete inc.usage;
      normalizeAccountTags(inc, { stripLegacy: true });
      const key = inc.email.toLowerCase(), idx = idxByEmail.get(key);
      if (idx === undefined) { idxByEmail.set(key, list.length); list.push(inc); added++; continue; }
      const cur = list[idx];
      if (!overwrite || !shouldOverwriteToken(cur, inc)) { skipped++; continue; }

      const ex = cloneAccount(cur), prevAT = ex.accessToken, prevRT = ex.refreshToken;
      mergeAccountChannels(ex, inc);
      if (!ex.name && inc.name) ex.name = inc.name;
      if (!ex.projectId && inc.projectId) ex.projectId = inc.projectId;
      if (inc.importMeta) ex.importMeta = inc.importMeta;
      if ((ex.accessToken !== prevAT || ex.refreshToken !== prevRT) && ex.health?.status === 'auth_invalid') delete ex.health;
      list[idx] = ex;
      updated++;
    }
    return { changed: added > 0 || updated > 0, result: { added, updated, skipped } };
  }));
}

export const removeMany = (emails: string[]): number => mutateTargets(emails, (list, targets) => {
  const before = list.length;
  for (let i = list.length - 1; i >= 0; i--) if (targets.has(list[i].email.toLowerCase())) list.splice(i, 1);
  return before - list.length;
});

export const setDisabledMany = (emails: string[], disabled: boolean): number => mutateTargets(emails, (list, targets) => {
  let changed = 0;
  for (let i = 0; i < list.length; i++) {
    const acc = list[i];
    if (targets.has(acc.email.toLowerCase()) && Boolean(acc.disabled) !== disabled) {
      const next = cloneAccount(acc); next.disabled = disabled; list[i] = next; changed++;
    }
  }
  return changed;
});

export const batchUpdateTags = (emails: string[], tags: string[]): number => mutateTargets(emails, (list, targets) => {
  let changed = 0;
  for (let i = 0; i < list.length; i++) {
    const acc = list[i];
    if (!targets.has(acc.email.toLowerCase())) continue;
    const next = cloneAccount(acc), before = JSON.stringify(next.tags ?? []);
    next.tags = tags.slice();
    normalizeAccountTags(next, { stripLegacy: false });
    if (before !== JSON.stringify(next.tags ?? []) || Object.prototype.hasOwnProperty.call(acc, 'tag')) { list[i] = next; changed++; }
  }
  return changed;
});

export function removeTagEverywhere(tag: string): number {
  const trimmed = tag.trim();
  if (!trimmed) return 0;
  const affected = mustSucceed(mutateAndSave((list) => {
    const cloned = list.map(cloneAccount);
    const n = removeTagFromAccounts(cloned, trimmed);
    if (n > 0) for (let i = 0; i < cloned.length; i++) list[i] = cloned[i];
    return { changed: n > 0, result: n };
  }));
  if (affected > 0) logInfo('accountStore.removeTagEverywhere', { tag: trimmed, affected });
  return affected;
}

export const setDisabled = (email: string, disabled: boolean): boolean => update(email, { disabled });
export const count = (): number => _accounts.length;
export const countActive = (): number => _accounts.reduce((n, a) => n + (a.disabled ? 0 : 1), 0);
