/** Antigravity IDE 状态库（state.vscdb）直写与读取支持（node:sqlite + protobuf） */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getAppDataDir } from './platformPaths';
import { t } from './i18n';
import { logWarn } from './logger';

export interface IdeTokenInfo {
  accessToken: string;
  refreshToken?: string;
  expiryDateSeconds?: number;
  idToken?: string;
  isGcpTos?: boolean;
}
export interface IdeStateSwitchResult { dbWritten: boolean; dbPath: string; error?: string; }
export interface IdeStateSwitchOptions { dbPath?: string; }
interface TopicEntry { sentinelKey: string; payload: Buffer; }

const OAUTH_TOKEN_KEY = 'antigravityUnifiedStateSync.oauthToken';
const USER_STATUS_KEY = 'antigravityUnifiedStateSync.userStatus';
const OAUTH_SENTINEL = 'oauthTokenInfoSentinelKey';
const USER_STATUS_SENTINEL = 'userStatusSentinelKey';

function encodeVarint(value: number): Buffer {
  if (!Number.isFinite(value) || value < 0) throw new Error(`Protobuf varint must be non-negative: ${value}`);
  const bytes: number[] = [];
  let v = BigInt(Math.round(value));
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

const encodeTag = (f: number, wt: number) => encodeVarint((f << 3) | wt);
const encodeLenDelim = (f: number, bytes: Buffer) => Buffer.concat([encodeTag(f, 2), encodeVarint(bytes.length), bytes]);
const encodeStringField = (f: number, value: string) => encodeLenDelim(f, Buffer.from(value, 'utf8'));
const encodeVarintField = (f: number, value: number) => Buffer.concat([encodeTag(f, 0), encodeVarint(value)]);

function createTopicEntry(sentinelKey: string, payload: Buffer): Buffer {
  const row = encodeStringField(1, payload.toString('base64'));
  return encodeLenDelim(1, Buffer.concat([encodeStringField(1, sentinelKey), encodeLenDelim(2, row)]));
}

function readVarint(buf: Buffer, offset: number): { value: number; next: number } {
  let result = 0, shift = 0, off = offset, b = 0;
  do {
    if (off >= buf.length) throw new Error('Protobuf varint truncated');
    b = buf[off++];
    result += (b & 0x7f) * Math.pow(2, shift);
    shift += 7;
    if (shift > 56) throw new Error('Protobuf varint overflow');
  } while (b & 0x80);
  return { value: result, next: off };
}

function skipVarint(buf: Buffer, offset: number): number {
  let off = offset, count = 0;
  while (true) {
    if (off >= buf.length) throw new Error('Protobuf varint truncated');
    const b = buf[off++];
    if (++count > 10) throw new Error('Protobuf varint overflow');
    if ((b & 0x80) === 0) return off;
  }
}

function readLenDelim(buf: Buffer, offset: number): { bytes: Buffer; next: number } {
  const { value: len, next } = readVarint(buf, offset);
  if (!Number.isSafeInteger(len) || len < 0 || next + len > buf.length) {
    throw new Error('Protobuf length-delimited field out of bounds');
  }
  return { bytes: buf.subarray(next, next + len), next: next + len };
}

function forEachProtobufField(
  buf: Buffer,
  visitor: (fieldNum: number, wireType: number, bytes?: Buffer, start?: number, end?: number) => boolean | void,
  strict = false,
): void {
  let off = 0;
  while (off < buf.length) {
    const start = off;
    const tag = readVarint(buf, off);
    const fieldNum = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    off = tag.next;
    let bytes: Buffer | undefined;
    if (wireType === 2) {
      const v = readLenDelim(buf, off);
      off = v.next;
      bytes = v.bytes;
    } else if (wireType === 0) {
      off = skipVarint(buf, off);
    } else if (wireType === 5) {
      if (off + 4 > buf.length) { if (strict) throw new Error('Protobuf fixed32 truncated'); break; }
      off += 4;
    } else if (wireType === 1) {
      if (off + 8 > buf.length) { if (strict) throw new Error('Protobuf fixed64 truncated'); break; }
      off += 8;
    } else {
      if (strict) throw new Error(`Unsupported UserStatus protobuf wireType: ${wireType}`);
      break;
    }
    if (visitor(fieldNum, wireType, bytes, start, off) === false) break;
  }
}

function decodeRowBase64(rowBytes: Buffer): string {
  let out = '';
  forEachProtobufField(rowBytes, (fieldNum, wireType, bytes) => {
    if (fieldNum === 1 && wireType === 2 && bytes) { out = bytes.toString('utf8'); return false; }
  });
  return out;
}

function decodeTopicEntries(blob: Buffer): TopicEntry[] {
  const entries: TopicEntry[] = [];
  forEachProtobufField(blob, (_f, wt, entryBytes) => {
    if (wt !== 2 || !entryBytes) return false;
    let sentinelKey = '', payloadB64 = '';
    forEachProtobufField(entryBytes, (fieldNum, wireType, bytes) => {
      if (wireType !== 2 || !bytes) return;
      if (fieldNum === 1) sentinelKey = bytes.toString('utf8');
      else if (fieldNum === 2) payloadB64 = decodeRowBase64(bytes);
    });
    if (sentinelKey) entries.push({ sentinelKey, payload: Buffer.from(payloadB64.trim(), 'base64') });
  });
  return entries;
}

function replaceTopicEntry(blob: Buffer, sentinelKey: string, newPayload: Buffer): Buffer {
  const entries = decodeTopicEntries(blob);
  let replaced = false;
  const next = entries.map((e) => {
    if (e.sentinelKey === sentinelKey) { replaced = true; return { sentinelKey, payload: newPayload }; }
    return e;
  });
  if (!replaced) next.push({ sentinelKey, payload: newPayload });
  return Buffer.concat(next.map((e) => createTopicEntry(e.sentinelKey, e.payload)));
}

function createOAuthInfo(token: IdeTokenInfo): Buffer {
  const parts: Buffer[] = [encodeStringField(1, token.accessToken), encodeStringField(2, 'Bearer')];
  if (token.refreshToken) parts.push(encodeStringField(3, token.refreshToken));
  if (typeof token.expiryDateSeconds === 'number' && Number.isFinite(token.expiryDateSeconds)) {
    parts.push(encodeLenDelim(4, Buffer.concat([encodeVarintField(1, Math.round(token.expiryDateSeconds)), encodeVarintField(2, 0)])));
  }
  if (token.idToken) parts.push(encodeStringField(5, token.idToken));
  if (token.isGcpTos) parts.push(encodeVarintField(6, 1));
  return Buffer.concat(parts);
}

const createMinimalUserStatus = (email: string) => Buffer.concat([encodeStringField(2, email), encodeStringField(2, email)]);

export function createUserStatusPayloadBase64(email: string): string {
  return createMinimalUserStatus(email).toString('base64');
}

export function updateUserStatusEmail(payload: Buffer, email: string): Buffer {
  const parts: Buffer[] = [];
  let emailFieldFound = false;
  forEachProtobufField(payload, (fieldNum, wireType, _bytes, start = 0, end = 0) => {
    if (wireType === 2 && fieldNum === 2) {
      emailFieldFound = true;
      parts.push(encodeStringField(2, email));
    } else {
      parts.push(payload.subarray(start, end));
    }
  }, true);
  if (!emailFieldFound) parts.push(encodeStringField(2, email));
  return Buffer.concat(parts);
}

export function resolveIdeStateDbPaths(): string[] {
  const names = ['Antigravity IDE', 'Antigravity'];
  const sub = ['User', 'globalStorage', 'state.vscdb'];
  const candidates = names.map((n) => path.join(getAppDataDir(), n, ...sub));
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    if (home) candidates.push(path.join(home, '.antigravity-ide', ...sub));
  } else {
    const home = os.homedir();
    if (process.platform === 'darwin') candidates.push(path.join(home, '.antigravity-ide', ...sub));
    else candidates.push(path.join(home, '.antigravity-ide', ...sub), path.join(home, '.antigravity', ...sub));
  }
  return candidates;
}

