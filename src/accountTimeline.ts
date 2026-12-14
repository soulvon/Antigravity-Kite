/**
 * 账号激活时间轴追踪器（account-timeline.json）
 */
import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { logWarn } from './logger';
import { getSharedStorageDir } from './storage';

const TIMELINE_FILE = 'account-timeline.json';
const MAX_SLICES = 2000;

export interface AccountTimeSlice { startSec: number; email: string; }
export interface SwitchEventMarker { ts: number; email: string; fromEmail?: string; }
const normEmail = (raw: string): string => String(raw || '').trim().toLowerCase();

function readTimelineSig(filePath: string): string {
  try { const st = fs.statSync(filePath, { bigint: true }); return `${st.mtimeNs}:${st.size}`; }
  catch (e) { return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : ''; }
}

function mergeOrderedSlices(diskSlices: AccountTimeSlice[], memSlices: AccountTimeSlice[]): AccountTimeSlice[] {
  const norm = (list: AccountTimeSlice[], src: number) => list
    .filter((s) => s && typeof s.email === 'string' && Number.isFinite(s.startSec) && s.startSec > 0)
    .map((s, idx) => ({ startSec: Math.floor(s.startSec), email: normEmail(s.email), src, idx }))
    .filter((s) => Boolean(s.email));
  const combined = [...norm(diskSlices, 0), ...norm(memSlices, 1)]
    .sort((a, b) => (a.startSec - b.startSec) || (a.src - b.src) || (a.idx - b.idx));
  const compact: AccountTimeSlice[] = [];
  for (const s of combined) {
    const prev = compact[compact.length - 1];
    if (prev && prev.email === s.email) continue;
    if (prev && prev.startSec === s.startSec) compact[compact.length - 1] = { startSec: s.startSec, email: s.email };
    else compact.push({ startSec: s.startSec, email: s.email });
  }
  return compact.slice(-MAX_SLICES);
}

export class AccountTimeline {
  private readonly _filePath: string;
  private _loaded = false;
  private _healthy = true;
  private _slices: AccountTimeSlice[] = [];
  private _version = 0;
  private _lastDiskSig = '';
  private _lastSigCheckAt = 0;
  private _cacheLo = Infinity;
  private _cacheHi = -Infinity;
  private _cacheEmail = '';

  constructor(filePath?: string) { this._filePath = filePath ?? path.join(getSharedStorageDir(), TIMELINE_FILE); }
  getVersion(): number { this._syncFromDiskIfChanged(); return this._version; }

  private _resetCursor(): void { this._cacheLo = Infinity; this._cacheHi = -Infinity; this._cacheEmail = ''; this._version++; }

  private _syncFromDiskIfChanged(): void {
    if (!this._loaded) return;
    const now = Date.now();
    if (now - this._lastSigCheckAt < 1500) return;
    this._lastSigCheckAt = now;
    const sig = readTimelineSig(this._filePath);
    if (sig && sig !== this._lastDiskSig) { this._loaded = false; this._ensureLoaded(); }
  }

  private _ensureLoaded(): void {
    if (this._loaded) return;
    this._loaded = true;
    this._lastSigCheckAt = Date.now();
    const res = readJsonFileSafe<{ slices?: unknown[] }>(this._filePath);
    if (res.status === 'missing') { this._slices = []; this._healthy = true; this._lastDiskSig = 'missing'; return; }
    if (res.status === 'ok' && res.data && typeof res.data === 'object') {
      if (Array.isArray(res.data.slices)) {
        const clean: AccountTimeSlice[] = [];
        for (const item of res.data.slices) {
          if (!item || typeof item !== 'object') continue;
          const s = item as Partial<AccountTimeSlice>, startSec = Number(s.startSec), email = normEmail(s.email || '');
          if (Number.isFinite(startSec) && startSec > 0 && email) clean.push({ startSec: Math.floor(startSec), email });
        }
        clean.sort((a, b) => a.startSec - b.startSec);
        this._slices = clean.slice(-MAX_SLICES);
        this._healthy = true;
        this._lastDiskSig = readTimelineSig(this._filePath);
        this._resetCursor();
        return;
      }
      this._healthy = false;
      logWarn('accountTimeline.loadInvalid', { file: this._filePath });
      return;
    }
    if (res.status === 'error') { this._healthy = false; logWarn('accountTimeline.loadFail', { file: this._filePath, error: res.error }); }
  }

