/**
 * 账号凭据磁盘静态加密（AES-256-GCM，零 vscode 依赖）
 * 格式：enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { StoredAccount } from './types';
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

export function encryptAccountForDisk(acc: StoredAccount, dirOverride?: string, preloadedKey?: Buffer): StoredAccount {
  const { usage: _u, ...rest } = acc;
  const out: StoredAccount = { ...rest };
  if (!SECRET_FIELDS.some((f) => typeof out[f] === 'string' && out[f]!.length > 0 && !out[f]!.startsWith(ENC_PREFIX))) return out;
  const key = preloadedKey ?? resolveMasterKey(dirOverride, true);
  for (const f of SECRET_FIELDS) if (typeof out[f] === 'string' && out[f]!.length > 0) out[f] = encryptWithKey(out[f]!, key);
  return out;
}

export function decryptAccountFromDisk(raw: StoredAccount, dirOverride?: string, preloadedKey?: Buffer): { account: StoredAccount; wasPlaintext: boolean } {
  let wasPlaintext = false, hasEncrypted = false;
  for (const f of SECRET_FIELDS) {
    const v = raw[f];
    if (typeof v === 'string' && v.length > 0) { if (v.startsWith(ENC_PREFIX)) hasEncrypted = true; else wasPlaintext = true; }
  }
  const account: StoredAccount = { ...raw };
  if (hasEncrypted) {
    const key = preloadedKey ?? resolveMasterKey(dirOverride, false);
    for (const f of SECRET_FIELDS) if (typeof account[f] === 'string' && account[f]!.startsWith(ENC_PREFIX)) account[f] = decryptWithKey(account[f]!, key);
  }
  return { account, wasPlaintext };
}
