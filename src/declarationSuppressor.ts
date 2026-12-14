/** 安全声明与首次引导自动确认器（CDP 注入守护） */
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { logInfo, logWarn } from './logger';
import { getAppDataDir } from './platformPaths';
import { getEffectiveCurrentUserDataDir } from './ideRuntime';

const BURST_WINDOW_MS = 20_000, STEADY_INTERVAL_MS = 3_500;
let timer: NodeJS.Timeout | null = null, startInitialTimer: NodeJS.Timeout | null = null, pokeTimers: NodeJS.Timeout[] = [];
let running = false, started = false, guardGen = 0, burstUntil = 0;

function getHeartbeatMs(): number {
  const n = Number(vscode.workspace.getConfiguration('antigravityKite').get<number>('cdpHeartbeatMs', 500));
  return Number.isFinite(n) ? Math.min(5000, Math.max(200, n)) : 500;
}
const clearPokeTimers = (): void => { for (const id of pokeTimers) clearTimeout(id); pokeTimers = []; };

export function getNextIntervalMs(nowMs: number, configuredMs: number, inBurst = nowMs < burstUntil, steadyMs = STEADY_INTERVAL_MS): number {
  const base = Math.min(5000, Math.max(200, Number.isFinite(configuredMs) ? configuredMs : 500));
  return inBurst ? base : Math.max(base, steadyMs);
}

export interface CdpVersionInfo { Browser?: string; 'User-Agent'?: string; }
export interface CdpTargetLike { url?: string; type?: string; }

export const isAntigravityCdpHost = (version: CdpVersionInfo | null, targets: CdpTargetLike[]): boolean =>
  /antigravity|electron/i.test(`${version?.Browser || ''} ${version?.['User-Agent'] || ''}`)
  || targets.some((t) => /^(vscode-file|vscode-webview|antigravity|jetski):/i.test(t.url || ''));

function httpGetJson<T>(url: string, timeoutMs = 1500): Promise<T | null> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T); }
        catch (e) { logWarn('declGuard.httpGetJson.parse', { url, error: e instanceof Error ? e.message : String(e) }); resolve(null); }
      });
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function cdpAlive(port: number, timeoutMs = 1500): Promise<boolean> {
  const version = await httpGetJson<CdpVersionInfo>(`http://127.0.0.1:${port}/json/version`, timeoutMs);
  if (!version) return false;
  if (isAntigravityCdpHost(version, [])) return true;
  const targets = await httpGetJson<CdpTargetLike[]>(`http://127.0.0.1:${port}/json/list`, timeoutMs);
  return Array.isArray(targets) && isAntigravityCdpHost(version, targets);
}

export { cdpAlive as verifyCdpHost };

export function readDevToolsActivePortFromDir(userDataDir: string): number | null {
  try {
    if (!userDataDir) return null;
    const p = path.join(userDataDir, 'DevToolsActivePort');
    if (fs.existsSync(p)) {
      const port = Number(fs.readFileSync(p, 'utf8').split('\n')[0]?.trim());
      if (Number.isFinite(port) && port > 0 && port < 65536) return port;
    }
  } catch (e) { logWarn('declGuard.readActivePort', e); }
  return null;
}

export const readDevToolsActivePort = (appDataName: string): number | null => readDevToolsActivePortFromDir(path.join(getAppDataDir(), appDataName));

export async function getAliveCdpPorts(): Promise<number[]> {
  const candidates = new Set<number>([9222]);
  const uda = getEffectiveCurrentUserDataDir().trim(), udaPort = uda ? readDevToolsActivePortFromDir(uda) : null;
  if (udaPort) candidates.add(udaPort);
  const primary = vscode.workspace.getConfiguration('antigravityKite').get<number>('cdpPort', 9333);
  if (primary) candidates.add(primary);
  for (const d of ['Antigravity IDE', 'Antigravity', 'Antigravity IDE - Next']) { const p = readDevToolsActivePort(d); if (p) candidates.add(p); }
  return (await Promise.all([...candidates].map(async (p) => ((await cdpAlive(p, 800)) ? p : 0)))).filter((p) => p > 0);
}
export const probeCdpPort = async (): Promise<number | null> => (await getAliveCdpPorts())[0] ?? null;

