/**
 * 原子文件读写与跨进程文件锁原语（零 vscode 依赖）
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export type SafeReadResult<T> = { status: 'ok'; data: T; rawBytes: number } | { status: 'missing' } | { status: 'error'; error: string };
interface LockRecord { pid: number; ts: number; token: string; }

const READ_RETRY_MS = [15, 30, 60, 120] as const;
const RENAME_RETRY_MS = [10, 25, 50, 100, 200] as const;
const RETRYABLE_IO = new Set(['EPERM', 'EBUSY', 'EACCES']);
const STALE_LOCK_MS = 10_000;
const activeLocks = new Map<string, number>();
const ensuredDirs = new Set<string>();
const sleepView = new Int32Array(new SharedArrayBuffer(4));
const PROC_NONCE = crypto.randomBytes(6).toString('hex');
let _seq = 0;

const errCode = (e: unknown): string => (e && typeof e === 'object' && 'code' in e ? String((e as NodeJS.ErrnoException).code || '') : '');
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const lockKeyOf = (p: string): string => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
const sleepSync = (ms: number): void => { if (ms > 0) Atomics.wait(sleepView, 0, 0, ms); };

function ensureDir(dir: string): void {
  if (ensuredDirs.has(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
  if (ensuredDirs.size > 256) ensuredDirs.clear();
  ensuredDirs.add(dir);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return errCode(e) === 'EPERM'; }
}

function safeUnlink(p: string): void {
  try { fs.unlinkSync(p); } catch (e) { if (errCode(e) !== 'ENOENT') console.warn(`[atomicFile] unlink failed ${p}: ${errMsg(e)}`); }
}

function readLockMeta(lockPath: string): { record: Partial<LockRecord> | null; ageMs: number; missing: boolean } {
  try {
    const stat = fs.statSync(lockPath), raw = fs.readFileSync(lockPath, 'utf8').trim();
    let record: Partial<LockRecord> | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') record = parsed as Partial<LockRecord>;
      } catch (e) { console.warn(`[atomicFile] Lock parse pending/corrupt (${lockPath}): ${errMsg(e)}`); }
    }
    const ts = typeof record?.ts === 'number' && Number.isFinite(record.ts) ? record.ts : stat.mtimeMs;
    return { record, ageMs: Date.now() - ts, missing: false };
  } catch (e) { return { record: null, ageMs: 0, missing: errCode(e) === 'ENOENT' }; }
}

export function readJsonFileSafe<T = unknown>(filePath: string): SafeReadResult<T> {
  let buf: Buffer | null = null;
  for (let i = 0; i <= READ_RETRY_MS.length; i++) {
    try { buf = fs.readFileSync(filePath); break; }
    catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return { status: 'missing' };
      if (RETRYABLE_IO.has(code) && i < READ_RETRY_MS.length) { sleepSync(READ_RETRY_MS[i]); continue; }
      return { status: 'error', error: `${code || 'READ_ERR'}: ${errMsg(e)}` };
    }
  }
  if (!buf) return { status: 'error', error: 'Unexpected empty buffer after read retries' };
  try {
    let text = buf.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return { status: 'ok', data: JSON.parse(text) as T, rawBytes: buf.length };
  } catch (e) { return { status: 'error', error: `JSON_PARSE: ${errMsg(e)}` }; }
}

export function renameWithRetrySync(srcPath: string, destPath: string): void {
  let lastErr: unknown;
  for (let i = 0; i <= RENAME_RETRY_MS.length; i++) {
    try { fs.renameSync(srcPath, destPath); return; }
    catch (e) {
      lastErr = e;
      if (RETRYABLE_IO.has(errCode(e)) && i < RENAME_RETRY_MS.length) { sleepSync(RENAME_RETRY_MS[i]); continue; }
      break;
    }
  }
  throw lastErr;
}

export function atomicWriteFileSync(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = `${filePath}.tmp.${process.pid}.${PROC_NONCE}.${++_seq}`;
  try {
    try { fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode }); }
    catch (we) {
      if (errCode(we) !== 'ENOENT') throw we;
      ensuredDirs.delete(dir); ensureDir(dir);
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    }
    renameWithRetrySync(tmpPath, filePath);
  } catch (e) {
    ensuredDirs.delete(dir);
    safeUnlink(tmpPath);
    throw e;
  }
}

export function atomicWriteJsonSync(filePath: string, data: unknown, mode = 0o600, compact = false): void {
  atomicWriteFileSync(filePath, compact ? JSON.stringify(data) : JSON.stringify(data, null, 2), mode);
}

export function withFileLockSync<T>(filePath: string, fn: () => T, timeoutMs = 3000): T {
  const key = lockKeyOf(filePath), depth = activeLocks.get(key) || 0;
  if (depth > 0) {
    activeLocks.set(key, depth + 1);
    try { return fn(); } finally { activeLocks.set(key, depth); }
  }

  const dir = path.dirname(filePath), lockPath = `${filePath}.lock`;
  ensureDir(dir);
  const deadline = Date.now() + Math.max(0, timeoutMs), token = `${PROC_NONCE}_${++_seq}`;
  let payload = '', acquired = false;

  while (!acquired) {
    let fd: number | null = null;
    try {
      payload = `{"pid":${process.pid},"ts":${Date.now()},"token":"${token}"}`;
      fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, payload, 0, 'utf8'); }
      catch (we) {
        try { fs.closeSync(fd); } catch {}
        fd = null;
        safeUnlink(lockPath);
        throw we;
      }
      acquired = true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') {
        ensuredDirs.delete(dir);
        if (Date.now() < deadline) { ensureDir(dir); sleepSync(10); continue; }
      } else if (code === 'EEXIST') {
        const meta = readLockMeta(lockPath);
        if (meta.missing) continue;
        const holder = typeof meta.record?.pid === 'number' ? meta.record.pid : 0;
        if (meta.ageMs > STALE_LOCK_MS || (holder > 0 && !isPidAlive(holder))) {
          const stalePath = `${lockPath}.stale.${process.pid}.${PROC_NONCE}.${++_seq}`;
          try { fs.renameSync(lockPath, stalePath); safeUnlink(stalePath); continue; }
          catch (ue) { if (errCode(ue) === 'ENOENT') continue; console.warn(`[atomicFile] break stale lock failed ${lockPath}: ${errMsg(ue)}`); }
        }
      } else if (!RETRYABLE_IO.has(code)) throw e;
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error(`Timed out waiting for file lock: ${lockPath} (${code || 'LOCK_BUSY'})`);
      sleepSync(Math.min(25, rem));
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (ce) { console.warn(`[atomicFile] close lock fd failed: ${errMsg(ce)}`); } }
    }
  }

  activeLocks.set(key, 1);
  try { return fn(); } finally {
    activeLocks.delete(key);
    for (let i = 0; i <= 3; i++) {
      try {
        const curRaw = fs.readFileSync(lockPath, 'utf8').trim();
        if (curRaw === payload) fs.unlinkSync(lockPath);
        else {
          const cur = JSON.parse(curRaw) as Partial<LockRecord>;
          if (cur.pid === process.pid && cur.token === token) fs.unlinkSync(lockPath);
        }
        break;
      } catch (e) {
        const code = errCode(e);
        if (code === 'ENOENT') break;
        if (RETRYABLE_IO.has(code) && i < 3) { sleepSync(10 * (i + 1)); continue; }
        console.warn(`[atomicFile] release lock failed ${lockPath}: ${errMsg(e)}`);
        break;
      }
    }
  }
}
