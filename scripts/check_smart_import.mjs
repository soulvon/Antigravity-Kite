#!/usr/bin/env node
/**
 * 智能导入（文件选择 + 文本粘贴 + 正则自动识别）回归门控
 *
 * 覆盖：
 *   1. smartImportParser：UTF-8 BOM / 多分隔符（---、----、:、|、,、Tab、空格、k=v）/ 反序 / token 内含 -- / 密码与 2FA 剥离 / 去重统计
 *   2. JSON 全格式：数组 / 单对象 / Kite 导出包 / 嵌套 token（秒与毫秒时间戳） / NDJSON / 脱敏无 token 拦截 / 损坏 JSON 暴露
 *   3. 裸 refresh_token（缺邮箱）纯离线拦截并计入 missingEmailCount，绝不造假邮箱
 *   4. 隔离沙箱端到端：importFromText 与 importFromJsonFile（支持 .txt）AES-256-GCM 加密落盘、覆盖续期保标签、空输入/坏输入 Fail-Closed 抛错
 *   5. 侧栏 UI / 宿主消息 / [hidden] 与防明文残留契约全闭合
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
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

console.log('=== 智能导入回归门控 ===\n');

const parserPath = path.join(root, 'out', 'smartImportParser.js');
const parserExists = fs.existsSync(parserPath);
let parserMod = null;
if (parserExists) {
  try {
    parserMod = require2(parserPath);
  } catch (err) {
    console.error('  load smartImportParser failed:', err);
  }
}
const hasParserFn = !!parserMod && typeof parserMod.parseSmartAccountsInput === 'function';
gate(
  'M1 out/smartImportParser.js 存在并导出 parseSmartAccountsInput',
  hasParserFn,
  hasParserFn ? '' : (parserExists ? '未导出 parseSmartAccountsInput' : '缺少 out/smartImportParser.js')
);

if (parserMod && typeof parserMod.parseSmartAccountsInput === 'function') {
  const { parseSmartAccountsInput } = parserMod;

  // M2: 复杂文本格式（含 BOM、重复行、多分隔符、反序、token 在中间含 --、密码与 2FA、注释与表头）
  const rt1 = '1//03mockTokenAlpha-Segment_001-AAAABBBBCCCCDDDD1111';
  const rt2 = '1//03mockTokenBeta--DoubleDash_002-EEEEFFFF22223333';
  const rt3 = '1//03mockTokenGamma_003-GGGGHHHH4444555566667777';
  const rt4 = '1//03mockTokenDelta_004-IIIIJJJJ8888999900001111';
  const at4 = 'ya29.a0MockAccessTokenExample_1234567890abcdefghij';
  const rt5 = '1//03mockTokenEpsilon_005-KKKKLLLL1234567890abcd';
  const rtBare = '1//03mockBareTokenNoEmail_999-ZZZZYYYY111122223333';

  const textSample = [
    '\uFEFF# 导出清单注释',
    '// 另一行注释',
    'email,password,2fa,refresh_token',
    `alpha@example.com---passAlpha99---JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP---${rt1}`,
    `ALPHA@example.com---passAlpha99---JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP---${rt1}`,
    `alpha@example.com---passAlpha99---JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP---${rt1}`,
    `beta@example.com---${rt2}---passBeta88---MZXW6YTBOI======`,
    `${rt3}----gamma@example.com----secretPass`,
    `email=delta@example.com | refresh_token=${rt4} | access_token=${at4}`,
    `epsilon@example.com:${rt5}`,
    rtBare,
    'only-email@example.com---no-valid-token-here',
    'plain garbage line without anything',
  ].join('\r\n');

  const rText = parseSmartAccountsInput(textSample);
  const byEmail = new Map(rText.accounts.map((a) => [a.email.toLowerCase(), a]));
  const leakedSensitive = rText.accounts.some((a) => {
    const raw = JSON.stringify(a);
    return raw.includes('passAlpha99')
      || raw.includes('passBeta88')
      || raw.includes('JBSWY3DPEHPK3PXP')
      || raw.includes('secretPass');
  });

  gate(
    'M2 多分隔符文本智能正则提取（BOM/---/----/:/|/k=v/反序/token 内 --/去重/剥离密码与 2FA）',
    rText.format === 'text'
      && rText.accounts.length === 5
      && rText.duplicateInInput === 2
      && rText.missingEmailCount === 1
      && rText.missingTokenCount === 1
      && byEmail.get('alpha@example.com')?.refreshToken === rt1
      && byEmail.get('beta@example.com')?.refreshToken === rt2
      && byEmail.get('gamma@example.com')?.refreshToken === rt3
      && byEmail.get('delta@example.com')?.refreshToken === rt4
      && byEmail.get('delta@example.com')?.accessToken === at4
      && byEmail.get('epsilon@example.com')?.refreshToken === rt5
      && !leakedSensitive,
    JSON.stringify({
      format: rText.format,
      count: rText.accounts.length,
      dup: rText.duplicateInInput,
      noEmail: rText.missingEmailCount,
      noTok: rText.missingTokenCount,
      unmatched: rText.unmatchedCount,
      leakedSensitive,
    })
  );

  // M3: JSON 多结构兼容（导出包 / 嵌套 token / 秒与毫秒 expiry / 脱敏拦截 / 损坏 JSON / NDJSON）
  const secExp = Math.floor(Date.now() / 1000) + 3600;
  const msExp = Date.now() + 7200_000;
  const jsonExport = JSON.stringify({
    type: 'antigravity-kite-export',
    accounts: [
      { email: 'j1@example.com', refresh_token: rt1 },
      { email: 'j2@example.com', token: { access_token: at4, refresh_token: rt2, expiry_timestamp: secExp }, name: 'J2' },
      { email: 'j3@example.com', token: { access_token: at4, refresh_token: rt3, expiry_timestamp: msExp } },
      { email: 'masked-only@example.com', name: 'Masked' },
      { email: 'J1@EXAMPLE.COM', refresh_token: rt5 },
    ],
  });
  const rJson = parseSmartAccountsInput(jsonExport);
  const jMap = new Map(rJson.accounts.map((a) => [a.email.toLowerCase(), a]));
  const j2ExpMs = Date.parse(jMap.get('j2@example.com')?.expiresAt || '');
  const j3ExpMs = Date.parse(jMap.get('j3@example.com')?.expiresAt || '');

  const ndjsonSample = [
    JSON.stringify({ email: 'nd1@example.com', refresh_token: rt1 }),
    JSON.stringify({ email: 'nd2@example.com', token: { refresh_token: rt2, access_token: '' } }),
  ].join('\n');
  const rNdjson = parseSmartAccountsInput(ndjsonSample);

  const rBrokenJson = parseSmartAccountsInput('[{"email": "broken@example.com", "refresh_token": ');
  const rBareOnly = parseSmartAccountsInput(`${rtBare}\n`);

  gate(
    'M3 JSON 导出包 / 嵌套 token / NDJSON / 脱敏无 token 拦截 / 损坏 JSON 与纯裸 token 报错信息',
    rJson.format === 'json'
      && rJson.accounts.length === 3
      && rJson.duplicateInInput === 1
      && rJson.missingTokenCount === 1
      && jMap.get('j1@example.com')?.refreshToken === rt5
      && Math.abs(j2ExpMs - secExp * 1000) < 5000
      && Math.abs(j3ExpMs - msExp) < 5000
      && rNdjson.accounts.length === 2
      && rBrokenJson.accounts.length === 0
      && Boolean(rBrokenJson.jsonSyntaxError)
      && rBareOnly.accounts.length === 0
      && rBareOnly.missingEmailCount === 1,
    JSON.stringify({
      jsonCount: rJson.accounts.length,
      jDup: rJson.duplicateInInput,
      jNoTok: rJson.missingTokenCount,
      ndCount: rNdjson.accounts.length,
      brokenErr: rBrokenJson.jsonSyntaxError,
      bareNoEmail: rBareOnly.missingEmailCount,
    })
  );
} else {
  gate('M2 多分隔符文本智能正则提取', false, 'smartImportParser 不可用');
  gate('M3 JSON / NDJSON / 边界解析', false, 'smartImportParser 不可用');
}

// M4 & M5: 隔离沙箱端到端验证 importService.importFromText 与 importFromJsonFile(.txt)
const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kite-smart-import-test-'));
let selectedDialogPath = '';
let capturedFilters = null;
const vscodeStub = {
  env: { language: 'zh-CN' },
  workspace: { getConfiguration: () => ({ get: () => 'auto' }) },
  window: {
    showOpenDialog: async (opts) => {
      capturedFilters = opts?.filters || null;
      return selectedDialogPath ? [{ fsPath: selectedDialogPath }] : undefined;
    },
  },
  commands: { registerCommand: () => ({ dispose() {} }) },
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

process.env.KITE_SHARED_DIR = path.join(sandboxDir, 'shared');
delete process.env.KITE_MASTER_KEY_FILE;

try {
  const accountStore = require2(path.join(root, 'out', 'accountStore.js'));
  const importService = require2(path.join(root, 'out', 'importService.js'));
  accountStore.init({ globalStorageUri: { fsPath: path.join(sandboxDir, 'legacy') } });

  const hasImportFromText = typeof importService.importFromText === 'function';
  gate('M4 importService 导出 importFromText', hasImportFromText);

  if (hasImportFromText) {
    const rtA1 = '1//03sandboxAlphaToken_111111111111111111111111';
    const rtA2 = '1//03sandboxAlphaToken_222222222222222222222222';
    const rtB1 = '1//03sandboxBetaToken__333333333333333333333333';

    const txtFile = path.join(sandboxDir, 'accounts.txt');
    fs.writeFileSync(
      txtFile,
      [
        `sandbox.a@example.com---pass123---ABCDEF234567ABCDEF234567ABCDEF23---${rtA1}`,
        `sandbox.a@example.com---pass123---ABCDEF234567ABCDEF234567ABCDEF23---${rtA1}`,
        `sandbox.b@example.com---pass456---ZYXWVU765432ZYXWVU765432ZYXWVU76---${rtB1}`,
      ].join('\n'),
      'utf8'
    );

    selectedDialogPath = txtFile;
    const fileRes = await importService.importFromJsonFile();
    const filterExts = Object.values(capturedFilters || {}).flat();
    const diskText = fs.readFileSync(path.join(sandboxDir, 'shared', 'accounts.json'), 'utf8');

    // 给 sandbox.a 打标签，然后用文本粘贴新 RT 覆盖续期
    accountStore.update('sandbox.a@example.com', { tags: ['测试池'], accessToken: 'ya29.stale-old' });
    const textRes = importService.importFromText(
      `SANDBOX.A@example.com:${rtA2}\nsandbox.b@example.com---${rtB1}`
    );
    const updatedA = accountStore.getByEmail('sandbox.a@example.com');

    // Fail-Closed：空输入、损坏 JSON、纯裸 token 必须抛错
    const mustThrow = (fn) => {
      try {
        fn();
        return false;
      } catch {
        return true;
      }
    };
    const emptyThrows = mustThrow(() => importService.importFromText('   '));
    const badJsonThrows = mustThrow(() => importService.importFromText('[{"email":'));
    const bareThrows = mustThrow(() => importService.importFromText('1//03onlyBareTokenWithoutEmail1234567890'));

    gate(
      'M5 沙箱端到端：选 .txt 文件导入 + 静态加密零明文 + 文本粘贴覆盖续期保标签 + Fail-Closed 抛错',
      filterExts.includes('txt')
        && filterExts.includes('json')
        && fileRes.imported === 2
        && fileRes.added === 2
        && fileRes.duplicateInInput === 1
        && !diskText.includes(rtA1)
        && !diskText.includes('pass123')
        && !diskText.includes('ABCDEF234567')
        && textRes.imported === 1
        && textRes.updated === 1
        && textRes.skipped === 1
        && updatedA?.refreshToken === rtA2
        && updatedA?.accessToken === ''
        && JSON.stringify(updatedA?.tags) === JSON.stringify(['测试池'])
        && emptyThrows
        && badJsonThrows
        && bareThrows,
      JSON.stringify({ fileRes, textRes, filterExts, emptyThrows, badJsonThrows, bareThrows })
    );
  } else {
    gate('M5 沙箱端到端导入验证', false, 'importFromText 未导出');
  }
} finally {
  Module._load = origLoad;
  fs.rmSync(sandboxDir, { recursive: true, force: true });
}

// M6: 前后端 UI 与协议契约检查
const sidebarHtml = fs.readFileSync(path.join(root, 'resources', 'webview', 'sidebar.html'), 'utf8');
const sidebarJs = fs.readFileSync(path.join(root, 'resources', 'webview', 'sidebar.js'), 'utf8');
const sidebarProvider = fs.readFileSync(path.join(root, 'src', 'sidebarProvider.ts'), 'utf8');

const uiContractOk = sidebarHtml.includes('id="smartImportModal" class="modal-overlay" hidden')
  && sidebarHtml.includes('id="smartImportFileBtn"')
  && sidebarHtml.includes('id="smartImportInput"')
  && sidebarHtml.includes('id="smartImportSummary"')
  && sidebarHtml.includes('id="smartImportError"')
  && sidebarHtml.includes('id="smartImportClearBtn"')
  && sidebarHtml.includes('id="smartImportCancelBtn"')
  && sidebarHtml.includes('id="smartImportSubmitBtn"')
  && sidebarJs.includes("type: 'importFromText'")
  && sidebarJs.includes("type: 'importFromJsonFile'")
  && sidebarProvider.includes("case 'importFromText':")
  && !/\bonclick\s*=/.test(sidebarHtml);

gate('M6 智能导入弹窗前后端 DOM / 消息 / hidden 属性与零内联 onclick 契约闭合', uiContractOk);

console.log(`\n智能导入门控结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