  recordActiveAccount(email: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
    const cleanEmail = normEmail(email), tsSec = Math.floor(Number(nowSec));
    if (!cleanEmail || !Number.isFinite(tsSec) || tsSec <= 0) return false;
    this._ensureLoaded();
    const last = this._slices[this._slices.length - 1];
    if (last && last.email === cleanEmail) return false;

    const effSec = last && tsSec < last.startSec ? last.startSec : tsSec;
    if (last && last.startSec === effSec) this._slices[this._slices.length - 1] = { startSec: effSec, email: cleanEmail };
    else this._slices.push({ startSec: effSec, email: cleanEmail });
    if (this._slices.length > MAX_SLICES) this._slices = this._slices.slice(-MAX_SLICES);
    this._resetCursor();

    if (this._healthy) {
      try {
        withFileLockSync(this._filePath, () => {
          const disk = readJsonFileSafe<{ slices?: AccountTimeSlice[] }>(this._filePath);
          if (disk.status === 'error') {
            this._healthy = false;
            logWarn('accountTimeline.saveBlockedCorrupt', { file: this._filePath, error: disk.error });
            return;
          }
          const diskSlices = disk.status === 'ok' && Array.isArray(disk.data?.slices) ? disk.data.slices : [];
          const merged = diskSlices.length > 0 ? mergeOrderedSlices(diskSlices, this._slices) : this._slices;
          this._slices = merged;
          this._resetCursor();
          atomicWriteJsonSync(this._filePath, { version: 1, slices: merged }, 0o600, true);
          this._lastDiskSig = readTimelineSig(this._filePath);
        }, 1200);
      } catch (err) { logWarn('accountTimeline.saveFail', err instanceof Error ? err.message : String(err)); }
    }
    return true;
  }

  resolveEmailAt(tsSec: number): string {
    if (tsSec >= this._cacheLo && tsSec < this._cacheHi) return this._cacheEmail;
    if (!(tsSec > 0) || tsSec === Infinity) return '';
    if (!this._loaded) this._ensureLoaded();
    const list = this._slices, len = list.length;
    if (len === 0) { this._cacheLo = 1; this._cacheHi = Infinity; this._cacheEmail = ''; return ''; }
    if (tsSec < list[0].startSec) { this._cacheLo = 1; this._cacheHi = list[0].startSec; this._cacheEmail = ''; return ''; }
    let lo = 0, hi = len - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].startSec <= tsSec) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    const email = list[ans].email;
    this._cacheLo = list[ans].startSec;
    this._cacheHi = ans + 1 < len ? list[ans + 1].startSec : Infinity;
    this._cacheEmail = email;
    return email;
  }

  getSwitchEvents(sinceMs = 0): SwitchEventMarker[] {
    this._ensureLoaded(); this._syncFromDiskIfChanged();
    const out: SwitchEventMarker[] = [];
    for (let i = 1; i < this._slices.length; i++) {
      const cur = this._slices[i], prev = this._slices[i - 1];
      if (!cur || !prev || cur.email === prev.email) continue;
      const ts = cur.startSec * 1000;
      if (sinceMs <= 0 || ts >= sinceMs) out.push({ ts, email: cur.email, fromEmail: prev.email });
    }
    return out;
  }

  getSliceCount(): number { this._ensureLoaded(); this._syncFromDiskIfChanged(); return this._slices.length; }
}

let _shared: AccountTimeline | null = null, _sharedPath = '';
export function getAccountTimeline(): AccountTimeline {
  const target = path.join(getSharedStorageDir(), TIMELINE_FILE);
  if (!_shared || _sharedPath !== target) { _shared = new AccountTimeline(target); _sharedPath = target; }
  return _shared;
}
