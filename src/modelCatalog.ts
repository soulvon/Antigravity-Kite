/**
 * 模型身份规范化、API 等效费用估算与 conversations/*.db (gen_metadata) 极速零分配 Protobuf 解码
 */
import * as fs from 'fs';
import { loadSqlite } from './ideStateDb';

export type ModelFamily = 'claude' | 'gemini' | 'gpt' | 'other';
export interface NormalizedModelIdentity { id: string; displayName: string; family: ModelFamily; }
export interface ModelRatesPerMillion { input: number; cacheRead: number; output: number; }
export interface ConversationStepMeta {
  model?: string; label?: string; modelEnum?: string; ttftSec?: number; streamingSec?: number;
  inputTokens?: number; cacheReadTokens?: number; outputTokens?: number; thinkingTokens?: number; responseTokens?: number;
  subagentType?: string; parentCascadeId?: string; rootCascadeId?: string; lastStepIndex?: number;
}

const KNOWN_TIER_RATES: ReadonlyArray<{ test: RegExp; family: ModelFamily; rates: ModelRatesPerMillion }> = [
  { test: /opus/i, family: 'claude', rates: { input: 15, cacheRead: 1.5, output: 75 } },
  { test: /sonnet/i, family: 'claude', rates: { input: 3, cacheRead: 0.3, output: 15 } },
  { test: /haiku/i, family: 'claude', rates: { input: 0.8, cacheRead: 0.08, output: 4 } },
  { test: /claude/i, family: 'claude', rates: { input: 3, cacheRead: 0.3, output: 15 } },
  { test: /(gpt|openai|\bo[134](?:-|\b))/i, family: 'gpt', rates: { input: 2.5, cacheRead: 0.625, output: 10 } },
  { test: /(argon|flash|lite)/i, family: 'gemini', rates: { input: 0.3, cacheRead: 0.03, output: 2.5 } },
  { test: /(hydrogen|carbon|orchestrator|gemini.*pro|gemini)/i, family: 'gemini', rates: { input: 1.25, cacheRead: 0.125, output: 10 } },
];
const FALLBACK_RATES: ModelRatesPerMillion = { input: 1.25, cacheRead: 0.125, output: 10 };
const ACRONYM: Record<string, string> = { gpt: 'GPT', oss: 'OSS', llm: 'LLM', xhigh: 'XHigh' };
const UNTAGGED_ID: NormalizedModelIdentity = { id: 'untagged', displayName: 'untagged', family: 'other' };

const norm1Cache = new Map<string, NormalizedModelIdentity>();
const norm3Cache = new Map<string, Map<string, Map<string, NormalizedModelIdentity>>>();
const ratesCache = new Map<string, ModelRatesPerMillion>();
let norm3Size = 0, lastRateHint = '', lastRateVal: ModelRatesPerMillion = FALLBACK_RATES;
const MAX_CACHE = 2048;

const sanitizeRaw = (raw?: string): string => (raw ?? '').trim().replace(/^models\//i, '');
const capWord = (w: string): string => ACRONYM[w] ?? (w.charAt(0).toUpperCase() + w.slice(1));

function humanizeKebabName(rawId: string): string {
  const cleaned = rawId.replace(/^MODEL_(GOOGLE_|ANTHROPIC_|VERTEX_)?/i, '').replace(/_/g, '-');
  const tierMatch = cleaned.match(/^(.+?)-(xhigh|high|medium|low|thinking)$/i);
  const parts = (tierMatch ? tierMatch[1] : cleaned).split('-').filter(Boolean);
  const words: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i], next = parts[i + 1];
    if (/^\d+$/.test(p) && next && /^\d+$/.test(next)) { words.push(`${p}.${next}`); i++; continue; }
    words.push(capWord(p.toLowerCase()));
  }
  const base = words.join(' ');
  return tierMatch ? `${base} (${capWord(tierMatch[2].toLowerCase())})` : (base || rawId);
}

