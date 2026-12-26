/**
 * 账号凭据磁盘静态加密（AES-256-GCM，零 vscode 依赖）
 * 格式：enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>
 * 覆盖主槽位及 channelTokens 双通道槽位全部敏感令牌字段
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { OAuthClientKey, StoredAccount, StoredChannelToken } from './types';
import { getSharedStorageDir } from './storage';
import { atomicWriteFileSync, withFileLockSync } from './atomicFile';

export const ENC_PREFIX = 'enc:v1:';
const KEY_FILENAME = 'master.key', KEY_BYTES = 32, IV_BYTES = 12, TAG_BYTES = 16;
const SECRET_FIELDS = ['accessToken', 'refreshToken', 'idToken'] as const;
const keyCache = new Map<string, { sig: string; key: Buffer }>();

const resolveKeyPath = (dirOverride?: string): string =>
  dirOverride ? path.join(dirOverride, KEY_FILENAME) : (process.env.KITE_MASTER_KEY_FILE?.trim() || path.join(getSharedStorageDir(), KEY_FILENAME));

function readCachedMasterKey(keyPath: string): Buffer | null {
  let st: fs.BigIntStats;
  try { st = fs.statSync(keyPath, { bigint: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') { keyCache.delete(keyPath); return null; } throw e; }
  const sig = `${st.mtimeNs}:${st.size}:${st.ino}`, hit = keyCache.get(keyPath);
  if (hit && hit.sig === sig) return hit.key;
  const key = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
  if (key.length !== KEY_BYTES) throw new Error(`Invalid master key length (${key.length} bytes) at ${keyPath}`);
  if (keyCache.size > 32) keyCache.clear();
  keyCache.set(keyPath, { sig, key });
  return key;
}

export function resolveMasterKey(dirOverride?: string, createIfMissing = false): Buffer {
  const keyPath = resolveKeyPath(dirOverride), existing = readCachedMasterKey(keyPath);
  if (existing) return existing;
  if (!createIfMissing) throw new Error(`Master key file not found: ${keyPath}`);
  return withFileLockSync(keyPath, () => {
    const again = readCachedMasterKey(keyPath);
    if (again) return again;
    const key = crypto.randomBytes(KEY_BYTES);
    atomicWriteFileSync(keyPath, key.toString('base64'), 0o600);
    readCachedMasterKey(keyPath);
    return key;
  });
}

export function encryptWithKey(plain: string, key: Buffer): string {
  if (!plain || plain.startsWith(ENC_PREFIX)) return plain || '';
  const iv = crypto.randomBytes(IV_BYTES), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${ENC_PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

export function decryptWithKey(value: string, key: Buffer): string {
  if (!value || !value.startsWith(ENC_PREFIX)) return value || '';
  const parts = value.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new Error('Malformed encrypted credential payload');
  const iv = Buffer.from(parts[0], 'base64'), tag = Buffer.from(parts[1], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('Invalid encrypted credential IV or auth tag length');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8');
}

export const encryptSecret = (plain: string, dirOverride?: string): string =>
  !plain || plain.startsWith(ENC_PREFIX) ? (plain || '') : encryptWithKey(plain, resolveMasterKey(dirOverride, true));

export const decryptSecret = (value: string, dirOverride?: string): string =>
  !value || !value.startsWith(ENC_PREFIX) ? (value || '') : decryptWithKey(value, resolveMasterKey(dirOverride, false));

export function encryptChannelTokensWithKey(
  channels: StoredAccount['channelTokens'],
  key: Buffer,
): StoredAccount['channelTokens'] {
  if (!channels || typeof channels !== 'object') return undefined;
  const out: Partial<Record<OAuthClientKey, StoredChannelToken>> = {};
  let hasAny = false;
  for (const [k, raw] of Object.entries(channels)) {
    if (!raw || typeof raw !== 'object') continue;
    const ch: StoredChannelToken = { ...raw };
    if (typeof ch.accessToken === 'string' && ch.accessToken) ch.accessToken = encryptWithKey(ch.accessToken, key);
    if (typeof ch.refreshToken === 'string' && ch.refreshToken) ch.refreshToken = encryptWithKey(ch.refreshToken, key);
    if (typeof ch.idToken === 'string' && ch.idToken) ch.idToken = encryptWithKey(ch.idToken, key);
    out[k as OAuthClientKey] = ch;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

export function accountHasEncryptedSecret(raw: StoredAccount): boolean {
  for (const f of SECRET_FIELDS) {
    if (typeof raw[f] === 'string' && raw[f]!.startsWith(ENC_PREFIX)) return true;
  }
  if (raw.channelTokens && typeof raw.channelTokens === 'object') {
    for (const ch of Object.values(raw.channelTokens)) {
      if (!ch || typeof ch !== 'object') continue;
      for (const f of SECRET_FIELDS) {
        if (typeof ch[f] === 'string' && ch[f]!.startsWith(ENC_PREFIX)) return true;
      }
    }
  }
  return false;
}

export function encryptAccountForDisk(acc: StoredAccount, dirOverride?: string, preloadedKey?: Buffer): StoredAccount {
  const { usage: _u, ...rest } = acc;
  const out: StoredAccount = { ...rest };
  let needsEncrypt = SECRET_FIELDS.some((f) => typeof out[f] === 'string' && out[f]!.length > 0 && !out[f]!.startsWith(ENC_PREFIX));
  if (!needsEncrypt && out.channelTokens && typeof out.channelTokens === 'object') {
    for (const ch of Object.values(out.channelTokens)) {
      if (ch && SECRET_FIELDS.some((f) => typeof ch[f] === 'string' && ch[f]!.length > 0 && !ch[f]!.startsWith(ENC_PREFIX))) {
        needsEncrypt = true; break;
      }
    }
  }
  if (!needsEncrypt) return out;
  const key = preloadedKey ?? resolveMasterKey(dirOverride, true);
  for (const f of SECRET_FIELDS) if (typeof out[f] === 'string' && out[f]!.length > 0) out[f] = encryptWithKey(out[f]!, key);
  if (out.channelTokens) out.channelTokens = encryptChannelTokensWithKey(out.channelTokens, key);
  return out;
}

export function decryptAccountFromDisk(raw: StoredAccount, dirOverride?: string, preloadedKey?: Buffer): { account: StoredAccount; wasPlaintext: boolean } {
  let wasPlaintext = false, hasEncrypted = false;
  const scanObj = (obj: Partial<Record<(typeof SECRET_FIELDS)[number], string>>) => {
    for (const f of SECRET_FIELDS) {
      const v = obj[f];
      if (typeof v === 'string' && v.length > 0) { if (v.startsWith(ENC_PREFIX)) hasEncrypted = true; else wasPlaintext = true; }
    }
  };
  scanObj(raw);
  if (raw.channelTokens && typeof raw.channelTokens === 'object') {
    for (const ch of Object.values(raw.channelTokens)) if (ch && typeof ch === 'object') scanObj(ch);
  }
  const account: StoredAccount = { ...raw };
  const key = hasEncrypted ? (preloadedKey ?? resolveMasterKey(dirOverride, false)) : undefined;
  if (key) {
    for (const f of SECRET_FIELDS) if (typeof account[f] === 'string' && account[f]!.startsWith(ENC_PREFIX)) account[f] = decryptWithKey(account[f]!, key);
  }
  if (raw.channelTokens && typeof raw.channelTokens === 'object') {
    const nextChannels: Partial<Record<OAuthClientKey, StoredChannelToken>> = {};
    let hasAny = false;
    for (const [k, ch] of Object.entries(raw.channelTokens)) {
      if (!ch || typeof ch !== 'object') continue;
      const copy: StoredChannelToken = { ...ch };
      if (key) {
        for (const f of SECRET_FIELDS) if (typeof copy[f] === 'string' && copy[f]!.startsWith(ENC_PREFIX)) copy[f] = decryptWithKey(copy[f]!, key);
      }
      nextChannels[k as OAuthClientKey] = copy;
      hasAny = true;
    }
    account.channelTokens = hasAny ? nextChannels : undefined;
  }
  return { account, wasPlaintext };
}