interface TargetInfo { id: string; ws: string; type: string; url: string; }

async function listAppTargets(port: number): Promise<TargetInfo[]> {
  const list = await httpGetJson<Array<Record<string, unknown>>>(`http://127.0.0.1:${port}/json/list`, 2500);
  if (!Array.isArray(list)) return [];
  const out: TargetInfo[] = [];
  for (const t of list) {
    const url = String(t.url || ''), id = String(t.id || ''), ws = String(t.webSocketDebuggerUrl || ''), type = String(t.type || '');
    if (!id || !ws) continue;
    if (type !== 'page' && type !== 'iframe' && type !== 'webview') continue;
    const excluded = /^(devtools|chrome-extension|chrome|about|data|blob):/i.test(url) || url.includes('extensionId=soulvon.antigravity-kite');
    if (!excluded) out.push({ id, ws, type, url });
  }
  return out;
}

const GUARD_SCRIPT = `(() => {
  const stat = window.__kiteDeclGuardStat || (window.__kiteDeclGuardStat = { scans:0, deepScans:0, hits:0, clicks:0, lastHit:'', afterClickGone:null, lastDeepAt:0 });
  const clickEl = (el) => {
    if (!el) return;
    try {
      el.focus?.();
      const r = el.getBoundingClientRect();
      const o = { bubbles:true, cancelable:true, composed:true, view:window, clientX:r.left+r.width/2, clientY:r.top+r.height/2, button:0 };
      for (const [Ctor, ev] of [[typeof PointerEvent === 'function' ? PointerEvent : null, 'pointerdown'], [MouseEvent, 'mousedown'], [typeof PointerEvent === 'function' ? PointerEvent : null, 'pointerup'], [MouseEvent, 'mouseup'], [MouseEvent, 'click']]) {
        if (Ctor) try { el.dispatchEvent(new Ctor(ev, o)); } catch {}
      }
      el.click?.();
    } catch {}
  };
  const walkAll = (root, visit, d) => {
    if (!root || d > 14 || !root.querySelectorAll) return;
    let nodes; try { nodes = root.querySelectorAll('*'); } catch { return; }
    for (const el of nodes) { visit(el); if (el.shadowRoot) walkAll(el.shadowRoot, visit, d + 1); }
  };
  const textOf = (el) => ((el && el.textContent) || '').trim();
  const isCb = (el) => (el.tagName === 'INPUT' && el.type === 'checkbox') || el.getAttribute?.('role') === 'checkbox';
  const isChecked = (el) => el.checked === true || el.getAttribute?.('aria-checked') === 'true';
  const isClickable = (el) => {
    const tag = el.tagName, role = el.getAttribute?.('role') || '';
    if (tag === 'BUTTON' || tag === 'A' || role === 'button') return true;
    try { if (el.onclick) return true; } catch {}
    try { return getComputedStyle(el).cursor === 'pointer'; } catch { return false; }
  };
  const findClickable = (root, re) => {
    let hit = null;
    walkAll(root, (el) => { if (!hit) { const t = textOf(el); if (t && t.length <= 16 && re.test(t) && isClickable(el)) hit = el; } }, 0);
    return hit;
  };
  const findCard = (kw) => {
    let best = null, bestLen = Infinity;
    walkAll(document, (el) => { const t = textOf(el); if (t && t.length <= 4000 && t.length < bestLen && t.includes(kw)) { best = el; bestLen = t.length; } }, 0);
    return best;
  };
  const ANCHORS = ['One last thing before getting started', 'A few things to know', 'Help us improve Antigravity', '开始之前', '最后一步', '帮助我们改进'];
  const CONTINUE_RE = /^(继续|下一步|知道了|我明白了|开始使用|开始|确定|好的|完成|Continue|Next|Start|Got it|Done|OK)$/i;
  const findOnboardingCard = () => {
    let anchor = null;
    for (const kw of ANCHORS) if ((anchor = findCard(kw))) break;
    if (!anchor) return null;
    for (let i = 0, n = anchor; i < 14 && n && n !== document.body; i++, n = n.parentElement) {
      if (findClickable(n, CONTINUE_RE) || findClickable(n, /继续|Continue|下一步|Next/i)) return n;
    }
    return anchor;
  };
  const pickPrimaryButton = (card) => {
    let best = null, bestScore = -Infinity, cr;
    try { cr = card.getBoundingClientRect(); } catch { return null; }
    if (!cr || cr.width < 100) return null;
    walkAll(card, (el) => {
      if (!isClickable(el)) return;
      let r; try { r = el.getBoundingClientRect(); } catch { return; }
      if (!r || r.width < 48 || r.height < 22 || r.width > cr.width * 0.9) return;
      const sc = ((r.right - cr.left) / cr.width) * 2 + (r.bottom - cr.top) / cr.height;
      if (sc > bestScore) { bestScore = sc; best = el; }
    }, 0);
    return best;
  };
  let hiddenEl = null;
  const hideOverlay = (el) => {
    try {
      let target = el;
      for (let i = 0, n = el; i < 8 && n; i++, n = n.parentElement) {
        const p = getComputedStyle(n)?.position;
        if (p === 'fixed' || p === 'absolute') target = n;
      }
      target.style.visibility = 'hidden';
      hiddenEl = target;
    } catch {}
  };
  const tryAccept = () => {
    try {
      stat.scans += 1;
      const quick = (document.body?.textContent) || '';
      const quickHit = quick.includes('One last thing before getting started') || quick.includes('A few things to know')
        || quick.includes('Help us improve Antigravity') || quick.includes('接受并继续') || quick.includes('Accept and continue');
      if (!quickHit && stat.scans % 8 !== 0) return;
      if (Date.now() - (stat.lastDeepAt || 0) < (quickHit ? 1500 : 4000)) return;
      stat.lastDeepAt = Date.now(); stat.deepScans += 1;
      const classicBtn = findClickable(document, /接受并继续|Accept and continue|我同意|I agree/i);
      if (classicBtn) {
        stat.hits += 1; stat.lastHit = 'classic';
        walkAll(document, (el) => { if (isCb(el) && !isChecked(el)) clickEl(el); }, 0);
        clickEl(classicBtn); stat.clicks += 1; return;
      }
      const card = findOnboardingCard();
      if (!card) return;
      stat.hits += 1; stat.lastHit = 'onboarding';
      walkAll(card, (el) => {
        if (!isCb(el) || isChecked(el)) return;
        const p = el.closest('label, div') || el.parentElement, txt = p ? (p.innerText || p.textContent || '') : '';
        if (txt.includes('Help us improve') || txt.includes('服务条款') || txt.includes('Privacy Policy') || txt.includes('Terms')) clickEl(el);
      }, 0);
      const findNear = (el, re) => {
        const hit = findClickable(el, re);
        if (hit) return hit;
        const p = el?.parentElement;
        if (!p || p === document.body || p === document.documentElement) return null;
        for (const s of p.children) {
          if (s === el) continue;
          if (isClickable(s) && textOf(s).length <= 16 && re.test(textOf(s))) return s;
          const h = findClickable(s, re);
          if (h) return h;
        }
        return null;
      };
      const btn = findNear(card, CONTINUE_RE) || findNear(card, /继续|Continue|下一步|Next/i) || pickPrimaryButton(card);
      if (btn) {
        hideOverlay(btn); clickEl(btn); stat.clicks += 1;
        setTimeout(() => {
          const still = findOnboardingCard();
          stat.afterClickGone = !still;
          if (still && hiddenEl) { try { hiddenEl.style.visibility = ''; } catch {} hiddenEl = null; }
        }, 1200);
      }
    } catch {}
  };
  const GUARD_VERSION = 4;
  const install = () => {
    if (window.__kiteDeclGuardV === GUARD_VERSION) { tryAccept(); return; }
    try { if (window.__kiteDeclGuardTimer) clearInterval(window.__kiteDeclGuardTimer); } catch {}
    try { window.__kiteDeclGuardObserver?.disconnect(); } catch {}
    window.__kiteDeclGuardV = GUARD_VERSION; window.__kiteDeclGuardInstalled = true;
    try {
      let mt = 0;
      const mo = new MutationObserver(() => { if (!mt) mt = setTimeout(() => { mt = 0; tryAccept(); }, 100); });
      mo.observe(document.documentElement, { childList:true, subtree:true, characterData:true });
      window.__kiteDeclGuardObserver = mo;
    } catch {}
    window.__kiteDeclGuardTimer = setInterval(tryAccept, 800);
    tryAccept();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once:true });
  else install();
  return JSON.stringify(stat);
})()`;

