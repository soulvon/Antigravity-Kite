#!/usr/bin/env node
/**
 * 配额刷新与本机 LS 读取门控（devloop 红线 4：先写能在旧代码上失败的检查）
 *
 * 校验项：
 *   Q1 精简状态检测路径，移除独立推理请求探测入口
 *   Q2 精简后台刷新模式（quotaRefreshScope 仅保留 active / manual，历史 all 自动归一化为 active）
 *   Q3 隔离沙箱实测本机官方 LS RPC 配额读取与账号一致性校验（127.0.0.1 直连，邮箱不匹配返回 null）
 *   Q4 隔离沙箱实测 QuotaOrchestrator：
 *      - active 默认模式后台仅通过本机官方 LS 读取当前活跃账号；本机 LS 暂不可用时跳过本轮
 *      - manual 模式停用后台定时与自动首刷
 *      - 手动刷新全部时，当前号优先走本机 LS、其余可用号串行错峰刷新
 *      - 窗口失焦满 30 分钟自动挂机休眠，重新聚焦自动补刷过期目标
 *   Q5 本地 resetTime 到期回血折算（resolveEffectiveUsage + getUsage 同源输出，不污染底层快照）
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let passed = 0;
let failed = 0;
function gate(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}${detail ? ' | ' + detail : ''}`);
  } else {
    failed++;
    console.error(`  FAIL  ${name}${detail ? ' <- ' + detail : ''}`);
  }
}

console.log('=== 配额刷新与本机 LS 读取门控 ===\n');

const pkg = JSON.parse(read('package.json'));
const usageSvcSrc = read('src/usageService.ts');
const orchestratorSrc = read('src/quotaOrchestrator.ts');
const sidebarHtml = read('resources/webview/sidebar.html');
const sidebarJs = read('resources/webview/sidebar.js');
const sidebarProvSrc = read('src/sidebarProvider.ts');
const statusBarSrc = read('src/statusBar.ts');
const extSrc = read('src/extension.ts');

// ── Q1 精简状态检测与命令入口 ──
const srcFiles = fs.readdirSync(path.join(root, 'src')).filter((f) => f.endsWith('.ts'));
const removedSymbols = ['probeGenerateContent', 'kite-health-', 'v1internal:generateContent', 'checkAccountHealth', 'probeAllHealth', 'probeOneHealth'];
const residualHits = [];
for (const f of srcFiles) {
  const txt = read(path.join('src', f));
  for (const tok of removedSymbols) {
    if (txt.includes(tok)) residualHits.push(`${f}:${tok}`);
  }
}
gate(
  'Q1.1 src/ 全目录已清理废弃的独立状态探测逻辑',
  residualHits.length === 0,
  residualHits.join(', '),
);

const cmds = (pkg.contributes?.commands || []).map((c) => c.command);
const noHealthRecheckEntry = !cmds.includes('antigravityKite.healthRecheck')
  && !extSrc.includes('antigravityKite.healthRecheck')
  && !statusBarSrc.includes('recheckHealth')
  && !sidebarProvSrc.includes("case 'checkHealth'")
  && !sidebarJs.includes("type: 'checkHealth'");
gate(
  'Q1.2 命令、底栏 QuickPick 与侧栏 Webview 均已移除废弃状态复检入口',
  noHealthRecheckEntry,
);

const noLegacyVersionSplit = !usageSvcSrc.includes("'1.20.5'") && !usageSvcSrc.includes('"1.20.5"');
gate('Q1.3 usageService 移除过时 1.20.5 版本号硬编码', noLegacyVersionSplit);

// ── Q2 彻底移除后台全池轮询（仅保留 active / manual） ──
const scopeProp = pkg.contributes?.configuration?.properties?.['antigravityKite.quotaRefreshScope'];
gate(
  'Q2.1 package.json quotaRefreshScope 仅声明 active / manual（默认 active，移除 all）',
  Boolean(scopeProp)
    && scopeProp.default === 'active'
    && JSON.stringify(scopeProp.enum) === JSON.stringify(['active', 'manual']),
  JSON.stringify(scopeProp || null),
);

const noBgAllPolling = !orchestratorSrc.includes('refreshAllBackground')
  && !sidebarHtml.includes('value="all"')
  && sidebarHtml.includes('id="setQuotaScope"')
  && sidebarJs.includes('setQuotaScope')
  && /setQuotaRefresh[\s\S]{0,200}disabled/.test(sidebarJs)
  && sidebarProvSrc.includes('quotaRefreshScope')
  && extSrc.includes('antigravityKite.quotaRefreshScope');
gate('Q2.2 移除 refreshAllBackground 与 UI all 选项，侧栏/宿主设置闭环完整', noBgAllPolling);

const noImportAutoStorm = !/importFrom(?:CockpitTools|AntigravityManager|JsonFile)[\s\S]{0,450}_refreshAllUsage/.test(sidebarProvSrc);
gate('Q2.3 批量导入账号后不再自动触发全池云端刷新风暴', noImportAutoStorm);

// ── Q3, Q4 & Q5 隔离沙箱运行态验证 ──
const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-quota-poll-'));
const runnerPath = path.join(sandboxDir, 'runner.cjs');
const runnerCode = `
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const root = ${JSON.stringify(root)};
let currentScope = 'active';
let currentMinutes = 15;
let windowFocused = true;
const windowListeners = [];

const vscodeStub = {
  env: { language: 'zh-CN', appRoot: '' },
  ConfigurationTarget: { Global: 1 },
  workspace: {
    getConfiguration: () => ({
      get: (k, d) => {
        if (k === 'quotaRefreshScope') return currentScope;
        if (k === 'quotaRefreshMinutes') return currentMinutes;
        return d;
      },
    }),
  },
  window: {
    get state() { return { focused: windowFocused }; },
    onDidChangeWindowState: (fn) => {
      windowListeners.push(fn);
      return { dispose() { const i = windowListeners.indexOf(fn); if (i >= 0) windowListeners.splice(i, 1); } };
    },
  },
  commands: { registerCommand: () => ({ dispose() {} }) },
};

const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const accountStore = require(path.join(root, 'out', 'accountStore.js'));
const usageService = require(path.join(root, 'out', 'usageService.js'));
const statusBarMod = require(path.join(root, 'out', 'statusBar.js'));
const qoMod = require(path.join(root, 'out', 'quotaOrchestrator.js'));

assert.equal(typeof qoMod.normalizeRefreshScope, 'function', '缺少 normalizeRefreshScope 导出');
assert.equal(typeof qoMod.resolveEffectiveUsage, 'function', '缺少 resolveEffectiveUsage 导出');
assert.equal(typeof usageService.fetchUsageFromLocalLs, 'function', '缺少 fetchUsageFromLocalLs 导出');

// 校验 normalizeRefreshScope：历史 all 与非法值均收口回 active
assert.equal(qoMod.normalizeRefreshScope('active'), 'active');
assert.equal(qoMod.normalizeRefreshScope('manual'), 'manual');
assert.equal(qoMod.normalizeRefreshScope('all'), 'active', '历史 all 必须归一化为 active');
assert.equal(qoMod.normalizeRefreshScope('invalid'), 'active');
assert.equal(qoMod.normalizeRefreshScope(undefined), 'active');

// 校验 resolveEffectiveUsage：已过 resetTime 窗口本地回血至 100%，不篡改原对象
const now = Date.parse('2026-11-26T12:00:00Z');
const rawSnap = {
  minRemainingPercent: 0,
  updatedAt: now - 6 * 3600_000,
  tierId: 'PRO',
  models: [
    { label: 'Claude 5h', modelId: 'claude:5h', remainingPercent: 0, resetTime: '2026-11-26T10:00:00Z' },
    { label: 'Claude 周额度', modelId: 'claude:weekly', remainingPercent: 65, resetTime: '2026-11-29T10:00:00Z' },
  ],
};
const effPart = qoMod.resolveEffectiveUsage(rawSnap, now);
assert.equal(effPart.models[0].remainingPercent, 100);
assert.equal(effPart.models[1].remainingPercent, 65);
assert.equal(effPart.minRemainingPercent, 65);
assert.equal(rawSnap.models[0].remainingPercent, 0);

(async () => {
  // Q3: fetchUsageFromLocalLs 实测（邮箱匹配返回真数据，邮箱不匹配 Fail-Closed 返回 null）
  const mockHub = { fileName: 'hub_32794.json', pid: process.pid, httpPort: 32794, csrfToken: 'tok', lsVersion: '2.35.2', mtimeMs: Date.now() };
  const rpcLog = [];
  const fakeDeps = {
    discoverHubs: () => [mockHub],
    rpcPost: async (_hub, method) => {
      rpcLog.push(method);
      if (method === 'GetUserStatus') {
        return {
          userStatus: {
            email: 'cur@example.com',
            userTier: {
              id: 'g1-ultra-tier',
              name: 'Google AI Ultra',
              availableCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: '120' }],
            },
          },
        };
      }
      if (method === 'RetrieveUserQuotaSummary') {
        return {
          response: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { bucketId: 'gemini-5h', remainingFraction: 0.92, resetTime: '2026-11-27T18:00:00Z' },
                  { bucketId: 'gemini-weekly', remainingFraction: 0.85, resetTime: '2026-12-03T14:00:00Z' },
                ],
              },
              {
                displayName: 'Claude and GPT models',
                buckets: [
                  { bucketId: '3p-5h', remainingFraction: 1 },
                ],
              },
            ],
          },
        };
      }
      throw new Error('Unexpected RPC: ' + method);
    },
  };

  const localHit = await usageService.fetchUsageFromLocalLs('cur@example.com', fakeDeps);
  assert.ok(localHit, '本地 LS 匹配当前账号时应返回有效配额快照');
  assert.equal(localHit.tierId, 'Google AI Ultra');
  assert.equal(localHit.availableAICredits, 120);
  assert.equal(localHit.minRemainingPercent, 85);
  assert.equal(localHit.models.length, 3);
  assert.deepEqual(rpcLog, ['GetUserStatus', 'RetrieveUserQuotaSummary']);

  const localMiss = await usageService.fetchUsageFromLocalLs('standby1@example.com', fakeDeps);
  assert.equal(localMiss, null, '本地 LS 登录邮箱与目标不一致时必须 Fail-Closed 返回 null 防串号');

  // Q4: QuotaOrchestrator 全链路验证
  const sharedDir = process.env.KITE_SHARED_DIR;
  const storeMap = new Map([['currentEmail', 'cur@example.com']]);
  const mockCtx = {
    globalStorageUri: { fsPath: path.join(sharedDir, 'gs') },
    globalState: {
      get: (k, d) => (storeMap.has(k) ? storeMap.get(k) : d),
      update: async (k, v) => { if (v === undefined) storeMap.delete(k); else storeMap.set(k, v); },
    },
  };

  accountStore.init(mockCtx);
  accountStore.upsertBatch([
    { email: 'cur@example.com', accessToken: 'ya29.cur', refreshToken: '1//cur', projectId: 'p-cur' },
    { email: 'standby1@example.com', accessToken: 'ya29.s1', refreshToken: '1//s1', projectId: 'p-s1' },
    { email: 'banned@example.com', accessToken: 'ya29.ban', refreshToken: '1//ban', health: { status: 'banned', checkedAt: new Date().toISOString() } },
  ], { overwriteTokens: true });

  const cloudCalls = [];
  const localLsCalls = [];
  let localLsAvailable = true;

  usageService.fetchUsage = async (acc) => {
    cloudCalls.push(acc.email);
    return {
      minRemainingPercent: 80,
      updatedAt: Date.now(),
      tierId: 'PRO',
      models: [{ label: 'Claude 5h', modelId: 'claude:5h', remainingPercent: 80 }],
    };
  };
  usageService.fetchUsageFromLocalLs = async (email) => {
    localLsCalls.push(email);
    if (!localLsAvailable || email !== storeMap.get('currentEmail')) return null;
    return {
      minRemainingPercent: 95,
      updatedAt: Date.now(),
      tierId: 'Google AI Ultra',
      models: [{ label: 'Gemini 5h', modelId: 'gemini:5h', remainingPercent: 95 }],
    };
  };

  const mockTracker = { recordRefresh() {}, recordUsage() {} };
  const recordedDelays = [];
  const orchestrator = new qoMod.QuotaOrchestrator(mockCtx, mockTracker, {}, {
    sleepFn: async (ms) => { recordedDelays.push(ms); },
  });

  // 1) active 模式后台周期：只走本地 LS 读当前号，云端 OAuth 0 请求
  currentScope = 'active';
  await orchestrator.refreshBackgroundCycle();
  assert.deepEqual(localLsCalls, ['cur@example.com'], 'active 后台周期必须走本地 LS 读当前号');
  assert.equal(cloudCalls.length, 0, 'active 后台周期命中本地 LS 时外网云端必须零请求');

  // 2) 本地 LS 暂不可用时，active 后台周期必须安全跳过，严禁偷偷回退外网直连
  localLsCalls.length = 0;
  cloudCalls.length = 0;
  localLsAvailable = false;
  await orchestrator.refreshBackgroundCycle();
  assert.deepEqual(localLsCalls, ['cur@example.com']);
  assert.equal(cloudCalls.length, 0, '本地 LS 不可用时后台自动周期不得回退外网直连 cloudcode-pa');

  // 3) manual 模式：后台零请求；手动全池刷新时当前号走本地 LS、备用号串行错峰、自动跳过 banned 号
  localLsCalls.length = 0;
  cloudCalls.length = 0;
  recordedDelays.length = 0;
  localLsAvailable = true;
  currentScope = 'manual';
  orchestrator.applyRefreshInterval();
  await orchestrator.refreshBackgroundCycle();
  assert.equal(localLsCalls.length, 0);
  assert.equal(cloudCalls.length, 0);

  const okCount = await orchestrator.refreshAllInteractive();
  assert.equal(okCount, 2, '手动全池刷新应跳过 banned 号，仅刷新 2 个有效号');
  assert.deepEqual(localLsCalls, ['cur@example.com'], '当前号优先走本地 LS');
  assert.deepEqual(cloudCalls, ['standby1@example.com'], '仅非活跃非封禁备用号走云端，且跳过 banned@example.com');
  assert.ok(recordedDelays.length >= 1 && recordedDelays.every((d) => d >= 1000), '批量刷新备用号必须串行且带 >=1000ms 错峰延迟: ' + JSON.stringify(recordedDelays));

  // 4) 窗口失焦 >30 分钟休眠，聚焦自动补刷（走本地 LS）
  localLsCalls.length = 0;
  cloudCalls.length = 0;
  currentScope = 'active';
  windowFocused = false;
  for (const fn of windowListeners) fn({ focused: false });
  orchestrator._setUnfocusedSinceForTest(Date.now() - 31 * 60 * 1000);
  storeMap.set('currentEmail', 'standby1@example.com');
  orchestrator._usageCache.set('standby1@example.com', {
    minRemainingPercent: 0,
    updatedAt: Date.now() - 20 * 60 * 1000,
    models: [{ label: 'Claude 5h', modelId: 'claude:5h', remainingPercent: 0, resetTime: new Date(Date.now() - 60_000).toISOString() }],
  });

  const effectiveBeforeFetch = orchestrator.getUsage('standby1@example.com');
  assert.equal(effectiveBeforeFetch.minRemainingPercent, 100);
  const sorted = statusBarMod.sortPoolForQuickPick(
    accountStore.getAll(),
    (em) => orchestrator.getUsage(em),
    'cur@example.com',
  );
  assert.equal(sorted[1].email, 'standby1@example.com');

  await orchestrator.refreshBackgroundCycle();
  assert.equal(localLsCalls.length, 0, '失焦超过 30 分钟时后台轮询必须休眠跳过');

  windowFocused = true;
  for (const fn of windowListeners) fn({ focused: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(localLsCalls, ['standby1@example.com'], '重新聚焦后应通过本地 LS 补刷过期当前号');
  assert.equal(cloudCalls.length, 0, '聚焦补刷同样零外网直连');

  // 5) 切号后延迟同步仅走本地 LS（首次未就绪自动重试一次，全程零外网）
  localLsCalls.length = 0;
  cloudCalls.length = 0;
  localLsAvailable = false;
  orchestrator.schedulePostSwitchRefresh('standby1@example.com', 10, 15);
  await new Promise((r) => setTimeout(r, 20));
  localLsAvailable = true;
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(localLsCalls, ['standby1@example.com', 'standby1@example.com'], '切号延迟同步应重试本地 LS');
  assert.equal(cloudCalls.length, 0, '切号延迟同步全程不发外网直连');

  // Q8a: resolveEffectiveUsage 对超过 24h 的陈旧缓存不伪造 100% 已重置
  const staleSnap = {
    minRemainingPercent: 20,
    updatedAt: now - 36 * 3600_000,
    tierId: 'PRO',
    models: [
      { label: 'Gemini 5h', modelId: 'gemini:5h', remainingPercent: 20, resetTime: '2026-11-25T10:00:00Z' },
    ],
  };
  const effStale = qoMod.resolveEffectiveUsage(staleSnap, now);
  assert.equal(effStale.models[0].remainingPercent, 20, '超过 24h 的陈旧缓存不得伪造回血成 100%');
  assert.equal(effStale.minRemainingPercent, 20);

  // Q8b: 单号手动刷新非活跃号传 forceTierRefresh=true 且 await globalState.update 落盘
  storeMap.set('currentEmail', 'cur@example.com');
  let capturedOpts = null;
  let usageCacheSaved = false;
  mockCtx.globalState.update = async (k, v) => {
    await new Promise((r) => setTimeout(r, 15));
    if (k === 'usageCache') usageCacheSaved = true;
    if (v === undefined) storeMap.delete(k);
    else storeMap.set(k, v);
  };
  usageService.fetchUsage = async (_acc, opts) => {
    capturedOpts = opts;
    return {
      minRemainingPercent: 100,
      updatedAt: Date.now(),
      tierId: 'FREE',
      tierCheckedAt: Date.now(),
      models: [{ label: 'Gemini 周额度', modelId: 'gemini:weekly', remainingPercent: 100 }],
    };
  };
  orchestrator._usageCache.set('standby1@example.com', {
    minRemainingPercent: 100,
    updatedAt: Date.now() - 10_000,
    tierId: 'Google AI Ultra',
    tierCheckedAt: Date.now() - 10_000,
    availableAICredits: 500,
    models: [{ label: 'Gemini 周额度', modelId: 'gemini:weekly', remainingPercent: 100 }],
  });
  await orchestrator.refreshOneAccountUsage('standby1@example.com');
  assert.equal(capturedOpts?.forceTierRefresh, true, '单号手动刷新必须传 forceTierRefresh=true');
  assert.equal(usageCacheSaved, true, 'refreshOneAccountUsage 返回前必须 await usageCache 落盘');

  // Q7: fetchUsageFromLocalLs 穿透前 5 个 ECONNREFUSED 僵尸 hub 命中第 6 个存活 hub
  const origLocalLs = require(path.join(root, 'out', 'usageService.js')).fetchUsageFromLocalLs;
  delete require.cache[require.resolve(path.join(root, 'out', 'usageService.js'))];
  const freshUsageSvc = require(path.join(root, 'out', 'usageService.js'));
  const zombieHubs = Array.from({ length: 5 }, (_, idx) => ({
    fileName: 'hub_dead_' + idx + '.json', pid: 90000 + idx, httpPort: 41000 + idx, csrfToken: 'dead', lsVersion: '2.31.0', mtimeMs: Date.now() - idx * 100,
  }));
  const liveHub = { fileName: 'hub_live.json', pid: process.pid, httpPort: 42000, csrfToken: 'live', lsVersion: '2.40.0', mtimeMs: Date.now() - 9999 };
  const lsRes = await freshUsageSvc.fetchUsageFromLocalLs('cur@example.com', {
    discoverHubs: () => [...zombieHubs, liveHub],
    rpcPost: async (hub, method) => {
      if (hub.httpPort < 42000) throw new Error('connect ECONNREFUSED 127.0.0.1:' + hub.httpPort);
      if (method === 'GetUserStatus') return { userStatus: { email: 'cur@example.com', userTier: { id: 'free-tier', name: 'FREE' } } };
      if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 1 }] }] } };
      throw new Error('unexpected ' + method);
    },
  });
  assert.ok(lsRes && lsRes.tierId === 'FREE' && typeof lsRes.tierCheckedAt === 'number', 'fetchUsageFromLocalLs 必须穿透前 5 个死 hub 命中存活 hub 并写 tierCheckedAt');

  // Q6: fetchUsage 档位刷新策略（走 httpClient.httpRequest：强制重拉 / TTL 过期重拉 / TTL 内跳过 / free-tier 不多余查积分）
  assert.equal(typeof freshUsageSvc.TIER_REFRESH_TTL_MS, 'number', '必须导出 TIER_REFRESH_TTL_MS');
  const httpClientMod = require(path.join(root, 'out', 'httpClient.js'));
  let loadCodeAssistCount = 0;
  let prodLoadCodeAssistCount = 0;
  let mockPaidTier = undefined;
  const origHttpReq = httpClientMod.httpRequest;
  httpClientMod.httpRequest = async (url) => {
    const u = String(url);
    if (u.includes('loadCodeAssist')) {
      loadCodeAssistCount++;
      if (u.includes('cloudcode-pa.googleapis.com') && !u.includes('daily-cloudcode-pa')) prodLoadCodeAssistCount++;
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          currentTier: { id: 'free-tier', name: 'Antigravity' },
          ...(mockPaidTier ? { paidTier: mockPaidTier } : {}),
          cloudaicompanionProject: 'aicode-consumers',
        }),
      };
    }
    if (u.includes('retrieveUserQuotaSummary')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 1, resetTime: '2026-12-21T16:59:23Z' }] }] }),
      };
    }
    throw new Error('unexpected httpRequest: ' + u);
  };
  try {
    const testAcc = {
      email: 'tierdrop@example.com',
      accessToken: 'ya29.valid-test',
      refreshToken: '1//rt',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      projectId: 'aicode-consumers',
    };
    // 6a: forceTierRefresh=true 即使有 projectId + existingTierId + fresh tierCheckedAt 也必须重拉并降级为 FREE 且清旧积分
    loadCodeAssistCount = 0; prodLoadCodeAssistCount = 0; mockPaidTier = undefined;
    const sForce = await freshUsageSvc.fetchUsage(testAcc, {
      existingTierId: 'Google AI Ultra',
      existingCredits: 999,
      existingTierCheckedAt: Date.now() - 1000,
      forceTierRefresh: true,
    });
    assert.equal(loadCodeAssistCount, 1, 'forceTierRefresh=true 必须调用 loadCodeAssist');
    assert.equal(sForce.tierId, 'FREE', 'Ultra 掉级后必须更新为 FREE');
    assert.equal(sForce.availableAICredits, undefined, '降为 FREE 后必须清除旧积分');
    assert.ok(typeof sForce.tierCheckedAt === 'number', '应记录 tierCheckedAt');

    // 6b: 非强制刷新但 tierCheckedAt 缺失或超 TTL -> 必须重拉
    loadCodeAssistCount = 0; prodLoadCodeAssistCount = 0;
    const sExpired = await freshUsageSvc.fetchUsage(testAcc, {
      existingTierId: 'Google AI Ultra',
      existingTierCheckedAt: Date.now() - freshUsageSvc.TIER_REFRESH_TTL_MS - 10_000,
      forceTierRefresh: false,
    });
    assert.equal(loadCodeAssistCount, 1, 'tierCheckedAt 超过 TTL 必须重新核对档位');
    assert.equal(sExpired.tierId, 'FREE');

    // 6c: 非强制刷新且 tierCheckedAt 在 TTL 内 -> 跳过 loadCodeAssist 省请求
    loadCodeAssistCount = 0; prodLoadCodeAssistCount = 0;
    const sCached = await freshUsageSvc.fetchUsage(testAcc, {
      existingTierId: 'Google AI Pro',
      existingCredits: 50,
      existingTierCheckedAt: Date.now() - 60_000,
      forceTierRefresh: false,
    });
    assert.equal(loadCodeAssistCount, 0, 'TTL 内批量刷新应跳过 loadCodeAssist 省请求');
    assert.equal(sCached.tierId, 'Google AI Pro');
    assert.equal(sCached.availableAICredits, 50);

    // 6d: paidTier 为 free-tier / Antigravity Starter Quota 时不得多余请求 prod cloudcode-pa 查积分
    loadCodeAssistCount = 0; prodLoadCodeAssistCount = 0;
    mockPaidTier = { id: 'free-tier', name: 'Antigravity Starter Quota' };
    const sStarter = await freshUsageSvc.fetchUsage(testAcc, {
      existingTierId: 'Google AI Ultra',
      existingCredits: 999,
      forceTierRefresh: true,
    });
    assert.equal(loadCodeAssistCount, 1, 'free-tier/Starter 不应发第二次 loadCodeAssist 查积分');
    assert.equal(prodLoadCodeAssistCount, 0, 'free-tier/Starter 不应命中 prod cloudcode-pa');
    assert.equal(sStarter.tierId, 'Antigravity Starter Quota');
    assert.equal(sStarter.availableAICredits, undefined, 'Starter 降级应清除旧积分');
  } finally {
    httpClientMod.httpRequest = origHttpReq;
  }

  // Q10a-c: 真实本地 HTTP 桩验证 gzip 解压、断连 freshConnection 重试与硬超时不挂死
  const http = require('http');
  const zlib = require('zlib');
  let dropCalls = 0;
  let retryHadConnClose = false;
  const localSrv = http.createServer((req, res) => {
    if (req.url === '/gzip') {
      const payload = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, msg: 'hello-gzip' }), 'utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(payload);
      return;
    }
    if (req.url === '/drop-once') {
      dropCalls++;
      if (dropCalls === 1) { req.socket.destroy(); return; }
      retryHadConnClose = String(req.headers.connection || '').toLowerCase() === 'close';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.8 }] }] }));
      return;
    }
    if (req.url === '/hang') {
      // 故意永不回包，验证硬超时不会无限挂起
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => localSrv.listen(0, '127.0.0.1', r));
  const srvPort = localSrv.address().port;
  try {
    // 10a: httpClient 自动解压 gzip
    const gzRes = await httpClientMod.httpRequest('http://127.0.0.1:' + srvPort + '/gzip', {
      method: 'GET', headers: { 'Accept-Encoding': 'gzip, deflate, br' }, timeoutMs: 2000,
    });
    assert.equal(gzRes.status, 200);
    assert.equal(JSON.parse(gzRes.body).msg, 'hello-gzip', 'httpClient 必须自动解压 gzip 响应体');

    // 10b: cloudCodeFetch 对瞬态断连自动带 freshConnection 重试成功
    assert.equal(typeof freshUsageSvc.cloudCodePostForTest, 'function', 'usageService 应导出 cloudCodePostForTest 用于传输层回归');
    const retryBody = await freshUsageSvc.cloudCodePostForTest(
      'http://127.0.0.1:' + srvPort + '/drop-once',
      {},
      'ya29.test',
      {},
      { maxRetries: 2, timeoutMs: 1500, retryDelayMs: 20 },
    );
    assert.equal(dropCalls, 2, '瞬态断连后必须自动重试一次');
    assert.equal(retryHadConnClose, true, '瞬态断连重试必须带 Connection: close');
    assert.ok(Array.isArray(retryBody.groups), '重试后应解析返回 JSON');

    // 10c: 黑洞挂起必须在 timeoutMs 内硬超时 reject
    const tHang = Date.now();
    let hangErr = null;
    try {
      await freshUsageSvc.cloudCodePostForTest(
        'http://127.0.0.1:' + srvPort + '/hang',
        {},
        'ya29.test',
        {},
        { maxRetries: 1, timeoutMs: 250, retryDelayMs: 10 },
      );
    } catch (e) { hangErr = e; }
    const hangElapsed = Date.now() - tHang;
    assert.ok(hangErr, '黑洞挂起必须 reject 而不能成功');
    assert.ok(hangElapsed < 1500, '黑洞挂起必须在硬超时内退出，实际 ' + hangElapsed + 'ms');
  } finally {
    localSrv.closeAllConnections?.();
    await new Promise((r) => localSrv.close(r));
  }

  void origLocalLs;
  orchestrator.dispose();
  accountStore.dispose();
  console.log('POLLING_SANDBOX_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
fs.writeFileSync(runnerPath, runnerCode, 'utf8');

try {
  const out = execFileSync(process.execPath, [runnerPath], {
    env: { ...process.env, KITE_SHARED_DIR: path.join(sandboxDir, 'shared'), KITE_MASTER_KEY_FILE: '' },
    encoding: 'utf8',
  });
  gate('Q3-Q8/Q10 隔离沙箱实测本地 LS 穿透死Hub、档位TTL/强刷/Starter去重、gzip解压与防挂死硬超时', out.includes('POLLING_SANDBOX_OK'), out.trim());
} catch (err) {
  const detail = err?.stderr ? String(err.stderr).trim() : (err instanceof Error ? err.message : String(err));
  gate('Q3-Q8/Q10 隔离沙箱实测本地 LS 穿透死Hub、档位TTL/强刷/Starter去重、gzip解压与防挂死硬超时', false, detail.split(/\r?\n/)[0]);
} finally {
  fs.rmSync(sandboxDir, { recursive: true, force: true });
}

// ── Q9 侧栏重载保留 loadError、单号刷新结果反馈与卡片新鲜度提示 ──
const cssText = read('resources/webview/main.css');
const q9PushKeepsLoadError = /getUsageError\?\.\(a\.email\)\s*\?\?\s*usage\?\.loadError/.test(sidebarProvSrc);
const q9SingleRefreshToast = /_refreshUsage\([\s\S]{0,750}refreshOneFailed/.test(sidebarProvSrc);
const q9FriendlyTierToast = /_refreshUsage\([\s\S]{0,750}displayTierLabel/.test(sidebarProvSrc);
const q9CardFreshnessUi = sidebarJs.includes('quota-sync-note')
  && cssText.includes('.quota-sync-note')
  && cssText.includes('.quota-sync-note.is-stale');
const q9StaleErrShowsAge = /if\s*\(a\._usageError\)[\s\S]{0,220}isStaleUsage\s*\?\s*formatRelativeSync/.test(sidebarJs);
gate(
  'Q9 侧栏重载保留 usage.loadError、单号刷新失败/简明变档提示、带错过期缓存显示天数',
  q9PushKeepsLoadError && q9SingleRefreshToast && q9FriendlyTierToast && q9CardFreshnessUi && q9StaleErrShowsAge,
  `pushLoadErr=${q9PushKeepsLoadError}, singleToast=${q9SingleRefreshToast}, friendlyTier=${q9FriendlyTierToast}, cardFreshness=${q9CardFreshnessUi}, staleErrAge=${q9StaleErrShowsAge}`,
);

// ── Q10d 静态防回归：usageService 弃用裸 fetch、quotaOrchestrator 含全链路日志与并发防重入 ──
const q10NoBareFetch = !/\bawait\s+fetch\s*\(/.test(usageSvcSrc) && usageSvcSrc.includes("from './httpClient'");
const q10StageLogs = orchestratorSrc.includes("'usage.refresh.start'")
  && orchestratorSrc.includes("'usage.refresh.ok'")
  && orchestratorSrc.includes('_inFlightByEmail');
gate(
  'Q10d usageService 全面走 httpClient 硬超时通道（无裸 fetch），编排器带阶段日志与单号防重入',
  q10NoBareFetch && q10StageLogs,
  `noBareFetch=${q10NoBareFetch}, stageLogsAndDedup=${q10StageLogs}`,
);

console.log(`\n配额刷新与本机 LS 读取门控结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