const toCanonicalSlug = (input: string): string =>
  input.trim().replace(/^models\//i, '').replace(/(\d+)\.(\d+)/g, '$1-$2').replace(/[()]/g, ' ').replace(/[_\s/]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase();

export function detectModelFamily(hint: string): ModelFamily {
  const lower = hint.toLowerCase();
  if (!lower || lower === 'untagged' || lower === 'unknown') return 'other';
  for (const r of KNOWN_TIER_RATES) if (r.test.test(lower)) return r.family;
  return 'other';
}

function computeModelIdentity(rawModel?: string, label?: string, modelEnum?: string): NormalizedModelIdentity {
  const cleanLabel = sanitizeRaw(label), cleanRaw = sanitizeRaw(rawModel), cleanEnum = sanitizeRaw(modelEnum);
  if ((!cleanRaw || cleanRaw === 'untagged' || cleanRaw === 'unknown') && !cleanLabel && !cleanEnum) return UNTAGGED_ID;
  const preferRaw = cleanRaw && !/^MODEL_PLACEHOLDER/i.test(cleanRaw) && cleanRaw !== 'untagged' && cleanRaw !== 'unknown';
  const slugSource = preferRaw ? cleanRaw : (cleanLabel || cleanEnum || cleanRaw);
  const id = toCanonicalSlug(slugSource) || 'untagged';
  const displayName = cleanLabel || (id === 'untagged' ? 'untagged' : humanizeKebabName(preferRaw ? cleanRaw : slugSource));
  return { id, displayName, family: detectModelFamily(`${id} ${displayName} ${cleanEnum}`) };
}

export function normalizeModelIdentity(rawModel?: string, label?: string, modelEnum?: string): NormalizedModelIdentity {
  const r = rawModel ?? '', l = label ?? '', e = modelEnum ?? '';
  if (!l && !e) {
    let hit = norm1Cache.get(r);
    if (hit) return hit;
    hit = computeModelIdentity(r);
    if (norm1Cache.size >= MAX_CACHE) norm1Cache.clear();
    norm1Cache.set(r, hit);
    return hit;
  }
  let m2 = norm3Cache.get(r);
  const hit = m2?.get(l)?.get(e);
  if (hit) return hit;
  const res = computeModelIdentity(r, l, e);
  if (norm3Size >= MAX_CACHE) { norm3Cache.clear(); norm3Size = 0; m2 = undefined; }
  if (!m2) { m2 = new Map(); norm3Cache.set(r, m2); }
  let m3 = m2.get(l);
  if (!m3) { m3 = new Map(); m2.set(l, m3); }
  m3.set(e, res); norm3Size++;
  return res;
}

export function getModelRates(modelHint: string): ModelRatesPerMillion {
  if (modelHint === lastRateHint && lastRateHint !== '') return lastRateVal;
  const hit = ratesCache.get(modelHint);
  if (hit) { lastRateHint = modelHint; lastRateVal = hit; return hit; }
  const lower = modelHint.toLowerCase();
  let rates = FALLBACK_RATES;
  for (const r of KNOWN_TIER_RATES) if (r.test.test(lower)) { rates = r.rates; break; }
  if (ratesCache.size >= MAX_CACHE) ratesCache.clear();
  ratesCache.set(modelHint, rates);
  lastRateHint = modelHint; lastRateVal = rates;
  return rates;
}

export const computeWeightedTokens = (input: number, cacheRead: number, output: number): number =>
  Math.round((input > 0 ? input : 0) + 0.1 * (cacheRead > 0 ? cacheRead : 0) + 6 * (output > 0 ? output : 0));

export function estimateModelCostUsd(modelHint: string, tokens: { input: number; cacheRead: number; output: number }): { costUsd: number; savedByCacheUsd: number } {
  const r = getModelRates(modelHint);
  const inp = tokens.input > 0 ? tokens.input : 0, cr = tokens.cacheRead > 0 ? tokens.cacheRead : 0, out = tokens.output > 0 ? tokens.output : 0;
  const diff = r.input - r.cacheRead;
  return { costUsd: (inp * r.input + cr * r.cacheRead + out * r.output) * 1e-6, savedByCacheUsd: diff > 0 ? cr * diff * 1e-6 : 0 };
}

// ─── 局部指针 + 字节匹配 + 零分配 Protobuf 解码 ────────────────
type FastBuf = Buffer & { latin1Slice?: (s: number, e: number) => string; utf8Slice?: (s: number, e: number) => string };
let _vp = 0;

function readVarintSlow(buf: Buffer | Uint8Array, p: number, end: number, b0: number): number {
  let lo = b0 & 0x7f, b: number;
  if (p >= end) return -1;
  b = buf[p++]; lo |= (b & 0x7f) << 7; if (b < 0x80) { _vp = p; return lo; }
  if (p >= end) return -1;
  b = buf[p++]; lo |= (b & 0x7f) << 14; if (b < 0x80) { _vp = p; return lo; }
  if (p >= end) return -1;
  b = buf[p++]; lo |= (b & 0x7f) << 21; if (b < 0x80) { _vp = p; return lo; }
  let val = lo >>> 0, mul = 268435456;
  for (let i = 0; i < 6; i++) {
    if (p >= end) return -1;
    b = buf[p++]; val += (b & 0x7f) * mul;
    if (b < 0x80) { _vp = p; return val <= Number.MAX_SAFE_INTEGER ? val : -1; }
    mul *= 128;
  }
  return -1;
}

function skipWirePos(buf: Buffer | Uint8Array, p: number, end: number, wire: number): number {
  if (wire === 0) { while (p < end) if (buf[p++] < 0x80) return p; return end; }
  if (wire === 1) return p + 8 <= end ? p + 8 : end;
  if (wire === 5) return p + 4 <= end ? p + 4 : end;
  if (wire === 2 && p < end) {
    const b0 = buf[p++];
    let len = b0;
    if (b0 >= 0x80) { len = readVarintSlow(buf, p, end, b0); if (len < 0) return end; p = _vp; }
    return p + len <= end ? p + len : end;
  }
  return end;
}

function sliceTrimmedStr(buf: FastBuf, start: number, end: number): string {
  let s = start, e = end;
  while (s < e && buf[s] <= 0x20) s++;
  while (e > s && buf[e - 1] <= 0x20) e--;
  if (s >= e) return '';
  let ascii = true;
  for (let i = s; i < e; i++) if (buf[i] >= 0x80) { ascii = false; break; }
  if (ascii && buf.latin1Slice) return buf.latin1Slice(s, e);
  return buf.utf8Slice ? buf.utf8Slice(s, e) : buf.toString('utf8', s, e);
}

function bufEqAscii(buf: Buffer, s: number, e: number, target: string): boolean {
  const len = target.length;
  if (e - s !== len) return false;
  for (let i = 0; i < len; i++) if (buf[s + i] !== target.charCodeAt(i)) return false;
  return true;
}

function parseDuration(buf: Buffer, start: number, end: number): number | undefined {
  let p = start, sec = 0, nanos = 0, has = false;
  while (p < end) {
    const b0 = buf[p++], tag = b0 < 0x80 ? b0 : readVarintSlow(buf, p, end, b0);
    if (tag < 0) break;
    if (b0 >= 0x80) p = _vp;
    const f = tag >>> 3, w = tag & 7;
    if (w === 0 && (f === 1 || f === 2)) {
      if (p >= end) break;
      const vb0 = buf[p++], v = vb0 < 0x80 ? vb0 : readVarintSlow(buf, p, end, vb0);
      if (v < 0) break;
      if (vb0 >= 0x80) p = _vp;
      if (f === 1) sec = v; else nanos = v;
      has = true;
    } else p = skipWirePos(buf, p, end, w);
  }
  if (!has) return undefined;
  const total = sec + nanos * 1e-9;
  return Number.isFinite(total) && total >= 0 && total <= 86400 ? total : undefined;
}

function parseUsageInto(buf: Buffer, start: number, end: number, meta: ConversationStepMeta): boolean {
  let p = start, uIn = -1, uOut = -1, uCr = -1, uTh = -1, uRs = -1;
  while (p < end) {
    const b0 = buf[p++], tag = b0 < 0x80 ? b0 : readVarintSlow(buf, p, end, b0);
    if (tag < 0) break;
    if (b0 >= 0x80) p = _vp;
    const f = tag >>> 3, w = tag & 7;
    if (w === 0) {
      if (p >= end) break;
      const vb0 = buf[p++], v = vb0 < 0x80 ? vb0 : readVarintSlow(buf, p, end, vb0);
      if (v < 0 || v > 1e12) break;
      if (vb0 >= 0x80) p = _vp;
      if (f === 2) uIn = v; else if (f === 3) uOut = v; else if (f === 5) uCr = v; else if (f === 9) uTh = v; else if (f === 10) uRs = v;
    } else p = skipWirePos(buf, p, end, w);
  }
  if ((uIn > 0 ? uIn : 0) + (uCr > 0 ? uCr : 0) + (uOut > 0 ? uOut : 0) <= 0) return false;
  if (uIn >= 0) meta.inputTokens = uIn;
  if (uOut >= 0) meta.outputTokens = uOut;
  if (uCr >= 0) meta.cacheReadTokens = uCr;
  if (uTh >= 0) meta.thinkingTokens = uTh;
  if (uRs >= 0) meta.responseTokens = uRs;
  return true;
}

function parseKvIntoMeta(buf: FastBuf, start: number, end: number, meta: ConversationStepMeta): void {
  let p = start, ks = 0, ke = 0, vs = 0, ve = 0;
  while (p < end) {
    const b0 = buf[p++], tag = b0 < 0x80 ? b0 : readVarintSlow(buf, p, end, b0);
    if (tag < 0) break;
    if (b0 >= 0x80) p = _vp;
    const f = tag >>> 3, w = tag & 7;
    if (w === 2 && (f === 1 || f === 2)) {
      if (p >= end) break;
      const lb0 = buf[p++], len = lb0 < 0x80 ? lb0 : readVarintSlow(buf, p, end, lb0);
      if (len < 0) break;
      if (lb0 >= 0x80) p = _vp;
      if (p + len > end) break;
      const se = p + len;
      if (f === 1) { ks = p; ke = se; } else { vs = p; ve = se; }
      p = se;
    } else p = skipWirePos(buf, p, end, w);
  }
  const klen = ke - ks;
  if (ve <= vs || klen < 10 || klen > 17) return;
  const k0 = buf[ks];
  if (klen === 15 && k0 === 108 && bufEqAscii(buf, ks, ke, 'last_step_index')) {
    let s = vs, e = ve;
    while (s < e && buf[s] <= 0x20) s++;
    while (e > s && buf[e - 1] <= 0x20) e--;
    if (s < e) {
      let n = 0, ok = true;
      for (let i = s; i < e; i++) { const d = buf[i] - 48; if (d < 0 || d > 9) { ok = false; break; } n = n * 10 + d; }
      if (ok && Number.isSafeInteger(n)) meta.lastStepIndex = n;
    }
    return;
  }
  const field: 'modelEnum' | 'subagentType' | 'parentCascadeId' | 'rootCascadeId' | null =
    (klen === 10 && k0 === 109 && bufEqAscii(buf, ks, ke, 'model_enum')) ? 'modelEnum'
    : (klen === 13 && k0 === 115 && bufEqAscii(buf, ks, ke, 'subagent_type')) ? 'subagentType'
    : (klen === 17 && k0 === 112 && bufEqAscii(buf, ks, ke, 'parent_cascade_id')) ? 'parentCascadeId'
    : (klen === 15 && k0 === 114 && bufEqAscii(buf, ks, ke, 'root_cascade_id')) ? 'rootCascadeId' : null;
  if (field) { const s = sliceTrimmedStr(buf, vs, ve); if (s) meta[field] = s; }
}

function parseInnerMetaInto(buf: FastBuf, start: number, end: number, meta: ConversationStepMeta): void {
  let p = start, hasPrimaryUsage = false, lastRetryStart = -1, lastRetryEnd = -1;
  while (p < end) {
    const b0 = buf[p++], tag = b0 < 0x80 ? b0 : readVarintSlow(buf, p, end, b0);
    if (tag < 0) break;
    if (b0 >= 0x80) p = _vp;
    const f = tag >>> 3, w = tag & 7;
    if (w !== 2) { p = skipWirePos(buf, p, end, w); continue; }
    if (p >= end) break;
    const lb0 = buf[p++], len = lb0 < 0x80 ? lb0 : readVarintSlow(buf, p, end, lb0);
    if (len < 0) break;
    if (lb0 >= 0x80) p = _vp;
    if (p + len > end) break;
    const bs = p, be = bs + len;
    if (f === 4) { if (parseUsageInto(buf, bs, be, meta)) hasPrimaryUsage = true; }
    else if (f === 11) { const d = parseDuration(buf, bs, be); if (d !== undefined) meta.ttftSec = d; }
    else if (f === 12) { const d = parseDuration(buf, bs, be); if (d !== undefined) meta.streamingSec = d; }
    else if (f === 19) { const s = sliceTrimmedStr(buf, bs, be); if (s) meta.model = s; }
    else if (f === 21) { const s = sliceTrimmedStr(buf, bs, be); if (s) meta.label = s; }
    else if (f === 20) parseKvIntoMeta(buf, bs, be, meta);
    else if (f === 17) { lastRetryStart = bs; lastRetryEnd = be; }
    p = be;
  }
  if (!hasPrimaryUsage && lastRetryStart >= 0) {
    let rp = lastRetryStart;
    while (rp < lastRetryEnd) {
      const b0 = buf[rp++], tag = b0 < 0x80 ? b0 : readVarintSlow(buf, rp, lastRetryEnd, b0);
      if (tag < 0) break;
      if (b0 >= 0x80) rp = _vp;
      const f = tag >>> 3, w = tag & 7;
      if (w === 2 && f === 2) {
        if (rp >= lastRetryEnd) break;
        const lb0 = buf[rp++], len = lb0 < 0x80 ? lb0 : readVarintSlow(buf, rp, lastRetryEnd, lb0);
        if (len < 0) break;
        if (lb0 >= 0x80) rp = _vp;
        const se = rp + len <= lastRetryEnd ? rp + len : lastRetryEnd;
        parseUsageInto(buf, rp, se, meta);
        rp = se;
      } else rp = skipWirePos(buf, rp, lastRetryEnd, w);
    }
  }
}

export function parseStepTimestampSec(buf: Buffer | Uint8Array | null | undefined): number {
  if (!buf || buf.length === 0) return 0;
  let p = 0;
  const end = buf.length;
  while (p < end) {
    const b0 = buf[p++], tag = b0 < 0x80 ? b0 : readVarintSlow(buf, p, end, b0);
    if (tag < 0) break;
    if (b0 >= 0x80) p = _vp;
    const f = tag >>> 3, w = tag & 7;
    if (f === 1 && w === 2) {
      if (p >= end) break;
      const lb0 = buf[p++], len = lb0 < 0x80 ? lb0 : readVarintSlow(buf, p, end, lb0);
      if (len < 0) break;
      if (lb0 >= 0x80) p = _vp;
      if (p + len > end) break;
      const subEnd = p + len;
      while (p < subEnd) {
        const ib0 = buf[p++], it = ib0 < 0x80 ? ib0 : readVarintSlow(buf, p, subEnd, ib0);
        if (it < 0) break;
        if (ib0 >= 0x80) p = _vp;
        const inf = it >>> 3, inw = it & 7;
        if (inf === 1 && inw === 0) {
          if (p >= subEnd) break;
          const tb0 = buf[p++], ts = tb0 < 0x80 ? tb0 : readVarintSlow(buf, p, subEnd, tb0);
          if (ts > 1_500_000_000 && ts < 4_000_000_000) return ts;
          break;
        }
        p = skipWirePos(buf, p, subEnd, inw);
      }
      p = subEnd;
    } else p = skipWirePos(buf, p, end, w);
  }
  return 0;
}

export function parseGenMetadataBlob(rawBuf: Buffer | Uint8Array): { stepIndices: number[]; meta: ConversationStepMeta } {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  const stepIndices: number[] = [], meta: ConversationStepMeta = {};
  let p = 0;
  const end = buf.length;
  while (p < end) {
    const b0 = buf[p++], tag = b0 < 0x80 ? b0 : readVarintSlow(buf, p, end, b0);
    if (tag < 0 || tag > 0xffffffff) break;
    if (b0 >= 0x80) p = _vp;
    const f = tag >>> 3, w = tag & 7;
    if (f === 2 && w === 0) {
      if (p >= end) break;
      const vb0 = buf[p++], v = vb0 < 0x80 ? vb0 : readVarintSlow(buf, p, end, vb0);
      if (v < 0) break;
      if (vb0 >= 0x80) p = _vp;
      stepIndices.push(v);
    } else if ((f === 1 || f === 2) && w === 2) {
      if (p >= end) break;
      const lb0 = buf[p++], len = lb0 < 0x80 ? lb0 : readVarintSlow(buf, p, end, lb0);
      if (len < 0) break;
      if (lb0 >= 0x80) p = _vp;
      if (p + len > end) break;
      const se = p + len;
      if (f === 1) parseInnerMetaInto(buf as FastBuf, p, se, meta);
      else {
        while (p < se) {
          const vb0 = buf[p++], v = vb0 < 0x80 ? vb0 : readVarintSlow(buf, p, se, vb0);
          if (v < 0) break;
          if (vb0 >= 0x80) p = _vp;
          stepIndices.push(v);
        }
      }
      p = se;
    } else p = skipWirePos(buf, p, end, w);
  }
  return { stepIndices, meta };
}

export function getConversationDbSig(dbPath: string, hasWalHint?: boolean): string {
  try {
    const st = fs.statSync(dbPath);
    let sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
    if (hasWalHint !== false) { try { const wst = fs.statSync(`${dbPath}-wal`); sig += `|${wst.size}:${Math.trunc(wst.mtimeMs)}`; } catch {} }
    return sig;
  } catch { return ''; }
}

export function readConversationStepMeta(dbPath: string): Map<number, ConversationStepMeta> {
  const result = new Map<number, ConversationStepMeta>();
  const sqlite = loadSqlite();
  if (!sqlite?.DatabaseSync || !fs.existsSync(dbPath)) return result;
  let db: any = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 200'); } catch {}
    for (const row of db.prepare('SELECT data FROM gen_metadata').all() as Array<{ data?: Uint8Array | Buffer }>) {
      if (!row?.data) continue;
      const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength);
      const { stepIndices, meta } = parseGenMetadataBlob(buf);
      for (const idx of stepIndices) { const prev = result.get(idx); result.set(idx, prev ? { ...prev, ...meta } : meta); }
    }
  } catch {} finally { try { db?.close(); } catch {} }
  return result;
}