export function loadSqlite(): { DatabaseSync: any } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('node:sqlite');
  } catch { return null; }
}

function readStateItemValue(dbPath: string, key: string): string | null {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error(t('errSqliteUnavailable'));
  let db: any;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000');
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
    if (!row || row.value === undefined || row.value === null) return null;
    const v = row.value;
    return (Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : String(v)).trim();
  } finally {
    try { db?.close(); } catch (e) { logWarn('ideStateDb.readClose.fail', e); }
  }
}

export function readIdeOAuthTokenFromDb(dbPath: string): { accessToken?: string; refreshToken?: string } {
  const stateValue = readStateItemValue(dbPath, OAUTH_TOKEN_KEY);
  if (!stateValue) throw new Error(t('lrNoToken'));
  let entries: TopicEntry[] = [];
  try { entries = decodeTopicEntries(Buffer.from(stateValue, 'base64')); }
  catch (e) { logWarn('ideStateDb.oauthDecode.fail', { dbPath, error: e instanceof Error ? e.message : String(e) }); }
  const entry = entries.find((e) => e.sentinelKey === OAUTH_SENTINEL);
  if (!entry) throw new Error(t('lrNoSentinel'));
  const result: { accessToken?: string; refreshToken?: string } = {};
  try {
    forEachProtobufField(entry.payload, (f, wt, bytes) => {
      if (wt !== 2 || !bytes) return;
      if (f === 1) result.accessToken = bytes.toString('utf8');
      else if (f === 3) result.refreshToken = bytes.toString('utf8');
    });
  } catch (e) { logWarn('ideStateDb.oauthPayload.partial', { dbPath, error: e instanceof Error ? e.message : String(e) }); }
  return result;
}