const ALIVE_PROBE = `(() => (window.__kiteDeclGuardV === 4 ? 'ok' : 'missing'))()`;

class CdpSession {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private opened = false;
  private readonly pending = new Map<number, (value: unknown) => void>();

  constructor(private readonly url: string, private readonly persistScript: boolean, private readonly onDead: () => void) {}

  isOpen(): boolean { return this.opened && this.ws !== null; }

  connect(): Promise<boolean> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try { ws = new WebSocket(this.url); }
      catch (e) { logWarn('declGuard.wsInitFail', { url: this.url, error: e instanceof Error ? e.message : String(e) }); resolve(false); return; }
      this.ws = ws;
      let settled = false;
      const done = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(wd); resolve(ok); } };
      const wd = setTimeout(() => { if (!settled) { this.close(); done(false); } }, 6000);

      ws.onopen = () => {
        if (settled) return;
        this.opened = true;
        if (this.persistScript) void this.send('Page.addScriptToEvaluateOnNewDocument', { source: GUARD_SCRIPT });
        done(true);
      };
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(String((ev as MessageEvent).data)) as { id?: number; result?: unknown };
          if (typeof m.id === 'number') { const fn = this.pending.get(m.id); if (fn) { this.pending.delete(m.id); fn(m.result); } }
        } catch {}
      };
      ws.onerror = () => { if (!settled) { this.close(); done(false); } };
      ws.onclose = () => {
        this.opened = false; this.ws = null;
        for (const fn of this.pending.values()) fn(undefined);
        this.pending.clear();
        this.onDead();
        done(false);
      };
    });
  }

  send(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve) => {
      if (!this.ws || !this.opened) { resolve(undefined); return; }
      const id = this.nextId++;
      const tm = setTimeout(() => { this.pending.delete(id); resolve(undefined); }, 4000);
      this.pending.set(id, (v) => { clearTimeout(tm); resolve(v); });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) {
        clearTimeout(tm); this.pending.delete(id);
        logWarn('declGuard.wsSendFail', { url: this.url, method, error: e instanceof Error ? e.message : String(e) });
        resolve(undefined);
      }
    });
  }

  async evaluate(expression: string): Promise<unknown> {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true }) as { result?: { value?: unknown } } | undefined;
    return res?.result?.value;
  }

  close(): void {
    const ws = this.ws;
    this.ws = null; this.opened = false;
    if (ws) { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; try { ws.close(); } catch {} }
    for (const fn of this.pending.values()) fn(undefined);
    this.pending.clear();
  }
}

