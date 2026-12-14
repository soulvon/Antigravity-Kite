#!/usr/bin/env node
/**
 * 切号令牌刷新韧性、真实错误透传与禁假成功回归门控
 *
 * 覆盖 2026-12-02 切号失败事故暴露的四类根因缺陷：
 *   R1 httpClient.ts：支持 freshConnection（发送 Connection: close 不碰 options.agent）与 ETIMEDOUT 错误码
 *   R2 googleOAuth.ts：瞬态断连/TLS 重置自动重试（重试切新连接）且 kite.log 落真实原因、零原始 token 泄露
 *   R3 googleOAuth.ts：429/503 瞬态 HTTP 错误自动重试恢复
 *   R4 googleOAuth.ts：400 invalid_grant 永久授权失效快速失败（绝不重试）且精确分类
 *   R5 googleOAuth.ts：主通道全部网络失败时允许独立 fetch 回退；全部耗尽保留真实底层错误文本与重试次数
 *   R6 seamlessSwitcher.ts：prepareSwitchToken 区分 invalid_grant 与网络错误（禁止把授权吊销谎报成代理不可用）
 *   R7 switchOrchestrator / sidebarProvider / logPanelProvider：
 *      - switchAccount 返回结构化 SwitchOutcome（失败不得返 undefined）
 *      - state.vscdb 写失败或 seamlessSwitch 失败必须标 degraded 告警，严禁报绿字「秒切完成」
 *      - 统计面板切号失败必须回传 ok:false 与真实错误，严禁硬编码 ok:true 弹假成功 toast
 *      - 侧栏未打开时的切号 toast 不得静默丢弃；门控挂进 package.json compile 链
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require2 = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
function gate(name, ok, detail = '') {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}${detail ? ' | ' + detail : ''}`);
  } else {
    fail++;
    console.error(`  FAIL  ${name}${detail ? ' <- ' + detail : ''}`);
  }
}

console.log('=== 切号韧性与禁假成功回归门控 ===\n');

const httpClientMod = require2(path.join(root, 'out', 'httpClient.js'));
const googleOAuthMod = require2(path.join(root, 'out', 'googleOAuth.js'));

const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-switch-resilience-'));
const origSharedDir = process.env.KITE_SHARED_DIR;
process.env.KITE_SHARED_DIR = sandboxDir;

function readSandboxLog() {
  const logFile = path.join(sandboxDir, 'kite.log');
  return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
}

function clearSandboxLog() {
  const logFile = path.join(sandboxDir, 'kite.log');
  if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
}

function startLocalServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/token` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
      server.closeAllConnections?.();
    } catch {
      resolve();
    }
  });
}

try {
  // ── R1: httpClient freshConnection 与 ETIMEDOUT 错误码 ──
  const seenConnHeaders = [];
  const srvR1 = await startLocalServer((req, res) => {
    if (req.url === '/slow') {
      // 故意挂起触发超时
      return;
    }
    seenConnHeaders.push(String(req.headers.connection || '').toLowerCase());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    await httpClientMod.httpRequest(srvR1.url, { method: 'GET', freshConnection: true, timeoutMs: 2000 });
    let timeoutCode = '';
    try {
      await httpClientMod.httpRequest(srvR1.url.replace('/token', '/slow'), { method: 'GET', timeoutMs: 120 });
    } catch (err) {
      timeoutCode = err && err.code ? String(err.code) : '';
    }
    gate(
      'R1 httpClient 支持 freshConnection 发送 Connection: close 且超时携带 ETIMEDOUT',
      seenConnHeaders[0] === 'close' && timeoutCode === 'ETIMEDOUT',
      `connection=${seenConnHeaders[0] || 'unset'}, timeoutCode=${timeoutCode || 'missing'}`,
    );
  } finally {
    await closeServer(srvR1.server);
  }

  // ── R2-R5: googleOAuth refreshGoogleAccessTokenDetailed 运行时实测 ──
  const hasDetailed = typeof googleOAuthMod.refreshGoogleAccessTokenDetailed === 'function';
  gate('R2a googleOAuth 导出 refreshGoogleAccessTokenDetailed', hasDetailed, hasDetailed ? 'exported' : '未导出');

  if (hasDetailed) {
    const noSleep = async () => {};

    // R2b: 首次断连（socket.destroy 模拟 TLS/ECONNRESET）→ 重试带 Connection: close 恢复成功 + 日志脱敏留痕
    clearSandboxLog();
    let r2Calls = 0;
    const r2ConnHeaders = [];
    const srvR2 = await startLocalServer((req, res) => {
      r2Calls++;
      r2ConnHeaders.push(String(req.headers.connection || '').toLowerCase());
      if (r2Calls === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'ya29.recovered-after-drop', id_token: 'id.tok.1', expires_in: 3600 }));
    });
    try {
      const secretRt = '1//secret-rt-must-not-leak-r2';
      const r2 = await googleOAuthMod.refreshGoogleAccessTokenDetailed(secretRt, {
        tokenUrl: srvR2.url,
        sleep: noSleep,
        timeoutMs: 2000,
      });
      const logTxt = readSandboxLog();
      const okR2 = r2.ok === true
        && r2.accessToken === 'ya29.recovered-after-drop'
        && r2.attempts === 2
        && r2ConnHeaders[1] === 'close'
        && logTxt.includes('googleOAuth.refresh.retry')
        && !logTxt.includes(secretRt)
        && !logTxt.includes('ya29.recovered-after-drop');
      gate(
        'R2b 瞬态断连自动切新连接重试恢复，且 kite.log 落重试原因且零明文 token 泄露',
        okR2,
        `ok=${r2.ok}, attempts=${r2.attempts}, retryConn=${r2ConnHeaders[1]}, hasRetryLog=${logTxt.includes('googleOAuth.refresh.retry')}`,
      );
    } finally {
      await closeServer(srvR2.server);
    }

    // R3: 503 -> 429 -> 200 自动重试恢复
    let r3Calls = 0;
    const srvR3 = await startLocalServer((_req, res) => {
      r3Calls++;
      if (r3Calls === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error":"temporarily_unavailable"}');
        return;
      }
      if (r3Calls === 2) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end('{"error":"rate_limit_exceeded"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'ya29.after-503-429', expires_in: 3599 }));
    });
    try {
      const r3 = await googleOAuthMod.refreshGoogleAccessTokenDetailed('1//rt-r3', {
        tokenUrl: srvR3.url,
        sleep: noSleep,
        timeoutMs: 2000,
      });
      gate(
        'R3 HTTP 503/429 瞬态错误自动重试至成功',
        r3.ok === true && r3.attempts === 3 && r3.accessToken === 'ya29.after-503-429',
        `ok=${r3.ok}, attempts=${r3.attempts}`,
      );
    } finally {
      await closeServer(srvR3.server);
    }

    // R4: 400 invalid_grant 永久错误禁止重试并精确分类 + 落盘 kite.log
    clearSandboxLog();
    let r4Calls = 0;
    const srvR4 = await startLocalServer((_req, res) => {
      r4Calls++;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: 'invalid_grant',
        error_description: 'Token has been expired or revoked.',
      }));
    });
    try {
      const secretRt4 = '1//secret-rt-must-not-leak-r4';
      const r4 = await googleOAuthMod.refreshGoogleAccessTokenDetailed(secretRt4, {
        tokenUrl: srvR4.url,
        sleep: noSleep,
        timeoutMs: 2000,
      });
      const logTxt4 = readSandboxLog();
      const okR4 = r4.ok === false
        && r4.kind === 'invalid_grant'
        && r4.status === 400
        && r4.oauthError === 'invalid_grant'
        && r4.attempts === 1
        && r4Calls === 1
        && logTxt4.includes('googleOAuth.refresh.fail')
        && logTxt4.includes('invalid_grant')
        && !logTxt4.includes(secretRt4);
      gate(
        'R4 HTTP 400 invalid_grant 立即失败不重试、精确分类且落盘 kite.log（零 token 泄露）',
        okR4,
        `calls=${r4Calls}, kind=${r4.kind}, status=${r4.status}, oauthError=${r4.oauthError}`,
      );
    } finally {
      await closeServer(srvR4.server);
    }

    // R5a: 主通道连续断连时经独立 fetchFn 回退恢复
    let r5aHttpCalls = 0;
    let r5aFetchCalls = 0;
    const srvR5 = await startLocalServer((req) => {
      r5aHttpCalls++;
      req.socket.destroy();
    });
    try {
      const r5a = await googleOAuthMod.refreshGoogleAccessTokenDetailed('1//rt-r5a', {
        tokenUrl: srvR5.url,
        sleep: noSleep,
        timeoutMs: 2000,
        fetchFn: async () => {
          r5aFetchCalls++;
          return {
            status: 200,
            text: async () => JSON.stringify({ access_token: 'ya29.fetch-fallback-ok', expires_in: 3600 }),
          };
        },
      });
      gate(
        'R5a 主通道全部网络失败后通过独立 fetch 传输回退成功恢复',
        r5a.ok === true && r5a.accessToken === 'ya29.fetch-fallback-ok' && r5a.usedFetchFallback === true && r5aFetchCalls === 1,
        `httpCalls=${r5aHttpCalls}, fetchCalls=${r5aFetchCalls}, ok=${r5a.ok}, fallback=${r5a.usedFetchFallback}`,
      );

      // R5b: 主通道与回退全部失败时保留真实错误与重试次数，并落盘 kite.log
      clearSandboxLog();
      const r5b = await googleOAuthMod.refreshGoogleAccessTokenDetailed('1//rt-r5b', {
        tokenUrl: srvR5.url,
        sleep: noSleep,
        timeoutMs: 2000,
        fetchFn: async () => {
          throw new Error('Client network socket disconnected before secure TLS connection was established');
        },
      });
      const logTxt5b = readSandboxLog();
      const okR5b = r5b.ok === false
        && r5b.kind === 'network'
        && r5b.attempts >= 3
        && /socket|hang up|TLS|disconnected|ECONNRESET/i.test(r5b.detail)
        && logTxt5b.includes('googleOAuth.refresh.fail');
      gate(
        'R5b 全部尝试耗尽后保留真实网络错误与尝试次数并记录 kite.log',
        okR5b,
        `kind=${r5b.kind}, attempts=${r5b.attempts}, detail=${r5b.detail}`,
      );
    } finally {
      await closeServer(srvR5.server);
    }
  } else {
    gate('R2b 瞬态断连重试恢复', false, '缺少 refreshGoogleAccessTokenDetailed');
    gate('R3 HTTP 503/429 自动重试', false, '缺少 refreshGoogleAccessTokenDetailed');
    gate('R4 invalid_grant 精确分类', false, '缺少 refreshGoogleAccessTokenDetailed');
    gate('R5a fetch 回退恢复', false, '缺少 refreshGoogleAccessTokenDetailed');
    gate('R5b 网络耗尽错误留痕', false, '缺少 refreshGoogleAccessTokenDetailed');
  }

  // ── R6 & R7: 隔离沙箱子进程实测 prepareSwitchToken & switchAccount ──
  const runnerPath = path.join(sandboxDir, 'switch-runner.cjs');
  const runnerCode = `
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const vscodeStub = {
  env: { language: 'zh-CN', appRoot: '', remoteName: undefined },
  workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
  window: { showOpenDialog: async () => undefined },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
  antigravityUnifiedStateSync: {
    OAuthPreferences: {
      setOAuthTokenInfo: async () => {},
      getOAuthTokenInfo: async () => ({ accessToken: 'ya29.wrong-readback' }),
    },
    pushUpdate: async () => {},
    getUserStatus: async () => 'alice@example.com',
  },
};

const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const root = ${JSON.stringify(root)};
const sharedDir = process.env.KITE_SHARED_DIR;

(async () => {
  const googleOAuth = require(path.join(root, 'out', 'googleOAuth.js'));
  const seamless = require(path.join(root, 'out', 'seamlessSwitcher.js'));
  const accountStore = require(path.join(root, 'out', 'accountStore.js'));
  const cdpGate = require(path.join(root, 'out', 'cdpGate.js'));
  const ideRuntime = require(path.join(root, 'out', 'ideRuntime.js'));
  const ideStateDb = require(path.join(root, 'out', 'ideStateDb.js'));
  const geminiFiles = require(path.join(root, 'out', 'geminiFiles.js'));
  const winCred = require(path.join(root, 'out', 'winCredential.js'));
  const declSupp = require(path.join(root, 'out', 'declarationSuppressor.js'));
  const switchOrch = require(path.join(root, 'out', 'switchOrchestrator.js'));

  const mockStore = new Map();
  const mockCtx = {
    globalStorageUri: { fsPath: path.join(sharedDir, 'globalStorage', 'soulvon.antigravity-kite') },
    globalState: {
      get: (k, d) => (mockStore.has(k) ? mockStore.get(k) : d),
      update: async (k, v) => { mockStore.set(k, v); },
    },
  };
  accountStore.init(mockCtx);
  accountStore.add({
    email: 'alice@example.com',
    accessToken: 'ya29.old',
    refreshToken: '1//rt-alice',
    expiresAt: new Date(Date.now() - 60000).toISOString(),
  });

  // R6a: invalid_grant 必须准确提示授权失效，绝不得谎报「网络或代理不可用」
  assert.equal(typeof googleOAuth.refreshGoogleAccessTokenDetailed, 'function', 'missing refreshGoogleAccessTokenDetailed');
  googleOAuth.refreshGoogleAccessTokenDetailed = async () => ({
    ok: false,
    kind: 'invalid_grant',
    status: 400,
    oauthError: 'invalid_grant',
    oauthErrorDescription: 'Token has been expired or revoked.',
    detail: 'HTTP 400 invalid_grant: Token has been expired or revoked.',
    attempts: 1,
  });
  const pInvalid = await seamless.prepareSwitchToken(accountStore.getByEmail('alice@example.com'));
  assert.equal(pInvalid.ok, false);
  assert.match(pInvalid.message, /invalid_grant|失效|吊销|重新登录|重新授权|revoked|expired/i);
  assert.equal(/网络或代理不可用/.test(pInvalid.message), false, 'invalid_grant 不得误报网络或代理不可用: ' + pInvalid.message);

  // R6b: 网络/TLS 失败必须透传真实底层错误与重试次数
  googleOAuth.refreshGoogleAccessTokenDetailed = async () => ({
    ok: false,
    kind: 'network',
    code: 'ECONNRESET',
    detail: 'Client network socket disconnected before secure TLS connection was established',
    attempts: 3,
  });
  const pNet = await seamless.prepareSwitchToken(accountStore.getByEmail('alice@example.com'));
  assert.equal(pNet.ok, false);
  assert.match(pNet.message, /Client network socket disconnected/);
  assert.match(pNet.message, /3/);

  // 桩掉底层系统操作以纯测 switchAccount 编排契约
  cdpGate.ensureCdpGate = async () => 'ready';
  ideRuntime.prepareAgyReload = async () => {};
  ideRuntime.killAgyEngine = async () => ({ killed: 1, agyWasRunning: true });
  winCred.readIdeCredential = async () => ({ ok: false, error: 'none' });
  winCred.swapIdeCredential = async () => ({ ok: true });
  geminiFiles.writeAgyActiveAccount = () => ({ ok: true });
  geminiFiles.syncGeminiLocalCreds = () => ({ ok: true });
  declSupp.pokeGuard = () => {};

  const makeDeps = (messages) => ({
    usageTracker: { recordSwitch: () => {} },
    refreshAfterSwitch: () => {},
    pushAccounts: () => {},
    postMessage: (m) => messages.push(m),
    onLogPanelUpdate: () => {},
  });

  // R7a: token 刷新失败 -> switchAccount 必须返回 { ok: false, error }，绝不返回 undefined
  const msgsFail = [];
  const resFail = await switchOrch.switchAccount(mockCtx, 'alice@example.com', makeDeps(msgsFail));
  assert.ok(resFail && typeof resFail === 'object', 'switchAccount 必须返回结构化结果对象');
  assert.equal(resFail.ok, false, 'token 刷新失败时 switchAccount 必返 ok=false');
  assert.ok(typeof resFail.error === 'string' && resFail.error.includes('Client network socket disconnected'), '失败结果须带真实原因: ' + JSON.stringify(resFail));
  assert.ok(msgsFail.some((m) => m.type === 'switchResult' && m.ok === false));

  // R7b: token 刷新成功，但 state.vscdb 写失败 + seamlessSwitch 读回失败 -> 必须标记 degraded=true 并弹 warning（绝不得报绿字 success！）
  googleOAuth.refreshGoogleAccessTokenDetailed = async () => ({
    ok: true,
    accessToken: 'ya29.fresh-alice',
    expiresIn: 3600,
    attempts: 1,
  });
  ideStateDb.switchIdeStateIdentity = () => ({ dbWritten: false, dbPath: '/mock/state.vscdb', error: 'SQLITE_BUSY' });
  const msgsDeg = [];
  const resDeg = await switchOrch.switchAccount(mockCtx, 'alice@example.com', makeDeps(msgsDeg));
  assert.ok(resDeg && resDeg.ok === true && resDeg.degraded === true, 'DB/会话异常时必须标 degraded=true: ' + JSON.stringify(resDeg));
  const toastDeg = msgsDeg.find((m) => m.type === 'toast');
  assert.ok(toastDeg && toastDeg.status === 'warning', 'DB/会话失败不得弹 success 绿条: ' + JSON.stringify(toastDeg));
  assert.match(toastDeg.message, /SQLITE_BUSY/, 'toast 必须暴露 state.vscdb 写失败原因');
  assert.match(toastDeg.message, /读回|校验|会话|seamless|mismatch/i, 'toast 必须暴露 seamlessSwitch 失败原因');

  accountStore.dispose();

  // R7c 运行时实测：logPanelProvider 切号失败必回 ok:false 与真实错误（禁假成功），降级切号必透传 degraded+message
  const postedToPanel = [];
  let panelMsgListener = null;
  vscodeStub.Uri = { joinPath: (base, ...segs) => ({ fsPath: path.join(base.fsPath, ...segs) }) };
  vscodeStub.ViewColumn = { One: 1 };
  vscodeStub.window.createWebviewPanel = () => ({
    iconPath: null,
    reveal: () => {},
    dispose: () => {},
    onDidDispose: () => ({ dispose() {} }),
    webview: {
      cspSource: 'https://test.invalid',
      html: '',
      asWebviewUri: (u) => String(u.fsPath || u),
      postMessage: (m) => { postedToPanel.push(m); return Promise.resolve(true); },
      onDidReceiveMessage: (fn) => { panelMsgListener = fn; return { dispose() {} }; },
    },
  });
  const logPanel = require(path.join(root, 'out', 'logPanelProvider.js'));
  const fakeTracker = {
    addHistoryListener: () => ({ dispose() {} }),
    getSummary: () => ({ perAccount: {}, totalSwitches: 0, totalRefreshes: 0 }),
    getQuotaHistory: () => [],
    getHistoryEmails: () => [],
    getSwitchEvents: () => [],
  };
  let nextSwitchOutcome = { ok: false, email: 'alice@example.com', cancelled: true, error: '切号已取消：网络中断' };
  logPanel.setLogPanelDeps({
    requestSwitch: async () => nextSwitchOutcome,
  });
  logPanel.openLogPanel(mockCtx, fakeTracker, { fsPath: root });
  assert.equal(typeof panelMsgListener, 'function', 'logPanel 未注册消息监听');

  await panelMsgListener({ type: 'switchAccount', email: 'alice@example.com' });
  const failAction = postedToPanel.find((m) => m.type === 'actionResult' && m.action === 'switchAccount');
  assert.ok(failAction && failAction.ok === false && failAction.error === '切号已取消：网络中断', '统计面板切号失败绝不得发 ok:true: ' + JSON.stringify(failAction));

  postedToPanel.length = 0;
  nextSwitchOutcome = { ok: true, email: 'alice@example.com', degraded: true, message: 'IDE 状态库写入失败：SQLITE_BUSY' };
  await panelMsgListener({ type: 'switchAccount', email: 'alice@example.com' });
  const degAction = postedToPanel.find((m) => m.type === 'actionResult' && m.action === 'switchAccount');
  assert.ok(degAction && degAction.ok === true && degAction.degraded === true && degAction.message.includes('SQLITE_BUSY'), '统计面板降级切号必须透传 degraded 与告警明细: ' + JSON.stringify(degAction));

  logPanel.disposeLogPanel();
  console.log('SWITCH_SANDBOX_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
  fs.writeFileSync(runnerPath, runnerCode, 'utf8');

  try {
    const out = execFileSync(process.execPath, [runnerPath], {
      env: { ...process.env, KITE_SHARED_DIR: path.join(sandboxDir, 'orch') },
      encoding: 'utf8',
    });
    gate('R6 & R7a/R7b prepareSwitchToken 错误精确透传 + switchAccount 结构化结果与降级显式告警', out.includes('SWITCH_SANDBOX_OK'), out.trim());
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim().split('\n').slice(0, 6).join(' | ') : (err instanceof Error ? err.message : String(err));
    gate('R6 & R7a/R7b prepareSwitchToken 与 switchAccount 编排实测', false, detail);
  }

  // ── R7c-R7e: 统计面板禁假成功 + 侧栏未就绪 toast 不静默丢失 + compile 链挂接 ──
  const lpSrc = fs.readFileSync(path.join(root, 'src', 'logPanelProvider.ts'), 'utf8');
  const lpJsSrc = fs.readFileSync(path.join(root, 'resources', 'webview', 'log-panel.js'), 'utf8');
  const sbSrc = fs.readFileSync(path.join(root, 'src', 'sidebarProvider.ts'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  const lpSwitchBlock = lpSrc.match(/if \(msg\.type === 'switchAccount'[\s\S]{0,1400}return;\s*\}/)?.[0] || '';
  const lpNoFakeSuccess = /const\s+outcome\s*=[\s\S]{0,160}_deps\.requestSwitch/.test(lpSwitchBlock)
    && /if\s*\(!outcome\s*\|\|\s*!outcome\.ok\)/.test(lpSwitchBlock)
    && /ok:\s*false/.test(lpSwitchBlock)
    && !/await _deps\.requestSwitch\?\.\(msg\.email\);\s*pushLogPanelData\(ctx,\s*tracker\);\s*void _panel\?\.webview\.postMessage\(\{\s*type:\s*'actionResult',\s*action:\s*'switchAccount',\s*email:\s*msg\.email,\s*ok:\s*true\s*\}\)/.test(lpSwitchBlock);
  gate(
    'R7c logPanelProvider 切号必须校验 SwitchOutcome，失败回传 ok:false 与真实错误（禁硬编码 ok:true 假成功）',
    lpNoFakeSuccess && lpJsSrc.includes('msg.degraded'),
    lpNoFakeSuccess ? 'checked + runtime verified' : '仍存在无条件发送 ok:true',
  );

  const sbSwitchPropagates = /public async requestSwitch\(email: string\):\s*Promise<SwitchOutcome>/.test(sbSrc)
    && /public postMessage\([\s\S]{0,360}type === 'toast'[\s\S]{0,160}this\._post/.test(sbSrc);
  gate(
    'R7d sidebarProvider.requestSwitch 透传 SwitchOutcome 且未展开侧栏时 toast 走 _post 队列不静默丢弃',
    sbSwitchPropagates,
    sbSwitchPropagates ? 'checked' : '未透传 SwitchOutcome 或未队列化 toast',
  );

  gate(
    'R7e package.json compile 链已接入 check_switch_resilience.mjs',
    (pkg.scripts?.compile || '').includes('check_switch_resilience.mjs'),
    pkg.scripts?.compile || '',
  );
} finally {
  if (origSharedDir === undefined) delete process.env.KITE_SHARED_DIR;
  else process.env.KITE_SHARED_DIR = origSharedDir;
  fs.rmSync(sandboxDir, { recursive: true, force: true });
}

console.log(`\n切号韧性与禁假成功门控结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);