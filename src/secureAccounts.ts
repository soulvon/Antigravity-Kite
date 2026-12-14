/**
 * Cockpit Tools / Antigravity Manager 外部 AES-256-GCM 加密账号存储解密支持
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { t } from './i18n';

export const SECURE_KEY_FILENAME = 'secure-account-storage.key';
export const SECURE_KEY_ID = 'local-secure-account-storage-v1';
export interface EncryptedPayload { version?: number; kind?: string; algorithm?: string; key_id?: string; nonce?: string; ciphertext?: string; encrypted_at?: number; }

export function readSecureStorageKey(dataDir: string): Buffer | null {
  const keyPath = path.join(dataDir, SECURE_KEY_FILENAME);
  let raw: string;
  try { raw = fs.readFileSync(keyPath, 'utf8').trim(); }
  catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT') console.warn(`[secureAccounts] Failed to read key file ${keyPath}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
  try {
    const key = Buffer.from(raw, 'base64');
    return key.length === 32 ? key : null;
  } catch (err) {
    console.warn(`[secureAccounts] Invalid base64 key in ${keyPath}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

export function isEncryptedPayload(data: unknown): data is EncryptedPayload {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return typeof d.ciphertext === 'string' && typeof d.nonce === 'string';
}

export function decryptSecureAccount(data: EncryptedPayload, key: Buffer): Record<string, unknown> {
  if (data.algorithm && data.algorithm !== 'AES-256-GCM') throw new Error(t('secureBadAlgorithm', data.algorithm));
  if (data.key_id && data.key_id !== SECURE_KEY_ID) throw new Error(t('secureUnknownKeyId', data.key_id));
  const iv = Buffer.from(data.nonce || '', 'base64'), boxed = Buffer.from(data.ciphertext || '', 'base64');
  if (iv.length < 8 || boxed.length <= 16) throw new Error(t('errCredLength'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(boxed.subarray(boxed.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(boxed.subarray(0, boxed.length - 16)), decipher.final()]).toString('utf8'));
}