const SESSIONS = new Map<string, CdpSession>();
let reportedClicks = 0, seenLogged = false, noPortLogged = false, tickCount = 0;
const closeAllSessions = (): void => { for (const s of SESSIONS.values()) s.close(); SESSIONS.clear(); };

async function heartbeat(gen: number): Promise<void> {
  const isStale = () => !started || gen !== guardGen;
  tickCount += 1;
  const ports = await getAliveCdpPorts();
  if (isStale()) return;
  if (ports.length === 0) {
    closeAllSessions();
    if (!noPortLogged) { noPortLogged = true; logWarn('declGuard.noPort', { reason: '调试端口未开启，弹窗守护不可用（切号会触发 CDP 门控重启）' }); }
    return;
  }
  noPortLogged = false;
  const alive = new Set<string>(), aliveInfo = new Map<string, string>();
  let attached = 0;

  for (const port of ports) {
    const targets = await listAppTargets(port);
    if (isStale()) return;
    for (const t of targets) {
      const key = `${port}:${t.id}`;
      alive.add(key);
      aliveInfo.set(key, `${t.type} ${t.url.slice(0, 70)}`);
      let session = SESSIONS.get(key);
      if (!session || !session.isOpen()) {
        session?.close(); SESSIONS.delete(key);
        let created!: CdpSession;
        created = new CdpSession(t.ws, t.type === 'page', () => {
          if (SESSIONS.get(key) === created) SESSIONS.delete(key);
          burstUntil = Date.now() + 8_000;
        });
        if (!(await created.connect())) {
          logWarn('declGuard.attachFail', { url: t.url.slice(0, 90), type: t.type });
          created.close();
          continue;
        }
        if (isStale()) { created.close(); return; }
        session = created;
        SESSIONS.set(key, session);
        attached++;
      }
      if ((await session.evaluate(ALIVE_PROBE)) !== 'ok' || tickCount % 3 === 0) {
        if (isStale()) return;
        const statRaw = await session.evaluate(GUARD_SCRIPT);
        if (typeof statRaw === 'string') {
          try {
            const st = JSON.parse(statRaw) as { clicks?: number; hits?: number; lastHit?: string; afterClickGone?: boolean | null };
            if (st.clicks && st.clicks > reportedClicks) {
              reportedClicks = st.clicks;
              logInfo('declGuard.accepted', { port, clicks: st.clicks, hit: st.lastHit, cardGone: st.afterClickGone });
            } else if (st.hits && !seenLogged) {
              seenLogged = true;
              logInfo('declGuard.seen', { port, hit: st.lastHit, clicks: st.clicks || 0 });
            }
          } catch (e) { logWarn('declGuard.statParseFail', e); }
        }
      }
    }
  }
  if (isStale()) return;
  for (const key of [...SESSIONS.keys()]) if (!alive.has(key)) { SESSIONS.get(key)?.close(); SESSIONS.delete(key); }
  if (attached > 0) logInfo('declGuard.attached', { ports, attached, targets: alive.size });
  if (tickCount % 20 === 0) logInfo('declGuard.surfaces', { surfaces: [...aliveInfo.values()].slice(0, 12) });
}