export function readIdeUserStatusFromDb(dbPath: string): { email?: string; name?: string } {
  const stateValue = readStateItemValue(dbPath, USER_STATUS_KEY);
  if (!stateValue) return {};
  let entry: TopicEntry | undefined;
  try { entry = decodeTopicEntries(Buffer.from(stateValue, 'base64')).find((e) => e.sentinelKey === USER_STATUS_SENTINEL); }
  catch (e) { logWarn('ideStateDb.userStatusDecode.fail', { dbPath, error: e instanceof Error ? e.message : String(e) }); return {}; }
  if (!entry) return {};

  let emailPrimary: string | undefined, emailFallback: string | undefined, name: string | undefined;
  try {
    forEachProtobufField(entry.payload, (f, wt, bytes) => {
      if (wt !== 2 || !bytes) return;
      const str = bytes.toString('utf8');
      if (!str) return;
      if (f === 2 && str.includes('@') && !emailPrimary) emailPrimary = str;
      else if (f === 7 && str.includes('@') && !emailFallback) emailFallback = str;
      else if (f === 3 && !name) name = str;
    });
  } catch (e) { logWarn('ideStateDb.userStatusPayload.partial', { dbPath, error: e instanceof Error ? e.message : String(e) }); }
  return { email: emailPrimary || emailFallback, name };
}

export const resolveIdeStateDbPathFromUserData = (userDataDir: string): string =>
  path.join(userDataDir, 'User', 'globalStorage', 'state.vscdb');

export function switchIdeStateIdentity(email: string, token: IdeTokenInfo, options: IdeStateSwitchOptions = {}): IdeStateSwitchResult {
  const sqlite = loadSqlite();
  if (!sqlite) return { dbWritten: false, dbPath: '', error: t('errSqliteUnavailable') };
  const dbPath = options.dbPath || resolveIdeStateDbPaths().find((p) => fs.existsSync(p));
  if (!dbPath) return { dbWritten: false, dbPath: '', error: t('errStateDbNotFound') };
  if (!fs.existsSync(dbPath)) return { dbWritten: false, dbPath, error: t('errStateDbMissing', dbPath) };

  let db: any, inTx = false;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 3000');
    const getStmt = db.prepare('SELECT value FROM ItemTable WHERE key = ?');
    const probe = getStmt.get(OAUTH_TOKEN_KEY);
    if (!probe?.value) return { dbWritten: false, dbPath, error: t('errStateDbNoOauth') };

    const newBlob = replaceTopicEntry(Buffer.from(probe.value, 'base64'), OAUTH_SENTINEL, createOAuthInfo(token));
    const statusRow = getStmt.get(USER_STATUS_KEY);
    const existingStatusBlob = statusRow?.value ? Buffer.from(String(statusRow.value), 'base64') : null;
    const existingEntry = existingStatusBlob?.length
      ? decodeTopicEntries(existingStatusBlob).find((e) => e.sentinelKey === USER_STATUS_SENTINEL)
      : undefined;
    const statusPayload = existingEntry ? updateUserStatusEmail(existingEntry.payload, email) : createMinimalUserStatus(email);
    const statusB64 = (existingStatusBlob?.length
      ? replaceTopicEntry(existingStatusBlob, USER_STATUS_SENTINEL, statusPayload)
      : createTopicEntry(USER_STATUS_SENTINEL, statusPayload)).toString('base64');

    const upsert = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    for (const [k, v] of [
      [OAUTH_TOKEN_KEY, newBlob.toString('base64')],
      [USER_STATUS_KEY, statusB64],
      ['antigravityOnboarding', 'true'],
      ['agy.onboarding.lastLoginUsername', email],
      ['agy.onboarding.lastLoginIsGcpTos', 'false'],
      ['jetski.onboarding.lastLoginUsername', email],
      ['jetski.onboarding.lastLoginIsGcpTos', 'false'],
    ]) upsert.run(k, v);
    db.prepare('DELETE FROM ItemTable WHERE key = ?').run('jetskiStateSync.agentManagerInitState');
    db.exec('COMMIT');
    inTx = false;

    const back = getStmt.get(USER_STATUS_KEY);
    if (!back || String(back.value) !== statusB64) throw new Error(t('isdVerifyFailed'));
    return { dbWritten: true, dbPath };
  } catch (e) {
    if (inTx && db) { try { db.exec('ROLLBACK'); } catch (rbErr) { logWarn('ideStateDb.rollback.fail', rbErr); } }
    return { dbWritten: false, dbPath, error: e instanceof Error ? e.message : String(e) };
  } finally {
    try { db?.close(); } catch (closeErr) { logWarn('ideStateDb.close.fail', closeErr); }
  }
}
