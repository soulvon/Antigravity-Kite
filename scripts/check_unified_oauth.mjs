#!/usr/bin/env node
/**
 * Antigravity 2.40+ Unified OAuth 双通道授权、消费轨道配额与统一凭据回归门控
 *
 * 覆盖：
 *   U1 googleOAuth：内置 884 Unified/GCP 与 1071 Personal 双客户端常量、JWT azp 识别、
 *      按首选 clientKey 刷新、unauthorized_client 跨客户端自动探测回退、invalid_grant 严禁切端重试
 *   U2 oauthService：默认 unified 通道（884 + 仅 flexible-api、无 include_granted_scopes）、
 *      gcp 通道（884 + isGcpTos=true）、personal 通道（1071 + 完整旧 scopes）、兼容裸授权码 4/...
 *   U3 accountStore + accountCrypto：同邮箱多通道自动合并保留 channelTokens、
 *      channelTokens 内所有敏感字段 AES-256-GCM 静态加密落盘（零明文残留）
 *   U4 usageService：Unified/消费账号自动带 X-Aicode-Account-Track: consumer、
 *      loadCodeAssist 遇 GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT 自动带轨道头重试、
 *      retrieveUserQuotaSummary 遇 403 SUBSCRIPTION_REQUIRED 自动带轨道头重试、企业 GCP 绝不误带
 *   U5 winCredential + ideStateDb + switchOrchestrator：
 *      Windows Unified 槽位明文 UTF-8 JSON（零 go-keyring-base64: 前缀）且原地保留元数据、
 *      state.vscdb 同步写入 authStateWithContextSentinelKey 与动态 isGcpTos、双通道按目标槽位择优写票
 *   U6 importService + smartImportParser：完整保留 oauth_client_key / is_gcp_tos / channel_tokens
 *   U7 侧栏 UI 与 i18n 契约：OAuth 弹窗双通道切换（默认 Unified 2.40+）、GCP 勾选框、卡片通道徽标与一键补授权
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

console.log('=== Antigravity 2.40+ Unified OAuth 双通道回归门控 ===\n');

const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-unified-oauth-'));
const stubDir = path.join(sandboxDir, 'stub');
fs.mkdirSync(path.join(stubDir, 'vscode'), { recursive: true });
fs.writeFileSync(path.join(stubDir, 'vscode', 'package.json'), JSON.stringify({ name: 'vscode', main: 'index.js' }));
fs.writeFileSync(
  path.join(stubDir, 'vscode', 'index.js'),
  `module.exports = {
    env: { language: 'zh-CN', appRoot: '', clipboard: { writeText: async () => {} }, openExternal: async () => true },
    Uri: { parse: (v) => ({ value: String(v), toString: () => String(v) }) },
    workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
    window: { showOpenDialog: async () => undefined },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
  };`
);
process.env.NODE_PATH = [stubDir, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
require2('module')._initPaths();

function startLocalServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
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
  // ── U1: googleOAuth 运行时宿主提取（零硬编码 Unified 密钥）+ 双客户端自动回退 + invalid_grant 不乱切换 ──
  const googleOAuth = require2(path.join(root, 'out', 'googleOAuth.js'));
  const googleOAuthSrc = fs.readFileSync(path.join(root, 'src', 'googleOAuth.ts'), 'utf8');
  const gocspxLiteralCount = (googleOAuthSrc.match(/GOCSPX-[A-Za-z0-9_-]{20,}/g) || []).length;
  const fakeUnifiedCid = '999999999999-testunifiedclient0001.apps.googleusercontent.com';
  const fakeSecretPrefix = ['GOC', 'SPX-'].join('');
  const fakeUnifiedSec = `${fakeSecretPrefix}unit_test_dummy_18`;
  const fakeMainJs = `M({"out-build/vs/platform/cloudCode/common/oauthClient.js"(){"use strict";oAe="${googleOAuth.OAUTH_CLIENT_ID}",lAe="${fakeSecretPrefix}legacy_dummy_123456",zQe="${fakeUnifiedCid}",jQe="${fakeUnifiedSec}",Uka=[]}})`;

  const extracted = typeof googleOAuth.extractUnifiedOAuthClientFromJsText === 'function'
    ? googleOAuth.extractUnifiedOAuthClientFromJsText(fakeMainJs)
    : null;

  // 验证缺省环境且禁用宿主发现时 Fail-Closed 抛出 UnifiedClientMissingError
  const prevEnvId = process.env.KITE_UNIFIED_OAUTH_CLIENT_ID;
  const prevEnvSec = process.env.KITE_UNIFIED_OAUTH_CLIENT_SECRET;
  const prevDisable = process.env.KITE_DISABLE_HOST_OAUTH_DISCOVERY;
  delete process.env.KITE_UNIFIED_OAUTH_CLIENT_ID;
  delete process.env.KITE_UNIFIED_OAUTH_CLIENT_SECRET;
  process.env.KITE_DISABLE_HOST_OAUTH_DISCOVERY = '1';
  googleOAuth.resetUnifiedOAuthClientCacheForTest?.();
  let missingThrew = false;
  try {
    googleOAuth.getOAuthClientCredentials('antigravity_unified');
  } catch (e) {
    missingThrew = e && e.name === 'UnifiedClientMissingError';
  }
  // 恢复后，如果本机装有 Antigravity IDE，顺带验证真实宿主动态读取
  delete process.env.KITE_DISABLE_HOST_OAUTH_DISCOVERY;
  googleOAuth.resetUnifiedOAuthClientCacheForTest?.();
  const hostDetected = googleOAuth.resolveUnifiedOAuthClient?.();

  // 注入测试占位环境变量，使后续沙箱单测脱离本机安装依赖
  process.env.KITE_UNIFIED_OAUTH_CLIENT_ID = fakeUnifiedCid;
  process.env.KITE_UNIFIED_OAUTH_CLIENT_SECRET = fakeUnifiedSec;

  const hasDualRuntime = gocspxLiteralCount <= 1
    && typeof googleOAuth.UNIFIED_OAUTH_SCOPE === 'string'
    && googleOAuth.UNIFIED_OAUTH_SCOPE === 'https://www.googleapis.com/auth/flexible-api'
    && typeof googleOAuth.resolveUnifiedOAuthClient === 'function'
    && typeof googleOAuth.registerHostAppRoot === 'function'
    && extracted?.clientId === fakeUnifiedCid
    && extracted?.clientSecret === fakeUnifiedSec
    && missingThrew === true
    && typeof googleOAuth.inferOAuthClientKeyFromIdToken === 'function'
    && typeof googleOAuth.normalizeOAuthClientKey === 'function';
  gate(
    'U1a googleOAuth 零新增硬编码密钥、动态从宿主 main.js 提取 Unified 客户端、缺失时 Fail-Closed',
    hasDualRuntime,
    JSON.stringify({ gocspxLiteralCount, extractedOk: Boolean(extracted), missingThrew, hostDetectedSource: hostDetected?.source || 'none' }),
  );

  if (hasDualRuntime) {
    const b64u = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const fakeUnifiedIdToken = `${b64u({ alg: 'RS256' })}.${b64u({ azp: fakeUnifiedCid, email: 'u@example.com' })}.sig`;
    const fakePersonalIdToken = `${b64u({ alg: 'RS256' })}.${b64u({ azp: googleOAuth.OAUTH_CLIENT_ID, email: 'p@example.com' })}.sig`;
    const inferredUnified = googleOAuth.inferOAuthClientKeyFromIdToken(fakeUnifiedIdToken, false);
    const inferredGcp = googleOAuth.inferOAuthClientKeyFromIdToken(fakeUnifiedIdToken, true);
    const inferredPersonal = googleOAuth.inferOAuthClientKeyFromIdToken(fakePersonalIdToken, false);
    gate(
      'U1b inferOAuthClientKeyFromIdToken 正确区分 antigravity_unified / antigravity_gcp / antigravity_personal',
      inferredUnified === 'antigravity_unified'
        && inferredGcp === 'antigravity_gcp'
        && inferredPersonal === 'antigravity_personal',
      JSON.stringify({ inferredUnified, inferredGcp, inferredPersonal }),
    );

    const seenClientIds = [];
    const srv = await startLocalServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const cid = params.get('client_id') || '';
        const rt = params.get('refresh_token') || '';
        seenClientIds.push(`${rt}:${cid}`);
        if (rt === '1//revoked-rt') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }));
          return;
        }
        if (rt === '1//unified-only-rt') {
          if (cid === fakeUnifiedCid) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'ya29.unified-ok', expires_in: 3600 }));
            return;
          }
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized_client', error_description: 'Unauthorized' }));
          return;
        }
        if (rt === '1//personal-only-rt') {
          if (cid === googleOAuth.OAUTH_CLIENT_ID) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'ya29.personal-ok', expires_in: 3600 }));
            return;
          }
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized_client', error_description: 'Unauthorized' }));
          return;
        }
        res.writeHead(400); res.end('{}');
      });
    });
    try {
      const noSleep = async () => {};
      // 1) 未标注来源的 Unified refresh_token：自动探测命中 Unified 客户端并返回 oauthClientKey
      const rAutoUnified = await googleOAuth.refreshGoogleAccessTokenDetailed('1//unified-only-rt', {
        tokenUrl: `${srv.url}/token`,
        sleep: noSleep,
        timeoutMs: 2000,
      });
      // 2) 显式标注 unified 的 1071 错配 token：遇 unauthorized_client 回退命中 personal 客户端
      const rFallbackPersonal = await googleOAuth.refreshGoogleAccessTokenDetailed('1//personal-only-rt', {
        tokenUrl: `${srv.url}/token`,
        clientKey: 'antigravity_unified',
        sleep: noSleep,
        timeoutMs: 2000,
      });
      // 3) invalid_grant 永久吊销：严禁切另一个客户端重打，attempts === 1
      const beforeRevokedLen = seenClientIds.length;
      const rRevoked = await googleOAuth.refreshGoogleAccessTokenDetailed('1//revoked-rt', {
        tokenUrl: `${srv.url}/token`,
        clientKey: 'antigravity_unified',
        sleep: noSleep,
        timeoutMs: 2000,
      });
      const revokedCalls = seenClientIds.length - beforeRevokedLen;
      gate(
        'U1c 跨客户端自动探测回退 + resolvedClientKey 回传 + invalid_grant 单次即止',
        rAutoUnified.ok === true
          && rAutoUnified.accessToken === 'ya29.unified-ok'
          && rAutoUnified.oauthClientKey === 'antigravity_unified'
          && rFallbackPersonal.ok === true
          && rFallbackPersonal.accessToken === 'ya29.personal-ok'
          && rFallbackPersonal.oauthClientKey === 'antigravity_personal'
          && rRevoked.ok === false
          && rRevoked.kind === 'invalid_grant'
          && revokedCalls === 1,
        JSON.stringify({ rAutoUnified, rFallbackPersonal, rRevoked, revokedCalls }),
      );
    } finally {
      await closeServer(srv.server);
    }
  } else {
    gate('U1b inferOAuthClientKeyFromIdToken 区分三通道', false, '前置 U1a 缺失');
    gate('U1c 跨客户端自动探测回退与 invalid_grant 防护', false, '前置 U1a 缺失');
  }

  // ── U2: oauthService 三通道生成（默认 unified / gcp / personal）+ 裸授权码支持 ──
  const oauthSvc = require2(path.join(root, 'out', 'oauthService.js'));
  const httpClient = require2(path.join(root, 'out', 'httpClient.js'));
  const origHttpReq = httpClient.httpRequest;
  const exchangePayloads = [];
  httpClient.httpRequest = async (url, opts) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      exchangePayloads.push(String(opts?.body || ''));
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          access_token: 'ya29.exchange-ok',
          refresh_token: '1//exchange-rt',
          expires_in: 3600,
        }),
      };
    }
    if (String(url).includes('googleapis.com/oauth2/v2/userinfo')) {
      return { status: 200, headers: {}, body: JSON.stringify({ email: 'unified@example.com', name: 'Unified User' }) };
    }
    return origHttpReq(url, opts);
  };
  try {
    // 默认会话应为 unified (动态解析客户端 + 仅 flexible-api + 无 include_granted_scopes)
    const sDef = await oauthSvc.createOAuthSession({ openBrowser: false, timeoutMs: 20_000 });
    const uDef = new URL(sDef.authUrl);
    const bareParsed = oauthSvc.parseOAuthCallbackInput('4/0AX4XfWh_BareAuthorizationCode12345');
    const accDef = await sDef.submitCallbackUrl('4/0AX4XfWh_BareAuthorizationCode12345');
    await sDef.promise;

    // gcp 通道：Unified 客户端 + flexible-api + isGcpTos=true + oauthClientKey=antigravity_gcp
    const sGcp = await oauthSvc.createOAuthSession({ openBrowser: false, channel: 'gcp', timeoutMs: 20_000 });
    const uGcp = new URL(sGcp.authUrl);
    const accGcp = await sGcp.submitCallbackUrl(`http://127.0.0.1:${sGcp.port}/callback?state=${sGcp.state}&code=4/gcpCode`);
    await sGcp.promise;

    // personal 旧通道：1071 + 含 aicode/cclog/experimentsandconfigs + include_granted_scopes=true
    const sPer = await oauthSvc.createOAuthSession({ openBrowser: false, channel: 'personal', timeoutMs: 20_000 });
    const uPer = new URL(sPer.authUrl);
    const accPer = await sPer.submitCallbackUrl(`http://127.0.0.1:${sPer.port}/callback?state=${sPer.state}&code=4/perCode`);
    await sPer.promise;

    const u2Ok = uDef.searchParams.get('client_id') === fakeUnifiedCid
      && uDef.searchParams.get('scope') === 'https://www.googleapis.com/auth/flexible-api'
      && !uDef.searchParams.has('include_granted_scopes')
      && bareParsed.ok === true && bareParsed.bareCode === true
      && accDef.oauthClientKey === 'antigravity_unified' && accDef.isGcpTos === false
      && uGcp.searchParams.get('client_id') === fakeUnifiedCid
      && accGcp.oauthClientKey === 'antigravity_gcp' && accGcp.isGcpTos === true
      && uPer.searchParams.get('client_id')?.startsWith('1071006060591-')
      && (uPer.searchParams.get('scope') || '').includes('https://www.googleapis.com/auth/aicode')
      && uPer.searchParams.get('include_granted_scopes') === 'true'
      && accPer.oauthClientKey === 'antigravity_personal' && accPer.isGcpTos === false
      && exchangePayloads[0]?.includes(encodeURIComponent(fakeUnifiedCid))
      && exchangePayloads[2]?.includes('1071006060591-');
    gate(
      'U2 oauthService 默认 Unified（仅 flexible-api）/ GCP / 旧版 1071 三通道 + 裸授权码提交闭环',
      u2Ok,
      JSON.stringify({
        defCid: uDef.searchParams.get('client_id')?.slice(0, 18),
        defScope: uDef.searchParams.get('scope'),
        accDefKey: accDef.oauthClientKey,
        accGcpTos: accGcp.isGcpTos,
        accPerKey: accPer.oauthClientKey,
        bareParsed,
      }),
    );
  } catch (err) {
    gate('U2 oauthService 三通道与裸授权码提交闭环', false, err instanceof Error ? err.message : String(err));
  } finally {
    httpClient.httpRequest = origHttpReq;
    if (prevEnvId === undefined) delete process.env.KITE_UNIFIED_OAUTH_CLIENT_ID; else process.env.KITE_UNIFIED_OAUTH_CLIENT_ID = prevEnvId;
    if (prevEnvSec === undefined) delete process.env.KITE_UNIFIED_OAUTH_CLIENT_SECRET; else process.env.KITE_UNIFIED_OAUTH_CLIENT_SECRET = prevEnvSec;
    if (prevDisable === undefined) delete process.env.KITE_DISABLE_HOST_OAUTH_DISCOVERY; else process.env.KITE_DISABLE_HOST_OAUTH_DISCOVERY = prevDisable;
  }

  // ── U3-U6 隔离沙箱子进程实测：accountStore 双通道加密、usageService 消费轨道头、winCredential/ideStateDb、导入 ──
  const runnerPath = path.join(sandboxDir, 'unified-runner.cjs');
  const runnerCode = `
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const vscodeStub = {
  env: { language: 'zh-CN', appRoot: '', remoteName: undefined },
  workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
  window: { showOpenDialog: async () => undefined },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
};
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const root = ${JSON.stringify(root)};
const sharedDir = process.env.KITE_SHARED_DIR;

(async () => {
  const accountStore = require(path.join(root, 'out', 'accountStore.js'));
  const googleOAuth = require(path.join(root, 'out', 'googleOAuth.js'));
  const httpClient = require(path.join(root, 'out', 'httpClient.js'));
  const usageService = require(path.join(root, 'out', 'usageService.js'));
  const winCred = require(path.join(root, 'out', 'winCredential.js'));
  const ideStateDb = require(path.join(root, 'out', 'ideStateDb.js'));
  const smartParser = require(path.join(root, 'out', 'smartImportParser.js'));
  const importService = require(path.join(root, 'out', 'importService.js'));

  const mockCtx = {
    globalStorageUri: { fsPath: path.join(sharedDir, 'gs') },
    globalState: { get: (_k, d) => d, update: async () => {} },
  };
  accountStore.init(mockCtx);

  // U3: 同邮箱先加旧版 personal，再补 unified -> 双通道并存且 channelTokens 全加密落盘
  accountStore.add({
    email: 'dual@example.com',
    accessToken: 'ya29.legacy-secret-at',
    refreshToken: '1//legacy-secret-rt',
    idToken: 'eyJ.legacy-secret-id',
    oauthClientKey: 'antigravity_personal',
    isGcpTos: false,
    tags: ['主力'],
  });
  accountStore.add({
    email: 'DUAL@EXAMPLE.COM',
    accessToken: 'ya29.unified-secret-at',
    refreshToken: '1//unified-secret-rt',
    idToken: 'eyJ.unified-secret-id',
    oauthClientKey: 'antigravity_unified',
    isGcpTos: false,
  });

  const dual = accountStore.getByEmail('dual@example.com');
  assert.equal(dual.oauthClientKey, 'antigravity_unified', '补齐 Unified 后主通道应升为 antigravity_unified');
  assert.equal(dual.refreshToken, '1//unified-secret-rt');
  assert.deepEqual(dual.tags, ['主力'], '双通道合并必须保留原有用户标签');
  assert.ok(dual.channelTokens && dual.channelTokens.antigravity_personal && dual.channelTokens.antigravity_unified, 'channelTokens 应同时保留新旧双通道');
  assert.equal(dual.channelTokens.antigravity_personal.refreshToken, '1//legacy-secret-rt');
  assert.equal(dual.channelTokens.antigravity_unified.refreshToken, '1//unified-secret-rt');

  const diskRaw = fs.readFileSync(path.join(sharedDir, 'accounts.json'), 'utf8');
  assert.equal(diskRaw.includes('1//legacy-secret-rt'), false, 'channelTokens 中的旧 refreshToken 不得明文落盘');
  assert.equal(diskRaw.includes('ya29.legacy-secret-at'), false, 'channelTokens 中的旧 accessToken 不得明文落盘');
  assert.equal(diskRaw.includes('eyJ.legacy-secret-id'), false, 'channelTokens 中的旧 idToken 不得明文落盘');
  assert.equal(diskRaw.includes('1//unified-secret-rt'), false, '主 refreshToken 不得明文落盘');

  // 重新初始化 accountStore 验证从磁盘完整解密还原 channelTokens
  accountStore.dispose();
  accountStore.init(mockCtx);
  const reloaded = accountStore.getByEmail('dual@example.com');
  assert.equal(reloaded.channelTokens?.antigravity_personal?.refreshToken, '1//legacy-secret-rt', '重启重读应正确解密 channelTokens');
  assert.equal(reloaded.channelTokens?.antigravity_unified?.refreshToken, '1//unified-secret-rt');

  // U4: usageService X-Aicode-Account-Track: consumer 注入与 403/TOS 重试 + GCP 隔离
  const recordedCalls = [];
  const origReq = httpClient.httpRequest;
  httpClient.httpRequest = async (url, opts) => {
    const u = String(url);
    const track = opts?.headers?.['X-Aicode-Account-Track'] || '';
    recordedCalls.push({ u, track });
    if (u.includes('loadCodeAssist')) {
      // 场景 1：未带 consumer 轨道头返回 GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT；带了则返回 aicode-consumers + PRO
      if (!track && opts?.headers?.Authorization === 'Bearer ya29.need-retry-track') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ineligibleTiers: [{ reasonCode: 'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT' }],
            allowedTiers: [{ id: 'gcp-enterprise', usesGcpTos: true }],
          }),
        };
      }
      if (opts?.headers?.Authorization === 'Bearer ya29.gcp-ent') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            cloudaicompanionProject: 'my-corp-gcp-proj',
            paidTier: { id: 'enterprise-tier', name: 'Gemini Enterprise' },
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          cloudaicompanionProject: 'aicode-consumers',
          paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        }),
      };
    }
    if (u.includes('retrieveUserQuotaSummary')) {
      if (!track && opts?.headers?.Authorization === 'Bearer ya29.summary-retry') {
        return {
          status: 403,
          headers: {},
          body: JSON.stringify({ error: { code: 403, status: 'SUBSCRIPTION_REQUIRED', message: 'SUBSCRIPTION_REQUIRED' } }),
        };
      }
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.9, resetTime: '2026-12-30T00:00:00Z' }] }],
        }),
      };
    }
    throw new Error('Unexpected URL: ' + u);
  };
  try {
    // 4a: Unified 个人号直接携带 X-Aicode-Account-Track: consumer
    recordedCalls.length = 0;
    const snapUni = await usageService.fetchUsage({
      email: 'u1@example.com',
      accessToken: 'ya29.uni-at',
      refreshToken: '1//uni-rt',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      oauthClientKey: 'antigravity_unified',
      isGcpTos: false,
    }, { forceTierRefresh: true });
    assert.equal(snapUni.tierId, 'Google AI Pro');
    assert.ok(recordedCalls.every((c) => c.track === 'consumer'), 'Unified 个人号所有 CloudCode 请求都应带 consumer 轨道头: ' + JSON.stringify(recordedCalls));

    // 4b: 未标注通道账号遇 GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT 自动带 consumer 重试恢复
    recordedCalls.length = 0;
    const snapRetry = await usageService.fetchUsage({
      email: 'u2@example.com',
      accessToken: 'ya29.need-retry-track',
      refreshToken: '1//u2-rt',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, { forceTierRefresh: true });
    assert.equal(snapRetry.tierId, 'Google AI Pro');
    assert.equal(recordedCalls[0].track, '', '首次未标注账号不盲带');
    assert.equal(recordedCalls[1].track, 'consumer', '遇 GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT 必须带 consumer 重试');

    // 4c: retrieveUserQuotaSummary 遇 403 SUBSCRIPTION_REQUIRED 自动带 consumer 重试一次
    recordedCalls.length = 0;
    const snapSum = await usageService.fetchUsage({
      email: 'u3@example.com',
      accessToken: 'ya29.summary-retry',
      refreshToken: '1//u3-rt',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      projectId: 'some-legacy-proj',
    }, { existingTierId: 'PRO', existingTierCheckedAt: Date.now() - 1000, forceTierRefresh: false });
    assert.equal(snapSum.minRemainingPercent, 90);
    assert.equal(recordedCalls.length, 2);
    assert.equal(recordedCalls[1].track, 'consumer', '403 SUBSCRIPTION_REQUIRED 必须补带 consumer 重试');

    // 4d: 显式企业 GCP 账号绝不误带 consumer 轨道头
    recordedCalls.length = 0;
    const snapGcp = await usageService.fetchUsage({
      email: 'ent@corp.com',
      accessToken: 'ya29.gcp-ent',
      refreshToken: '1//gcp-rt',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      oauthClientKey: 'antigravity_gcp',
      isGcpTos: true,
    }, { forceTierRefresh: true });
    assert.equal(snapGcp.tierId, 'Gemini Enterprise');
    assert.ok(recordedCalls.every((c) => c.track === ''), '企业 GCP 账号不得误带 consumer 轨道头: ' + JSON.stringify(recordedCalls));

    // 4e: 双通道刷额度容错——主通道 invalid_grant 时自动回退到备用通道成功刷新并更新槽位
    const origDetailed = googleOAuth.refreshGoogleAccessTokenDetailed;
    try {
      accountStore.add({
        email: 'dual-fb@example.com',
        accessToken: 'ya29.expired-legacy',
        refreshToken: '1//revoked-legacy-rt',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        oauthClientKey: 'antigravity_personal',
        isGcpTos: false,
        channelTokens: {
          antigravity_personal: { accessToken: 'ya29.expired-legacy', refreshToken: '1//revoked-legacy-rt', isGcpTos: false },
          antigravity_unified: { accessToken: 'ya29.old-uni', refreshToken: '1//alive-uni-rt', isGcpTos: false },
        },
      });
      const fbCalls = [];
      googleOAuth.refreshGoogleAccessTokenDetailed = async (rt, opts) => {
        fbCalls.push({ rt, clientKey: opts?.clientKey });
        if (rt === '1//revoked-legacy-rt') {
          return { ok: false, kind: 'invalid_grant', status: 400, oauthError: 'invalid_grant', detail: 'HTTP 400 invalid_grant', attempts: 1 };
        }
        return { ok: true, accessToken: 'ya29.fallback-unified-at', expiresIn: 3600, oauthClientKey: 'antigravity_unified', attempts: 1 };
      };
      const dualFbAcc = accountStore.getByEmail('dual-fb@example.com');
      const freshAt = await usageService.ensureFreshToken(dualFbAcc, 60_000, true);
      assert.equal(freshAt, 'ya29.fallback-unified-at', '主槽失效时必须自动回退到备用通道刷出 AT');
      assert.equal(fbCalls.length, 2, '应先尝试主槽再回退备用槽: ' + JSON.stringify(fbCalls));
      const updatedDualFb = accountStore.getByEmail('dual-fb@example.com');
      assert.equal(updatedDualFb.channelTokens?.antigravity_unified?.accessToken, 'ya29.fallback-unified-at', '备用槽刷新结果应持久化到 channelTokens');

      // 4f: 刷新遇纯网络错误时抛出真实网络异常（classifyAccountError 判为 unreachable 而非 auth_invalid）
      googleOAuth.refreshGoogleAccessTokenDetailed = async () => ({
        ok: false, kind: 'network', code: 'ECONNRESET', detail: 'socket hang up', attempts: 3,
      });
      let netErrMsg = '';
      try {
        await usageService.ensureFreshToken({
          email: 'netfail@example.com',
          accessToken: '',
          refreshToken: '1//net-rt',
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        }, 60_000, true);
      } catch (e) {
        netErrMsg = e instanceof Error ? e.message : String(e);
      }
      assert.ok(netErrMsg.includes('socket hang up'), '网络故障必须透传真实网络异常: ' + netErrMsg);
      assert.equal(usageService.classifyAccountError(netErrMsg), 'unreachable', '网络故障绝不得误标为 auth_invalid');
    } finally {
      googleOAuth.refreshGoogleAccessTokenDetailed = origDetailed;
    }
  } finally {
    httpClient.httpRequest = origReq;
  }

  // U5a: winCredential Unified 载荷构建（原始 UTF-8 JSON、无 go-keyring-base64: 前缀、原地保留元数据与 unified: true）
  assert.equal(winCred.IDE_UNIFIED_CRED_TARGET, 'gemini:antigravity-unified', '应导出 IDE_UNIFIED_CRED_TARGET');
  assert.equal(typeof winCred.buildUnifiedCredentialJson, 'function', '应导出 buildUnifiedCredentialJson');
  const prevUnified = JSON.stringify({
    auth_method: 'consumer',
    unified: true,
    writer_id: 'keep-writer-xyz',
    custom_meta: 42,
    id_token_email: 'old@example.com',
    token: { access_token: 'old', refresh_token: 'old' },
  });
  const updatedUnified = winCred.buildUnifiedCredentialJson(prevUnified, {
    email: 'dual@example.com',
    accessToken: 'ya29.new-u',
    refreshToken: '1//new-u',
    idToken: 'eyJ.new-u',
    expiryMs: Date.now() + 3600_000,
  });
  assert.equal(updatedUnified.startsWith('go-keyring-base64:'), false, 'Windows Unified 凭据严禁写 go-keyring-base64: 前缀');
  const parsedUnified = JSON.parse(updatedUnified);
  assert.equal(parsedUnified.writer_id, 'keep-writer-xyz', '必须原地保留 writer_id');
  assert.equal(parsedUnified.custom_meta, 42, '必须原地保留客户端扩展字段');
  assert.equal(parsedUnified.unified, true);
  assert.equal(parsedUnified.id_token_email, 'dual@example.com');
  assert.equal(parsedUnified.token.refresh_token, '1//new-u');

  // U5b: ideStateDb 写入 authStateWithContextSentinelKey 与动态 lastLoginIsGcpTos
  const { DatabaseSync } = require('node:sqlite');
  const tmpDb = path.join(sharedDir, 'state-u5.vscdb');
  const encV = (n) => { const b = []; let v = BigInt(n); do { let x = Number(v & 0x7fn); v >>= 7n; if (v > 0n) x |= 0x80; b.push(x); } while (v > 0n); return Buffer.from(b); };
  const encLD = (f, buf) => Buffer.concat([encV((f << 3) | 2), encV(buf.length), buf]);
  const wrapTopic = (k, p) => encLD(1, Buffer.concat([encLD(1, Buffer.from(k, 'utf8')), encLD(2, encLD(1, Buffer.from(p.toString('base64'), 'utf8')))])).toString('base64');
  const db = new DatabaseSync(tmpDb);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('antigravityUnifiedStateSync.oauthToken', wrapTopic('oauthTokenInfoSentinelKey', encLD(1, Buffer.from('ya29.old'))));
  db.close();

  const swRes = ideStateDb.switchIdeStateIdentity('ent@corp.com', {
    accessToken: 'ya29.ent-new',
    refreshToken: '1//ent-new',
    expiryDateSeconds: Math.floor(Date.now() / 1000) + 3600,
    isGcpTos: true,
    projectId: 'my-corp-gcp-proj',
  }, { dbPath: tmpDb });
  assert.equal(swRes.dbWritten, true, 'switchIdeStateIdentity 应成功写库: ' + JSON.stringify(swRes));
  const dbCheck = new DatabaseSync(tmpDb, { readOnly: true });
  const rawOauth = String(dbCheck.prepare('SELECT value FROM ItemTable WHERE key = ?').get('antigravityUnifiedStateSync.oauthToken').value);
  const gcpFlagAgy = dbCheck.prepare('SELECT value FROM ItemTable WHERE key = ?').get('agy.onboarding.lastLoginIsGcpTos')?.value;
  const gcpFlagJet = dbCheck.prepare('SELECT value FROM ItemTable WHERE key = ?').get('jetski.onboarding.lastLoginIsGcpTos')?.value;
  dbCheck.close();
  const rawOauthStr = Buffer.from(rawOauth, 'base64').toString('utf8');
  assert.ok(rawOauthStr.includes('authStateWithContextSentinelKey'), 'state.vscdb 应同步写入 authStateWithContextSentinelKey');
  assert.equal(gcpFlagAgy, 'true', 'isGcpTos=true 时 agy.onboarding.lastLoginIsGcpTos 必须为 true');
  assert.equal(gcpFlagJet, 'true', 'isGcpTos=true 时 jetski.onboarding.lastLoginIsGcpTos 必须为 true');
  const readBack = ideStateDb.readIdeOAuthTokenFromDb(tmpDb);
  assert.equal(readBack.refreshToken, '1//ent-new');
  assert.equal(readBack.isGcpTos, true, 'readIdeOAuthTokenFromDb 应正确读回 isGcpTos');

  // U6: smartImportParser & Antigravity Manager 导入完整保留 oauth_client_key / is_gcp_tos / channel_tokens
  const parsedSmart = smartParser.parseSmartAccountsInput(JSON.stringify([{
    email: 'imp@example.com',
    token: {
      access_token: 'ya29.imp-u',
      refresh_token: '1//imp-u',
      oauth_client_key: 'antigravity_unified',
      is_gcp_tos: false,
      project_id: 'aicode-consumers',
      channel_tokens: {
        antigravity_enterprise: { access_token: 'ya29.imp-p', refresh_token: '1//imp-p', is_gcp_tos: false },
      },
    },
  }]));
  assert.equal(parsedSmart.accounts.length, 1);
  assert.equal(parsedSmart.accounts[0].oauthClientKey, 'antigravity_unified');
  assert.equal(parsedSmart.accounts[0].projectId, 'aicode-consumers');
  assert.equal(parsedSmart.accounts[0].channelTokens?.antigravity_personal?.refreshToken, '1//imp-p', '应归一化 antigravity_enterprise 到 antigravity_personal');

  // 验证 Manager 目录导入同样保留双通道并零风控带回最新 quota_groups 快照
  const mgrHome = path.join(sharedDir, 'mgr-home');
  const mgrAccDir = path.join(mgrHome, '.antigravity_tools', 'accounts');
  fs.mkdirSync(mgrAccDir, { recursive: true });
  fs.writeFileSync(path.join(mgrAccDir, 'u1.json'), JSON.stringify({
    id: 'u1',
    email: 'mgr@example.com',
    name: 'MgrUser',
    quota: {
      subscription_tier: 'PRO',
      last_updated: Math.floor(Date.now() / 1000),
      quota_groups: [
        { display_name: 'Gemini Models', buckets: [{ bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.85, reset_time: '2026-12-31T00:00:00Z' }] },
        { display_name: 'Claude', buckets: [{ bucket_id: '3p-5h', window: '5h', remaining_fraction: 1.0 }] },
      ],
    },
    token: {
      access_token: 'ya29.mgr-u',
      refresh_token: '1//mgr-u',
      oauth_client_key: 'antigravity_unified',
      is_gcp_tos: false,
      project_id: 'aicode-consumers',
      channel_tokens: {
        antigravity_enterprise: { access_token: 'ya29.mgr-legacy', refresh_token: '1//mgr-legacy', is_gcp_tos: false },
      },
    },
  }), 'utf8');
  const prevUp = process.env.USERPROFILE, prevHome = process.env.HOME;
  process.env.USERPROFILE = mgrHome; process.env.HOME = mgrHome;
  try {
    const mgrRes = await importService.importFromAntigravityManager();
    assert.equal(mgrRes.imported, 1);
    const mgrStored = accountStore.getByEmail('mgr@example.com');
    assert.equal(mgrStored.oauthClientKey, 'antigravity_unified');
    assert.equal(mgrStored.channelTokens?.antigravity_personal?.refreshToken, '1//mgr-legacy');
    const mgrSnap = mgrRes.importedSnapshots?.['mgr@example.com'];
    assert.ok(mgrSnap && mgrSnap.tierId === 'PRO' && mgrSnap.minRemainingPercent === 85 && mgrSnap.models.length === 2, 'Manager 导入必须零风控提取 quota_groups 快照: ' + JSON.stringify(mgrSnap));
  } finally {
    process.env.USERPROFILE = prevUp; process.env.HOME = prevHome;
  }

  accountStore.dispose();
  console.log('UNIFIED_SANDBOX_OK');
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
    gate('U3-U6 沙箱实测：双通道加密存储 + 消费轨道配额重试 + Unified 凭据与 state.vscdb + Manager/JSON 通道导入', out.includes('UNIFIED_SANDBOX_OK'), out.trim());
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim().split('\n').slice(0, 6).join(' | ') : (err instanceof Error ? err.message : String(err));
    gate('U3-U6 沙箱实测：双通道存储 / 消费轨道 / 凭据写入 / 导入', false, detail);
  }

  // ── U7: 侧栏 UI 契约（双通道切换器默认 Unified + GCP 选项 + 卡片通道徽标与一键补授权）──
  const sidebarHtml = fs.readFileSync(path.join(root, 'resources', 'webview', 'sidebar.html'), 'utf8');
  const sidebarJs = fs.readFileSync(path.join(root, 'resources', 'webview', 'sidebar.js'), 'utf8');
  const sidebarCss = fs.readFileSync(path.join(root, 'resources', 'webview', 'main.css'), 'utf8');
  const sidebarProvider = fs.readFileSync(path.join(root, 'src', 'sidebarProvider.ts'), 'utf8');
  const statusBarSrc = fs.readFileSync(path.join(root, 'src', 'statusBar.ts'), 'utf8');
  const switchOrchSrc = fs.readFileSync(path.join(root, 'src', 'switchOrchestrator.ts'), 'utf8');

  const u7Ok = sidebarHtml.includes('id="oauthChannelSeg"')
    && sidebarHtml.includes('id="oauthChPersonal"')
    && sidebarHtml.includes('id="oauthChUnified"')
    && sidebarHtml.includes('id="oauthGcpRow"')
    && sidebarHtml.includes('id="oauthGcpCheck"')
    && sidebarJs.includes('oauthChannel')
    && sidebarJs.includes('reauth-unified')
    && sidebarCss.includes('.oauth-channel-seg')
    && sidebarCss.includes('.grid-channel-chip')
    && sidebarProvider.includes('channel:');
  gate('U7a 侧栏 OAuth 双通道分段切换器（默认 2.40+ Unified）/ GCP 选项 / 卡片通道徽标与一键补授权契约闭合', u7Ok);

  const u7bOk = sidebarHtml.includes('id="legacyOauthBanner"')
    && sidebarHtml.includes('id="legacySwitchModal"')
    && sidebarHtml.includes('id="legacySwitchReauthBtn"')
    && sidebarHtml.includes('id="legacySwitchProceedBtn"')
    && sidebarJs.includes('renderLegacyOauthBanner')
    && sidebarJs.includes('openLegacySwitchModal')
    && sidebarCss.includes('.legacy-oauth-banner')
    && sidebarCss.includes('.legacy-switch-actions')
    && sidebarProvider.includes('openUnifiedOAuthUi')
    && sidebarProvider.includes('accountUpgradedDual')
    && statusBarSrc.includes('sbLegacySwitchWarn')
    && statusBarSrc.includes('sbLegacyTooltipWarn')
    && statusBarSrc.includes('sbChannelLegacyShort')
    && statusBarSrc.includes('openUnifiedOAuth')
    && switchOrchSrc.includes('isLocalLsUnifiedVersion')
    && switchOrchSrc.includes('switchLegacyUnifiedWarn');
  gate('U7b 旧版 OAuth 约 1 小时掉线全链路提醒（侧栏横幅 + 切前提醒弹窗 + 底栏 QuickPick/Tooltip + 后端 2.40+ LS 兜底）契约闭合', u7bOk);

  // ── U8: 双通道个人号（主通道 884 + 辅通道 1071）在 2.40+ 环境下切号分槽实测（防 52 分钟掉线回归）──
  const u8RunnerPath = path.join(sandboxDir, 'u8-switch-dispatch.cjs');
  const u8Code = `
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const vscodeStub = {
  env: { language: 'zh-CN', appRoot: '', remoteName: undefined },
  workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
  window: { showOpenDialog: async () => undefined },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
};
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const root = ${JSON.stringify(root)};
const sharedDir = process.env.KITE_SHARED_DIR;

(async () => {
  const accountStore = require(path.join(root, 'out', 'accountStore.js'));
  const googleOAuth = require(path.join(root, 'out', 'googleOAuth.js'));
  const seamless = require(path.join(root, 'out', 'seamlessSwitcher.js'));
  const cdpGate = require(path.join(root, 'out', 'cdpGate.js'));
  const ideRuntime = require(path.join(root, 'out', 'ideRuntime.js'));
  const ideStateDb = require(path.join(root, 'out', 'ideStateDb.js'));
  const geminiFiles = require(path.join(root, 'out', 'geminiFiles.js'));
  const winCred = require(path.join(root, 'out', 'winCredential.js'));
  const declSupp = require(path.join(root, 'out', 'declarationSuppressor.js'));
  const switchOrch = require(path.join(root, 'out', 'switchOrchestrator.js'));

  const mockStore = new Map();
  const mockCtx = {
    globalStorageUri: { fsPath: path.join(sharedDir, 'gs', 'soulvon.antigravity-kite') },
    globalState: {
      get: (k, d) => (mockStore.has(k) ? mockStore.get(k) : d),
      update: async (k, v) => { mockStore.set(k, v); },
    },
  };
  accountStore.init(mockCtx);
  accountStore.add({
    email: 'dual-unified-primary@example.com',
    accessToken: 'ya29.old-u',
    refreshToken: '1//rt-unified-884',
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    oauthClientKey: 'antigravity_unified',
    isGcpTos: false,
    channelTokens: {
      antigravity_unified: { accessToken: 'ya29.old-u', refreshToken: '1//rt-unified-884', isGcpTos: false },
      antigravity_personal: { accessToken: 'ya29.old-p', refreshToken: '1//rt-legacy-1071', isGcpTos: false },
    },
  });

  googleOAuth.refreshGoogleAccessTokenDetailed = async (rt) => {
    if (rt === '1//rt-unified-884') {
      return { ok: true, accessToken: 'ya29.fresh-u-884', refreshToken: '1//rt-unified-884', expiresIn: 3600, oauthClientKey: 'antigravity_unified', attempts: 1 };
    }
    if (rt === '1//rt-legacy-1071') {
      return { ok: true, accessToken: 'ya29.fresh-p-1071', refreshToken: '1//rt-legacy-1071', expiresIn: 3600, oauthClientKey: 'antigravity_personal', attempts: 1 };
    }
    throw new Error('Unexpected RT: ' + rt);
  };

  let capturedSeamlessTok = null;
  let capturedDbTok = null;
  let capturedClassicCred = null;
  let capturedUnifiedCred = null;
  let capturedGeminiCred = null;

  cdpGate.ensureCdpGate = async () => 'ready';
  ideRuntime.prepareAgyReload = async () => {};
  ideRuntime.killAgyEngine = async () => ({ killed: 1, agyWasRunning: true });
  declSupp.pokeGuard = () => {};
  geminiFiles.writeAgyActiveAccount = () => ({ ok: true });
  geminiFiles.syncGeminiLocalCreds = (p) => { capturedGeminiCred = p; return { ok: true }; };
  winCred.hasUnifiedSessionMarker = () => true;
  winCred.readIdeCredential = async () => ({ ok: true, user: 'antigravity', blobBase64: Buffer.from(JSON.stringify({ auth_method: 'consumer', token: {} })).toString('base64') });
  winCred.swapIdeCredential = async (b64) => {
    capturedClassicCred = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    return { ok: true };
  };
  winCred.syncUnifiedIdeCredential = async (params) => {
    capturedUnifiedCred = params;
    return { ok: true, written: true, existed: true };
  };
  ideStateDb.switchIdeStateIdentity = (_email, tok) => {
    capturedDbTok = tok;
    return { dbWritten: true, dbPath: '/mock/state.vscdb' };
  };
  seamless.seamlessSwitch = async (_acc, extTok) => {
    capturedSeamlessTok = extTok;
    return { success: true, message: 'ok' };
  };
  seamless.pushLiveIdentityUpdate = async () => ({ ok: true });

  const res = await switchOrch.switchAccount(mockCtx, 'dual-unified-primary@example.com', {
    usageTracker: { recordSwitch: () => {} },
    refreshAfterSwitch: () => {},
    pushAccounts: () => {},
    postMessage: () => {},
    onLogPanelUpdate: () => {},
  });
  assert.equal(res.ok, true, '切号应成功: ' + JSON.stringify(res));
  assert.equal(capturedDbTok?.refreshToken, '1//rt-legacy-1071', 'state.vscdb 应写 1071 与 IDE DKe(isGcpTos=false) 匹配');
  assert.equal(capturedDbTok?.isGcpTos, false);
  assert.equal(capturedSeamlessTok?.refreshToken, '1//rt-legacy-1071', 'seamlessSwitch 必须传入与 state.vscdb 一致的 1071，严禁传 884+isGcpTos=false 导致 52 分钟掉线');
  assert.equal(capturedSeamlessTok?.oauthClientKey, 'antigravity_personal');
  assert.equal(capturedGeminiCred?.refreshToken, '1//rt-unified-884', '~/.gemini 应写入 884 Unified');
  if (process.platform === 'win32') {
    assert.equal(capturedUnifiedCred?.refreshToken, '1//rt-unified-884', 'gemini:antigravity-unified 必须写入 884 Unified');
    assert.equal(capturedClassicCred?.token?.refresh_token, '1//rt-unified-884', '2.40+ 环境下 gemini:antigravity 经典槽也必须写入 884 避免 agy/LS 续期掉线');
  }
  accountStore.dispose();
  console.log('U8_DISPATCH_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
  fs.writeFileSync(u8RunnerPath, u8Code, 'utf8');
  try {
    const u8Out = execFileSync(process.execPath, [u8RunnerPath], {
      env: { ...process.env, KITE_SHARED_DIR: path.join(sandboxDir, 'u8-shared'), KITE_MASTER_KEY_FILE: '' },
      encoding: 'utf8',
    });
    gate('U8 双通道个人号 2.40+ 切号分槽对齐（IDE 内存/DB 统一 1071 + Win 双槽/Gemini 统一 884，杜绝 52 分钟掉线）', u8Out.includes('U8_DISPATCH_OK'), u8Out.trim());
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim().split('\n').slice(0, 6).join(' | ') : (err instanceof Error ? err.message : String(err));
    gate('U8 双通道个人号 2.40+ 切号分槽对齐（IDE 内存/DB 统一 1071 + Win 双槽/Gemini 统一 884，杜绝 52 分钟掉线）', false, detail);
  }
} finally {
  fs.rmSync(sandboxDir, { recursive: true, force: true });
}

console.log(`\n2.40+ Unified OAuth 门控结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