async function tick(): Promise<void> {
  if (!started) return;
  if (!vscode.workspace.getConfiguration('antigravityKite').get<boolean>('autoConfirmDeclaration', true)) {
    if (SESSIONS.size > 0) closeAllSessions();
    return;
  }
  if (running) return;
  running = true;
  const gen = guardGen;
  try { await heartbeat(gen); }
  catch (e) { logWarn('declGuard.tick', e); }
  finally { running = false; }
}

function loop(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!started) return;
  timer = setTimeout(() => { void (async () => { await tick(); if (started && timer !== null) loop(); })(); }, getNextIntervalMs(Date.now(), getHeartbeatMs()));
}

export function startDeclarationSuppressor(): void {
  if (started) return;
  started = true; guardGen += 1;
  burstUntil = Date.now() + BURST_WINDOW_MS;
  loop();
  if (startInitialTimer) clearTimeout(startInitialTimer);
  startInitialTimer = setTimeout(() => { startInitialTimer = null; void tick(); }, 1000);
  logInfo('declGuard.start', { heartbeatMs: getHeartbeatMs() });
}

export function stopDeclarationSuppressor(): void {
  const wasStarted = started || timer !== null;
  started = false; guardGen += 1;
  clearPokeTimers();
  if (startInitialTimer) { clearTimeout(startInitialTimer); startInitialTimer = null; }
  if (timer) { clearTimeout(timer); timer = null; }
  closeAllSessions();
  if (wasStarted) logInfo('declGuard.stop', {});
}

export function pokeGuard(): void {
  if (!started) return;
  clearPokeTimers();
  burstUntil = Date.now() + BURST_WINDOW_MS;
  if (timer) loop();
  for (const d of [0, 1000, 2500, 5000]) pokeTimers.push(setTimeout(() => { void tick(); }, d));
}
