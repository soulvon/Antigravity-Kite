(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const I18N = window.__KITE_I18N__ || {};
  const $ = (id) => document.getElementById(id);
  const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
  const l = (key, ...args) => args.reduce((s, a, i) => s.split('{' + i + '}').join(String(a)), I18N[key] !== undefined ? I18N[key] : key);

  let privacyMode = false, activeTab = 'overview', currentEmail = '', liveContext = null;
  let overviewData = [], poolMetrics = null, quotaHistory = [], switchEvents = [], accountTags = {};
  let ledgerData = null, ledgerError = '', activeFilteredView = null;
  let tokenDisplayMode = 'weighted', tokenSourceFilter = 'all', tokenProjectFilter = 'all', tokenAccountFilter = 'all';
  let lowCacheOnly = false, sessionSearch = '', sessionSort = 'recent', showUntaggedModels = false, selectedHeatDate = '';
  let quotaRange = '24h', quotaPool = 'min', quotaDirection = 'all', quotaPage = 1;
  let seriesInitialized = false, clearConfirmPending = false, clearConfirmTimer = null, toastTimer = null, logDataSeq = 0;
  const expandedSessionIds = new Set(), enabledSeriesEmails = new Set(), userToggledSeries = new Set(), busyActions = new Map();
  const QUOTA_PAGE_SIZE = 20;
  const CHART_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#06b6d4', '#f87171', '#ec4899', '#84cc16', '#f97316'];
  const fingerprints = { live: '', pool: '', matrix: '', ledger: '', quotaChart: '', quotaTable: '' };
  let quotaFilterCache = { key: '', src: null, tagsRef: null, rows: [] };
  let heatDaysByIdx = [], dailyBarsData = [], quotaDotMeta = [], quotaSwMeta = [];

  function maskEmail(em) {
    if (!privacyMode || !em) return em || '';
    const at = em.indexOf('@');
    if (at <= 0) return em.slice(0, 2) + '***';
    const name = em.slice(0, at);
    return (name.length <= 2 ? name[0] + '***' : name.slice(0, 2) + '***' + name.slice(-1)) + '@***';
  }

  const esc = (str) => String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const pad2 = (n) => (n < 10 ? '0' + n : String(n));
  const toneByPct = (p) => (p == null ? 'dim' : p >= 50 ? 'ok' : p >= 20 ? 'warn' : 'danger');
  const tileHtml = (lbl, val, cls = '') => `<div class="lp-metric-tile"><div class="lp-metric-label">${esc(lbl)}</div><div class="lp-metric-val${cls ? ' ' + cls : ''}">${esc(val)}</div></div>`;

  function fmtCompact(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '0';
    if (v >= 1e9) return (v / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
    if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(v));
  }

  function fmtUsd(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '$0.00';
    return v < 0.01 ? '<$0.01' : '$' + v.toFixed(v >= 100 ? 1 : 2);
  }

  function formatTierLabel(tierId) {
    if (!tierId) return '';
    const s = String(tierId), low = s.toLowerCase(), mult = /(\d+x)/i.exec(s);
    if (low.includes('ultra') || low.includes('helium')) return 'Ultra' + (mult ? ' ' + mult[1] : '');
    if (low.includes('plus')) return 'Plus';
    if (low.includes('free') || low.includes('starter')) return 'Free';
    if (low.includes('pro') || low.includes('premium') || low.includes('advanced')) return 'Pro';
    if (low.includes('trial')) return 'Trial';
    if (low.includes('enterprise') || low.includes('standard') || low.includes('business') || low.startsWith('gcp_') || low.includes('vertex')) return 'Enterprise';
    return low.includes('team') ? 'Team' : s;
  }

  function fmtShortDateTime(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function prettifyModelName(raw) {
    const s = String(raw || '').trim();
    if (!s || s === 'untagged' || (/[A-Z]/.test(s) && !s.startsWith('MODEL_'))) return s;
    return s.replace(/^models\//i, '').replace(/^MODEL_(GOOGLE_|ANTHROPIC_|VERTEX_)?/i, '').split(/[-_]+/).filter(Boolean)
      .map((w) => (w === 'gpt' ? 'GPT' : w === 'oss' ? 'OSS' : w[0].toUpperCase() + w.slice(1))).join(' ');
  }

  const getEntryPoolVal = (e, pool) => (pool !== 'min' && e.pools && typeof e.pools[pool] === 'number' ? e.pools[pool] : e.remaining);
  const formatPoolLabel = (pool) => (pool === 'claude' ? 'Claude' : pool === 'gemini' ? 'Gemini' : pool === 'argon' ? 'Gemini 4' : l('poolMin'));

  function showToast(msg, ms = 2600) {
    const el = $('lpToast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }

  function showFloatingTip(x, y, title, rows) {
    const tip = $('lpFloatingTip');
    if (!tip) return;
    tip.innerHTML = `<div class="lp-tip-title">${esc(title)}</div>` + rows.map((r) => `<div class="lp-tip-row">${esc(r)}</div>`).join('');
    tip.hidden = false;
    const rect = tip.getBoundingClientRect();
    tip.style.left = Math.min(window.innerWidth - rect.width - 12, Math.max(12, x + 12)) + 'px';
    tip.style.top = (y - rect.height - 12 > 8 ? y - rect.height - 12 : Math.min(window.innerHeight - rect.height - 12, y + 16)) + 'px';
  }
  const hideFloatingTip = () => { const tip = $('lpFloatingTip'); if (tip) tip.hidden = true; };

  function startBusyAction(key, btn, label) {
    stopBusyAction(key);
    const lblEl = btn ? (btn.querySelector('span') || btn) : null;
    const origText = lblEl ? lblEl.textContent : '';
    if (btn) { btn.disabled = true; btn.classList.add('lp-is-busy'); if (label && lblEl) lblEl.textContent = label; }
    busyActions.set(key, { btn, lblEl, origText, timer: setTimeout(() => { stopBusyAction(key); showToast(l('actionTimeout'), 5000); }, 30_000) });
  }
  function stopBusyAction(key) {
    const e = busyActions.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    if (e.btn) { e.btn.disabled = false; e.btn.classList.remove('lp-is-busy'); if (e.origText && e.lblEl) e.lblEl.textContent = e.origText; }
    busyActions.delete(key);
  }

  function safeRender(targetId, fn) {
    try { fn(); }
    catch (err) {
      const el = $(targetId);
      if (el) el.innerHTML = `<div class="lp-error-box">${esc(l('renderErr', err && err.message ? err.message : String(err)))}</div>`;
    }
  }

  function updateCurrentPill() {
    const pill = $('lpCurrentAccountPill');
    if (!pill) return;
    pill.hidden = !currentEmail;
    if (currentEmail) pill.textContent = maskEmail(currentEmail);
  }
  const updatePrivacyButton = () => { const b = $('lpPrivacyBtn'); if (b) b.classList.toggle('lp-btn-active', privacyMode); };

  function switchTab(tabName) {
    activeTab = ['overview', 'tokens', 'quota'].includes(tabName) ? tabName : 'overview';
    document.querySelectorAll('.lp-tab').forEach((el) => el.classList.toggle('active', el.getAttribute('data-tab') === activeTab));
    for (const [k, id] of [['overview', 'lpOverviewPane'], ['tokens', 'lpTokensPane'], ['quota', 'lpQuotaPane']]) {
      const p = $(id);
      if (p) p.hidden = k !== activeTab;
    }
    hideFloatingTip();
    renderVisibleTab();
  }

  function renderVisibleTab(force = false) {
    if (activeTab === 'overview') {
      safeRender('lpLiveBody', () => renderLiveSection(force));
      safeRender('lpPoolKpis', () => renderPoolSummarySection(force));
      safeRender('lpOverviewBody', () => renderPoolMatrixSection(force));
    } else if (activeTab === 'tokens') {
      safeRender('lpTokenKpis', () => renderTokensTab(force));
    } else {
      safeRender('lpQuotaChartBox', () => renderQuotaChart(force));
      safeRender('lpQuotaBody', () => renderQuotaTable(force));
    }
  }

  // ── Tab 1: 实时上下文 + 号池摘要 + 配额矩阵 ──
  function renderLiveSection(force = false) {
    const body = $('lpLiveBody'), badge = $('lpLiveStatusBadge');
    if (!body || !badge) return;
    const fp = JSON.stringify(liveContext ? { ...liveContext, updatedAt: 0 } : null);
    if (!force && fp === fingerprints.live) return;
    fingerprints.live = fp;

    if (!liveContext) {
      badge.className = 'lp-badge'; badge.textContent = l('liveIdle');
      body.innerHTML = `<div class="lp-empty-box"><div>${esc(l('liveNoSession'))}</div><div class="lp-meta-text">${esc(l('liveNoSessionSub'))}</div></div>`;
      return;
    }
    badge.className = liveContext.isRunning ? 'lp-badge ok' : 'lp-badge';
    badge.textContent = liveContext.isRunning ? l('liveRunning') : l('liveIdle');

    const hasPct = liveContext.percent != null;
    const pct = hasPct ? Math.min(100, Math.max(0, liveContext.percent)) : 0;
    const rawPctText = hasPct ? `${liveContext.percent.toFixed(1).replace(/\.0$/, '')}%` : '--';
    const ringColor = pct >= 90 ? 'var(--lp-danger)' : pct >= 70 ? 'var(--lp-warn)' : 'var(--lp-ok)';
    const r = 62, circ = 2 * Math.PI * r, offset = circ * (1 - pct / 100);
    const usedText = liveContext.usedTokens != null ? fmtCompact(liveContext.usedTokens) : '--';
    const budgetText = liveContext.budgetTokens != null ? fmtCompact(liveContext.budgetTokens) : '--';

    const cCache = Math.max(0, Number(liveContext.cacheReadTokens || 0));
    const cInput = Math.max(0, Number(liveContext.inputTokens || 0));
    const cOutput = Math.max(0, Number(liveContext.outputTokens || 0));
    const cThink = Math.max(0, Number(liveContext.thinkingTokens || 0));
    const cSum = cCache + cInput + cOutput + cThink;
    const segHtml = cSum > 0
      ? `<div class="lp-stacked-wrap"><div class="lp-stacked-bar">${[['cache', cCache], ['input', cInput], ['output', cOutput], ['think', cThink]].filter(([, v]) => v > 0).map(([k, v]) => `<div class="lp-seg-${k}" style="width:${(v / cSum) * 100}%"></div>`).join('')}</div><div class="lp-legend-row"><span class="lp-legend-item"><span class="lp-dot lp-seg-cache"></span>Cache ${fmtCompact(cCache)}</span><span class="lp-legend-item"><span class="lp-dot lp-seg-input"></span>Input ${fmtCompact(cInput)}</span><span class="lp-legend-item"><span class="lp-dot lp-seg-output"></span>Output ${fmtCompact(cOutput)}</span>${cThink > 0 ? `<span class="lp-legend-item"><span class="lp-dot lp-seg-think"></span>Thinking ${fmtCompact(cThink)}</span>` : ''}</div></div>`
      : '';

    const compactRem = liveContext.remainingToCompactTokens;
    const compactBadge = typeof compactRem === 'number'
      ? (compactRem > 0 ? `<span class="lp-badge ${compactRem < 40000 ? 'warn' : ''}">${esc(l('compactRemainBadge', fmtCompact(compactRem)))}</span>` : `<span class="lp-badge danger">${esc(l('compactDueBadge'))}</span>`) : '';
    const subBadge = (liveContext.activeSubagents || 0) > 0 ? `<span class="lp-badge info">${esc(l('subagentsBadge', liveContext.activeSubagents))}</span>` : '';
    const turnHtml = (liveContext.turnStepCount || 0) > 1
      ? `<div class="lp-live-turn-bar">${esc(l('turnCompareFmt', liveContext.turnStepCount, fmtCompact(liveContext.turnThinkingTokens || 0), fmtCompact(liveContext.turnResponseTokens || 0), liveContext.turnDurationSec || 0))}</div>` : '';
    const bdGroups = Array.isArray(liveContext.breakdownGroups) ? liveContext.breakdownGroups.filter((g) => g && Number(g.tokens) > 0).slice(0, 4) : [];
    const bdHtml = bdGroups.length ? `<div class="lp-live-breakdown"><span class="lp-meta-text">${esc(l('liveBreakdownTitle'))}:</span>${bdGroups.map((g) => `<span class="lp-badge">${esc(g.label)} ${esc(fmtCompact(g.tokens))}</span>`).join('')}</div>` : '';

    body.innerHTML = `<div class="lp-live-session-meta"><span class="lp-live-conv-name" title="${esc(liveContext.title || liveContext.cascadeId || '')}">${esc(liveContext.title || String(liveContext.cascadeId || '').slice(0, 8))}</span><div class="lp-filter-group">${liveContext.isEstimated ? `<span class="lp-badge warn">${esc(l('liveEstimated'))}</span>` : ''}${compactBadge}${subBadge}${liveContext.modelName ? `<span class="lp-live-model-chip">${esc(prettifyModelName(liveContext.modelName))}</span>` : ''}</div></div>`
      + `<div class="lp-live-split"><div class="lp-ring-box" title="${esc(l('liveUsedBudget', usedText, budgetText))}"><svg class="lp-ring-svg" width="152" height="152" viewBox="0 0 152 152"><circle class="lp-ring-track" cx="76" cy="76" r="${r}"></circle><circle class="lp-ring-fill" cx="76" cy="76" r="${r}" stroke="${ringColor}" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"></circle></svg><div class="lp-ring-center"><div class="lp-ring-pct">${esc(rawPctText)}</div><div class="lp-ring-sub">${esc(usedText)}/${esc(budgetText)}</div></div></div>`
      + `<div class="lp-speed-grid">${tileHtml(l('liveStreamingSpeed'), liveContext.streamingTps != null ? `${liveContext.streamingTps} tok/s` : '--', 'lp-c-ok')}${tileHtml(l('liveOverallSpeed'), liveContext.tps != null ? `${liveContext.tps} tok/s` : '--')}${tileHtml(l('liveTtft'), liveContext.ttftSec != null ? `${liveContext.ttftSec}s` : '--')}${tileHtml(l('liveDuration'), liveContext.durationSec != null ? `${liveContext.durationSec}s` : '--')}</div></div>${turnHtml}${bdHtml}${segHtml}`;
  }

  function renderPoolSummarySection(force = false) {
    const kpisEl = $('lpPoolKpis'), bestEl = $('lpBestPicks'), dateEl = $('lpPoolDateBadge');
    if (!kpisEl || !bestEl) return;
    const fp = JSON.stringify({ poolMetrics, overviewData, privacyMode });
    if (!force && fp === fingerprints.pool) return;
    fingerprints.pool = fp;

    const pm = poolMetrics || { totalAccounts: 0, healthyCount: 0, totalCredits: 0, avgRemainingPct: null, totalSwitches: 0, totalRefreshes: 0, date: '' };
    if (dateEl) dateEl.textContent = pm.date || '';
    const hasCredits = (pm.totalCredits || 0) > 0;
    const secondVal = hasCredits ? fmtCompact(pm.totalCredits) : (pm.avgRemainingPct != null ? `${pm.avgRemainingPct}%` : '--');
    kpisEl.innerHTML = tileHtml(l('poolHealthyCount'), `${pm.healthyCount} / ${pm.totalAccounts}`, 'lp-c-ok')
      + tileHtml(hasCredits ? l('poolTotalCredits') : l('poolAvgQuota'), secondVal, hasCredits ? '' : 'lp-c-' + toneByPct(pm.avgRemainingPct))
      + tileHtml(l('poolSwitchesToday'), pm.totalSwitches)
      + tileHtml(l('poolRefreshesToday'), pm.totalRefreshes);

    const usable = overviewData.filter((a) => !a.disabled && a.healthStatus !== 'banned' && a.healthStatus !== 'auth_invalid');
    const rowsHtml = [['claude', 'Claude'], ['gemini', 'Gemini'], ['argon', 'Gemini 4']].map(([key, label]) => {
      let best = null, bestPct = -1;
      for (const a of usable) {
        const val = a.pools && a.pools[key] && a.pools[key].minPct;
        if (typeof val === 'number' && val > bestPct) { bestPct = val; best = a; }
      }
      if (!best) return `<div class="lp-best-row"><span class="lp-best-pool">${esc(label)}</span><span class="lp-meta-text">${esc(l('poolNoPick'))}</span></div>`;
      const act = best.isCurrent ? `<span class="lp-badge info">${esc(l('currentTag'))}</span>` : `<button class="lp-btn lp-btn-sm lp-switch-trigger" type="button" data-email="${esc(best.email)}">${esc(l('switchBtn'))}</button>`;
      return `<div class="lp-best-row"><div class="lp-best-info"><span class="lp-best-pool">${esc(label)}</span><span class="lp-best-email">${esc(maskEmail(best.email))}</span></div><div class="lp-best-right"><span class="lp-best-pct lp-c-${toneByPct(bestPct)}">${bestPct}%</span>${act}</div></div>`;
    }).join('');
    bestEl.innerHTML = `<div class="lp-meta-text">${esc(l('poolBestTitle'))}</div>${rowsHtml}`;
  }

  function renderPoolMatrixSection(force = false) {
    const tbody = $('lpOverviewBody'), countEl = $('lpOverviewCount'), creditsTh = $('lpColCreditsTh');
    if (!tbody) return;
    const hasAnyCredits = overviewData.some((a) => typeof a.availableAICredits === 'number' && a.availableAICredits > 0);
    if (creditsTh) creditsTh.hidden = !hasAnyCredits;
    const search = ($('lpOverviewSearch')?.value || '').trim().toLowerCase();
    const sortBy = $('lpOverviewSort')?.value || 'default';
    const fp = JSON.stringify({ overviewData, search, sortBy, privacyMode, hasAnyCredits });
    if (!force && fp === fingerprints.matrix) return;
    fingerprints.matrix = fp;

    let rows = overviewData.filter((a) => !search || a.email.toLowerCase().includes(search) || maskEmail(a.email).toLowerCase().includes(search) || (a.tags || []).some((t) => t.toLowerCase().includes(search)));
    if (sortBy !== 'default') {
      rows = [...rows].sort((a, b) => sortBy === 'credits'
        ? (b.availableAICredits ?? -1) - (a.availableAICredits ?? -1)
        : ((b.pools?.[sortBy]?.minPct ?? -1) - (a.pools?.[sortBy]?.minPct ?? -1)));
    }
    if (countEl) countEl.textContent = l('countUnit', rows.length);
    if (!rows.length) { tbody.innerHTML = `<tr><td colspan="${hasAnyCredits ? 8 : 7}"><div class="lp-empty-box">${esc(l('noAccounts'))}</div></td></tr>`; return; }

    const renderPoolCell = (pool) => {
      if (!pool || pool.minPct == null) return '<span class="lp-c-dim">--</span>';
      const tone = toneByPct(pool.minPct), sub = [];
      if (pool.fivePct != null && pool.weeklyPct != null && pool.fivePct !== pool.weeklyPct) sub.push(`5h:${pool.fivePct}% / W:${pool.weeklyPct}%`);
      if (pool.resetHint) sub.push(pool.resetHint);
      return `<div class="lp-pool-cell"><div class="lp-pool-top"><div class="lp-mini-bar"><div class="lp-mini-fill ${tone}" style="width:${pool.minPct}%"></div></div><span class="lp-c-${tone}">${pool.minPct}%</span></div>${sub.length ? `<div class="lp-meta-text">${esc(sub.join(' · '))}</div>` : ''}</div>`;
    };
    const healthMap = { ok: ['ok', l('healthOk')], banned: ['danger', l('healthBanned')], auth_invalid: ['danger', l('healthAuthInvalid')], unreachable: ['warn', l('healthUnreachable')] };

    tbody.innerHTML = rows.map((row) => {
      const prettyTier = formatTierLabel(row.tierId);
      const hp = row.disabled ? ['', l('disabledTag')] : (healthMap[row.healthStatus] || ['', l('healthUnknown')]);
      const switchBtn = row.isCurrent || row.disabled ? '' : `<button class="lp-btn lp-btn-sm lp-switch-trigger" type="button" data-email="${esc(row.email)}">${esc(l('switchBtn'))}</button>`;
      const refreshBtn = `<button class="lp-btn lp-btn-sm lp-refresh-one-trigger" type="button" data-email="${esc(row.email)}">${esc(l('refreshOneBtn'))}</button>`;
      const creditsTd = hasAnyCredits ? `<td>${typeof row.availableAICredits === 'number' && row.availableAICredits > 0 ? esc(l('creditsUnit', fmtCompact(row.availableAICredits))) : '<span class="lp-c-dim">--</span>'}</td>` : '';
      return `<tr class="${row.isCurrent ? 'lp-row-current' : ''}"><td><div class="lp-acct-cell"><span class="lp-acct-email" title="${esc(maskEmail(row.email))}">${esc(maskEmail(row.email))}</span>${prettyTier ? `<span class="lp-badge">${esc(prettyTier)}</span>` : ''}${row.isCurrent ? `<span class="lp-badge info">${esc(l('currentTag'))}</span>` : ''}</div></td>`
        + `<td><span class="lp-badge ${hp[0]}" title="${esc(row.healthDetail || row.usageError || '')}">${esc(hp[1])}</span></td>`
        + `<td>${renderPoolCell(row.pools?.claude)}</td><td>${renderPoolCell(row.pools?.gemini)}</td><td>${renderPoolCell(row.pools?.argon)}</td>${creditsTd}<td>${row.switchCount || 0}</td><td><div class="lp-row-actions">${switchBtn}${refreshBtn}</div></td></tr>`;
    }).join('');
  }

  // ── Tab 2: Token 账本与金字塔下钻 ──
  function pickTokenSum(b) {
    if (!b) return 0;
    if (tokenDisplayMode === 'net') return (b.input || 0) + (b.output || 0);
    if (tokenDisplayMode === 'weighted') return b.weighted ?? Math.round((b.input || 0) + 0.1 * (b.cacheRead || 0) + 6 * (b.output || 0));
    if (tokenDisplayMode === 'usd') return b.costUsd || 0;
    return b.total ?? ((b.input || 0) + (b.cacheRead || 0) + (b.output || 0));
  }
  const fmtModeVal = (b) => { const v = pickTokenSum(b); return tokenDisplayMode === 'usd' ? fmtUsd(v) : fmtCompact(v); };

  function shiftDateStr(dateStr, delta) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d + delta);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  }

  function syncTokenFilterDropdowns() {
    if (!ledgerData) return;
    const pSel = $('lpProjectFilter'), aSel = $('lpAccountFilter');
    if (pSel) {
      const projs = ledgerData.projects || [];
      pSel.innerHTML = `<option value="all">${esc(l('projAll'))}</option>` + projs.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      tokenProjectFilter = pSel.value = projs.includes(tokenProjectFilter) ? tokenProjectFilter : 'all';
    }
    if (aSel) {
      const accts = ledgerData.accounts || [];
      const hasUnattr = (ledgerData.slices || []).some((s) => s.account === 'unattributed');
      const cur = tokenAccountFilter;
      const list = cur !== 'all' && cur !== 'unattributed' && !accts.includes(cur) && overviewData.some((a) => a.email.toLowerCase() === cur.toLowerCase()) ? [...accts, cur] : accts;
      aSel.innerHTML = `<option value="all">${esc(l('acctAll'))}</option>` + list.map((em) => `<option value="${esc(em)}">${esc(maskEmail(em))}</option>`).join('') + (hasUnattr ? `<option value="unattributed">${esc(l('acctUnattributed'))}</option>` : '');
      tokenAccountFilter = aSel.value = (cur === 'unattributed' && hasUnattr) || list.includes(cur) ? cur : 'all';
    }
  }

  const matchesSlice = (s, date) => (tokenSourceFilter === 'all' || s.source === tokenSourceFilter) && (tokenProjectFilter === 'all' || s.project === tokenProjectFilter) && (tokenAccountFilter === 'all' || s.account === tokenAccountFilter) && (!date || s.date === date);

  function computeFilteredLedgerView() {
    const todayKey = ledgerData.todayKey;
    const isUnfiltered = tokenSourceFilter === 'all' && tokenProjectFilter === 'all' && tokenAccountFilter === 'all';
    const hasDim = !isUnfiltered || !!selectedHeatDate;
    let totals = ledgerData.totals, heatmapDays = ledgerData.heatmapDays || [], daily30 = ledgerData.daily30 || [];
    const addCore = (dst, src) => { dst.input += src.input; dst.cacheRead += src.cacheRead; dst.output += src.output; dst.weighted += src.weighted; dst.steps += src.steps; dst.costUsd += src.costUsd; };
    const withShares = (list) => {
      const sum = list.reduce((a, x) => a + pickTokenSum(x), 0);
      return list.map((x) => ({ ...x, sharePct: sum > 0 ? Math.round((pickTokenSum(x) / sum) * 1000) / 10 : 0 })).sort((a, b) => pickTokenSum(b) - pickTokenSum(a));
    };

    if (!isUnfiltered && Array.isArray(ledgerData.slices)) {
      const dayAccMap = new Map();
      for (const s of ledgerData.slices) {
        if (!matchesSlice(s, '')) continue;
        let d = dayAccMap.get(s.date);
        if (!d) { d = { date: s.date, input: 0, cacheRead: 0, output: 0, weighted: 0, total: 0, steps: 0, costUsd: 0, savedByCacheUsd: 0 }; dayAccMap.set(s.date, d); }
        addCore(d, s); d.total += s.input + s.cacheRead + s.output; d.savedByCacheUsd += s.savedUsd;
      }
      const key7d = shiftDateStr(todayKey, -6), key30d = shiftDateStr(todayKey, -29);
      const mkB = () => ({ input: 0, cacheRead: 0, output: 0, weighted: 0, total: 0, steps: 0, cacheHitPct: 0, costUsd: 0, savedByCacheUsd: 0 });
      const addB = (b, d) => { addCore(b, d); b.total += d.total; b.savedByCacheUsd += d.savedByCacheUsd; };
      const finB = (b) => { const pt = b.input + b.cacheRead; b.cacheHitPct = pt > 0 ? Math.round((b.cacheRead / pt) * 1000) / 10 : 0; return b; };
      const todayB = mkB(), b7 = mkB(), b30 = mkB(), bAll = mkB();
      for (const [dk, d] of dayAccMap) {
        addB(bAll, d);
        if (dk >= key30d && dk <= todayKey) addB(b30, d);
        if (dk >= key7d && dk <= todayKey) addB(b7, d);
        if (dk === todayKey) addB(todayB, d);
      }
      totals = { today: finB(todayB), last7d: finB(b7), last30d: finB(b30), allTime: finB(bAll) };
      const mapDay = (orig) => ({ ...orig, ...(dayAccMap.get(orig.date) || { input: 0, cacheRead: 0, output: 0, weighted: 0, total: 0, steps: 0, costUsd: 0 }), topModel: '', topModelDisplay: '' });
      heatmapDays = heatmapDays.map(mapDay); daily30 = daily30.map(mapDay);
    }

    let rawScenarios = ledgerData.scenarios || [];
    if (hasDim && Array.isArray(ledgerData.scenarioSlices)) {
      const scMap = new Map();
      for (const sl of ledgerData.scenarioSlices) {
        if (!matchesSlice(sl, selectedHeatDate)) continue;
        let cur = scMap.get(sl.scenario);
        if (!cur) { cur = { key: sl.scenario, input: 0, cacheRead: 0, output: 0, weighted: 0, costUsd: 0, steps: 0 }; scMap.set(sl.scenario, cur); }
        addCore(cur, sl);
      }
      rawScenarios = Array.from(scMap.values());
    }
    const scenarios = withShares(rawScenarios);

    const metaByKey = new Map();
    for (const m of (ledgerData.models || [])) metaByKey.set(m.model === 'untagged' ? 'untagged' : String(m.displayName || m.model || '').toLowerCase(), m);
    let rawModels = ledgerData.models || [];
    if (hasDim && Array.isArray(ledgerData.modelSlices)) {
      const mMap = new Map();
      for (const sl of ledgerData.modelSlices) {
        if (!matchesSlice(sl, selectedHeatDate)) continue;
        let cur = mMap.get(sl.modelKey);
        if (!cur) {
          const base = metaByKey.get(sl.modelKey);
          cur = { model: base ? base.model : sl.modelKey, displayName: base ? base.displayName : sl.modelKey, family: base ? base.family : 'other', routes: base ? base.routes : [sl.modelKey], input: 0, cacheRead: 0, output: 0, weighted: 0, total: 0, steps: 0, costUsd: 0, avgStreamingTps: base ? base.avgStreamingTps : null, avgTtftSec: base ? base.avgTtftSec : null, speedSamples: base ? base.speedSamples : 0 };
          mMap.set(sl.modelKey, cur);
        }
        addCore(cur, sl); cur.total += sl.input + sl.cacheRead + sl.output;
      }
      rawModels = Array.from(mMap.values());
    }
    return { totals, heatmapDays, daily30, scenarios, models: withShares(rawModels) };
  }

  function renderActiveFilterChips() {
    const el = $('lpActiveFilterChips');
    if (!el) return;
    const chips = [];
    const chip = (key, txt) => `<button type="button" class="lp-filter-chip" data-clear="${key}">${esc(txt)} <span aria-hidden="true">×</span></button>`;
    if (tokenSourceFilter !== 'all') chips.push(chip('source', l('filterTagSource', tokenSourceFilter === 'desktop' ? l('srcDesktop') : 'CLI')));
    if (tokenProjectFilter !== 'all') chips.push(chip('project', l('filterTagProject', tokenProjectFilter)));
    if (tokenAccountFilter !== 'all') chips.push(chip('account', l('filterTagAccount', tokenAccountFilter === 'unattributed' ? l('acctUnattributed') : maskEmail(tokenAccountFilter))));
    if (selectedHeatDate) chips.push(chip('date', l('filterTagDate', selectedHeatDate)));
    el.hidden = chips.length === 0;
    el.innerHTML = chips.length ? chips.join('') + `<button type="button" class="lp-btn lp-btn-sm" data-clear="all">${esc(l('filterResetAll'))}</button>` : '';
  }

  function renderTokensTab(force = false) {
    const kpiEl = $('lpTokenKpis'), metaEl = $('lpLedgerMeta');
    if (!kpiEl) return;
    if (ledgerError && !ledgerData) { kpiEl.innerHTML = `<div class="lp-error-box" style="grid-column:1/-1">${esc(ledgerError)}</div>`; return; }
    if (!ledgerData) { kpiEl.innerHTML = `<div class="lp-skeleton" style="grid-column:1/-1">${esc(l('ledgerLoading'))}</div>`; return; }

    syncTokenFilterDropdowns();
    renderActiveFilterChips();
    const fp = JSON.stringify({ scannedAt: ledgerData.scannedAt, tokenDisplayMode, tokenSourceFilter, tokenProjectFilter, tokenAccountFilter, selectedHeatDate, showUntaggedModels, lowCacheOnly, sessionSearch, sessionSort, expanded: Array.from(expandedSessionIds), privacyMode });
    if (!force && fp === fingerprints.ledger) return;
    fingerprints.ledger = fp;
    if (metaEl) metaEl.textContent = l('ledgerMetaInfo', ledgerData.totalSessions, ledgerData.scanElapsedMs);

    activeFilteredView = computeFilteredLedgerView();
    const t = activeFilteredView.totals;
    const dayRec = selectedHeatDate ? (activeFilteredView.heatmapDays || []).find((d) => d.date === selectedHeatDate) : null;
    const dayCacheHit = dayRec ? (dayRec.input + dayRec.cacheRead > 0 ? Math.round((dayRec.cacheRead / (dayRec.input + dayRec.cacheRead)) * 1000) / 10 : 0) : t.today.cacheHitPct;
    const savedTag = (v) => ((v || 0) > 0.01 ? ' · ' + l('cacheSavedFmt', fmtUsd(v)) : '');

    const kpis = [
      { hero: true, label: selectedHeatDate ? l('selectedDayFmt', selectedHeatDate) : l('kpiToday'), val: dayRec ? fmtModeVal(dayRec) : fmtModeVal(t.today), costUsd: dayRec ? (dayRec.costUsd || 0) : (t.today.costUsd || 0), sub: `${l('cacheHitFmt', dayCacheHit)} · ${l('netStepsFmt', dayRec ? dayRec.steps : t.today.steps)}` },
      { label: l('kpiLast7d'), val: fmtModeVal(t.last7d), costUsd: t.last7d.costUsd || 0, sub: `In ${fmtCompact(t.last7d.input)} · Out ${fmtCompact(t.last7d.output)}` },
      { label: l('kpiLast30d'), val: fmtModeVal(t.last30d), costUsd: t.last30d.costUsd || 0, sub: `In ${fmtCompact(t.last30d.input)} · Out ${fmtCompact(t.last30d.output)}${savedTag(t.last30d.savedByCacheUsd)}` },
      { label: l('kpiAllTime'), val: fmtModeVal(t.allTime), costUsd: t.allTime.costUsd || 0, sub: `Cache ${fmtCompact(t.allTime.cacheRead)} · Out ${fmtCompact(t.allTime.output)}${savedTag(t.allTime.savedByCacheUsd)}` },
    ];
    kpiEl.innerHTML = kpis.map((k) => `<div class="lp-kpi-card${k.hero ? ' is-hero' : ''}"><div class="lp-kpi-head"><div class="lp-kpi-label">${esc(k.label)}</div>${tokenDisplayMode !== 'usd' ? `<span class="lp-kpi-cost">${esc(l('apiEstCostFmt', fmtUsd(k.costUsd)))}</span>` : ''}</div><div class="lp-kpi-num">${esc(k.val)}</div><div class="lp-kpi-sub">${esc(k.sub)}</div></div>`).join('');

    safeRender('lpHeatmapWrap', renderHeatmapSection);
    safeRender('lpScenarioWrap', renderScenarioSection);
    safeRender('lpDailyBarWrap', renderDailyBarsSection);
    safeRender('lpModelRankWrap', renderModelRankSection);
    safeRender('lpSessionListWrap', renderSessionExplorer);
  }

  function renderHeatmapSection() {
    const wrap = $('lpHeatmapWrap'), banner = $('lpSelectedDayBanner'), clearBtn = $('lpClearDayBtn');
    if (!wrap || !ledgerData) return;
    const days = (activeFilteredView && activeFilteredView.heatmapDays) || ledgerData.heatmapDays || [];
    heatDaysByIdx = days;
    if (banner && clearBtn) {
      if (selectedHeatDate) {
        const dRec = days.find((d) => d.date === selectedHeatDate);
        const totalStr = dRec ? fmtModeVal(dRec) : (tokenDisplayMode === 'usd' ? '$0.00' : '0');
        banner.textContent = (tokenDisplayMode === 'usd' ? l('heatDetailUsdFmt', selectedHeatDate, totalStr, dRec ? dRec.steps : 0) : l('heatDetailFmt', selectedHeatDate, totalStr, dRec ? dRec.steps : 0));
        banner.hidden = false; clearBtn.hidden = false;
      } else { banner.textContent = l('heatWeeksNote'); banner.hidden = false; clearBtn.hidden = true; }
    }

    const nonZero = days.filter((d) => !d.isFuture).map(pickTokenSum).filter((v) => v > 0).sort((a, b) => a - b);
    const q1 = nonZero[Math.floor(nonZero.length * 0.25)] || 0.001, q2 = nonZero[Math.floor(nonZero.length * 0.5)] || q1 * 2, q3 = nonZero[Math.floor(nonZero.length * 0.78)] || q2 * 2;
    const getLvl = (v) => (!v || v <= 0 ? 0 : v <= q1 ? 1 : v <= q2 ? 2 : v <= q3 ? 3 : 4);
    const mList = l('monthLabels').split(',');
    let monthsHtml = '', colsHtml = '', lastMonth = '', lastLabelCol = -10;

    for (let c = 0; c < 52; c++) {
      const start = c * 7;
      if (start < days.length) {
        const m = days[start].date.slice(5, 7);
        if (m !== lastMonth) {
          lastMonth = m;
          if (c - lastLabelCol >= 3 && 52 - c >= 2) {
            lastLabelCol = c;
            const posStyle = c >= 47 ? 'right:0;left:auto' : `left:${(c / 52) * 100}%`;
            monthsHtml += `<span class="lp-heat-month" style="${posStyle}">${esc(mList[Math.max(0, Math.min(11, Number(m) - 1))] || String(Number(m)))}</span>`;
          }
        }
      }
      let colCells = '';
      for (let r = 0; r < 7 && start + r < days.length; r++) {
        const idx = start + r, d = days[idx], lvl = d.isFuture ? 0 : getLvl(pickTokenSum(d));
        colCells += `<div class="lp-heat-cell lvl-${lvl}${d.isFuture ? ' is-future' : ''}${selectedHeatDate === d.date ? ' is-selected' : ''}"${d.isFuture ? '' : ` data-hidx="${idx}"`}></div>`;
      }
      colsHtml += `<div class="lp-heat-col">${colCells}</div>`;
    }
    const wkHtml = [l('wkMon'), '', l('wkWed'), '', l('wkFri'), '', l('wkSun')].map((s) => `<span>${esc(s)}</span>`).join('');
    wrap.innerHTML = `<div class="lp-heat-months">${monthsHtml}</div><div class="lp-heat-body"><div class="lp-heat-weekdays">${wkHtml}</div><div class="lp-heat-cols">${colsHtml}</div></div>`;
  }

  function renderScenarioSection() {
    const wrap = $('lpScenarioWrap');
    if (!wrap || !ledgerData) return;
    const list = (activeFilteredView && activeFilteredView.scenarios) || ledgerData.scenarios || [];
    if (!list.length) { wrap.innerHTML = `<div class="lp-empty-box">${esc(l('noTokenData'))}</div>`; return; }
    const labelMap = { tools: l('scTools'), subagent: l('scSubagent'), chat: l('scChat'), planning: l('scPlanning'), memory: l('scMemory'), internal: l('scInternal') };
    wrap.innerHTML = list.map((sc) => `<div class="lp-scenario-row"><div class="lp-scenario-head"><span class="lp-scenario-name">${esc(labelMap[sc.key] || sc.key)}</span><span class="lp-scenario-val">${esc(fmtModeVal(sc))} · ${sc.sharePct}%${tokenDisplayMode !== 'usd' ? ` · ${esc(fmtUsd(sc.costUsd || 0))}` : ''}</span></div><div class="lp-scenario-bar"><div class="lp-scenario-fill sc-${esc(sc.key)}" style="width:${Math.max(2, Math.min(100, sc.sharePct))}%"></div></div></div>`).join('');
  }

  function renderDailyBarsSection() {
    const box = $('lpDailyBarWrap');
    if (!box || !ledgerData) return;
    const list = (activeFilteredView && activeFilteredView.daily30) || ledgerData.daily30 || [];
    dailyBarsData = list;
    const maxVal = Math.max(tokenDisplayMode === 'usd' ? 0.01 : 1, ...list.map(pickTokenSum));
    if (list.every((d) => pickTokenSum(d) <= 0)) { box.innerHTML = `<div class="lp-empty-box">${esc(l('noTokenData'))}</div>`; return; }

    const legItem = (cls, txt) => `<span class="lp-legend-item"><span class="lp-dot lp-seg-${cls}"></span>${esc(txt)}</span>`;
    const legendHtml = `<div class="lp-mini-legend">${tokenDisplayMode === 'usd'
      ? legItem('output', l('chartUsdSeries'))
      : tokenDisplayMode === 'weighted'
        ? legItem('input', l('chartInput')) + legItem('output', l('chartOutputWeighted')) + legItem('cache', l('chartCacheWeighted'))
        : legItem('input', l('chartInput')) + legItem('output', l('chartOutput')) + (tokenDisplayMode === 'all' ? legItem('cache', l('chartCache')) : '')}</div>`;

    const W = 560, H = 195, padL = 52, padR = 12, padT = 12, padB = 26, plotW = W - padL - padR, plotH = H - padT - padB;
    const colW = plotW / Math.max(1, list.length), barW = Math.max(7, colW * 0.64);
    let yLines = '', bars = '', xLabels = '';
    for (const frac of [0.25, 0.5, 0.75, 1]) {
      const y = (padT + plotH * (1 - frac)).toFixed(1);
      yLines += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--lp-border)" stroke-dasharray="3,3" /><text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" fill="var(--lp-muted)" font-size="12">${esc(tokenDisplayMode === 'usd' ? fmtUsd(maxVal * frac) : fmtCompact(maxVal * frac))}</text>`;
    }
    list.forEach((d, idx) => {
      const x = padL + idx * colW + (colW - barW) / 2;
      let segs = '';
      if (tokenDisplayMode === 'usd') {
        const hUsd = ((d.costUsd || 0) / maxVal) * plotH;
        if (hUsd > 0) segs = `<rect x="${x.toFixed(1)}" y="${(padT + plotH - hUsd).toFixed(1)}" width="${barW.toFixed(1)}" height="${hUsd.toFixed(1)}" fill="var(--lp-warn)" rx="2" />`;
      } else {
        const vIn = d.input || 0, vOut = tokenDisplayMode === 'weighted' ? 6 * (d.output || 0) : (d.output || 0);
        const vCache = tokenDisplayMode === 'weighted' ? 0.1 * (d.cacheRead || 0) : (tokenDisplayMode === 'all' ? (d.cacheRead || 0) : 0);
        let curY = padT + plotH;
        for (const [v, fill] of [[vCache, 'var(--lp-ok)'], [vIn, 'var(--lp-blue)'], [vOut, 'var(--lp-warn)']]) {
          const h = (v / maxVal) * plotH;
          if (h > 0) { curY -= h; segs += `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${fill}" rx="2" />`; }
        }
      }
      const stroke = selectedHeatDate === d.date ? 'stroke="var(--lp-fg)" stroke-width="1.5"' : '';
      bars += `<g class="lp-bar-hit" data-idx="${idx}" style="cursor:pointer">${segs}<rect x="${x.toFixed(1)}" y="${padT}" width="${barW.toFixed(1)}" height="${plotH}" fill="transparent" ${stroke} /></g>`;
      if (idx === 0 || idx === 9 || idx === 19 || idx === list.length - 1) xLabels += `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--lp-muted)" font-size="12">${esc(d.date.slice(5))}</text>`;
    });

    const activeDays = list.filter((d) => pickTokenSum(d) > 0).length;
    const avgDaily = activeDays > 0 ? list.reduce((a, d) => a + pickTokenSum(d), 0) / activeDays : 0;
    const t30 = activeFilteredView ? activeFilteredView.totals.last30d : ledgerData.totals.last30d;
    box.innerHTML = `<div class="lp-chart-subhead-row"><div class="lp-chart-subhead">${esc(l('dailyTrend30'))}</div>${legendHtml}</div><svg class="lp-svg-chart" viewBox="0 0 ${W} ${H}">${yLines}${bars}${xLabels}</svg><div class="lp-chart-foot-grid">${tileHtml(l('activeDays30'), `${activeDays} / 30`)}${tileHtml(l('dailyAvg30'), tokenDisplayMode === 'usd' ? fmtUsd(avgDaily) : fmtCompact(Math.round(avgDaily)))}${tileHtml(l('cacheRate30'), `${t30 ? t30.cacheHitPct : 0}%`, 'lp-c-ok')}</div>`;
  }

  function renderModelRankSection() {
    const wrap = $('lpModelRankWrap'), toggleBtn = $('lpToggleUntaggedBtn');
    if (!wrap || !ledgerData) return;
    const allModels = (activeFilteredView && activeFilteredView.models) || ledgerData.models || [];
    const hasUntagged = allModels.some((m) => m.model === 'untagged' && (m.input + m.cacheRead + m.output) > 0);
    if (toggleBtn) { toggleBtn.hidden = !hasUntagged; toggleBtn.textContent = showUntaggedModels ? l('hideUntagged') : l('showUntagged'); }
    const list = allModels.filter((m) => showUntaggedModels || !hasUntagged || m.model !== 'untagged').slice(0, 12);
    if (!list.length) { wrap.innerHTML = `<div class="lp-empty-box">${esc(l('noTokenData'))}</div>`; return; }

    const maxVal = Math.max(0.001, ...list.map(pickTokenSum));
    wrap.innerHTML = list.map((m) => {
      const displayName = m.model === 'untagged' ? l('untaggedLabel') : (m.displayName || prettifyModelName(m.model));
      const val = pickTokenSum(m), pctBar = Math.round((val / maxVal) * 100);
      const routesTip = Array.isArray(m.routes) && m.routes.length > 1 ? ` · [${m.routes.join(', ')}]` : (m.model && m.model !== displayName ? ` (${m.model})` : '');
      const badges = (Array.isArray(m.routes) && m.routes.length > 1 ? `<span class="lp-badge">${esc(l('mergedRoutes', m.routes.length))}</span>` : '')
        + (m.avgStreamingTps != null ? `<span class="lp-badge ok">${esc(l('modelSpeedFmt', m.avgStreamingTps))}</span>` : '')
        + (m.avgTtftSec != null ? `<span class="lp-badge">${esc(l('modelTtftFmt', m.avgTtftSec))}</span>` : '');
      return `<div class="lp-model-row"><div class="lp-model-head"><span class="lp-model-name" title="${esc(displayName + routesTip)}">${esc(displayName)}</span><div class="lp-filter-group">${badges}</div></div><div class="lp-model-bar"><div class="lp-model-bar-fill fam-${esc(m.family || 'other')}" style="width:${pctBar}%"></div></div><div class="lp-model-stats"><span>${esc(tokenDisplayMode === 'usd' ? fmtUsd(val) : fmtCompact(val))} (${m.sharePct ?? 0}%)</span>${tokenDisplayMode !== 'usd' ? `<span>${esc(l('apiEstCostFmt', fmtUsd(m.costUsd || 0)))}</span>` : ''}<span>In ${esc(fmtCompact(m.input))}</span><span>Out ${esc(fmtCompact(m.output))}</span><span>Cache ${esc(fmtCompact(m.cacheRead))}</span></div></div>`;
    }).join('');
  }

  function renderSessionExplorer() {
    const listEl = $('lpSessionListWrap'), countEl = $('lpSessionCount'), lowBtn = $('lpLowCacheBtn');
    if (!listEl || !ledgerData) return;
    if (lowBtn) lowBtn.classList.toggle('lp-btn-active', lowCacheOnly);
    const kw = sessionSearch.trim().toLowerCase();
    const filteredList = (ledgerData.sessions || []).filter((s) => {
      if (tokenSourceFilter !== 'all' && s.source !== tokenSourceFilter) return false;
      if (tokenProjectFilter !== 'all' && s.projectName !== tokenProjectFilter) return false;
      if (tokenAccountFilter !== 'all' && (s.accountEmail || 'unattributed') !== tokenAccountFilter) return false;
      if (selectedHeatDate && !(Array.isArray(s.activeDates) && s.activeDates.includes(selectedHeatDate))) return false;
      if (lowCacheOnly && !s.isLowCache) return false;
      return !kw || `${s.title || ''} ${s.projectName || ''} ${s.accountEmail || ''} ${maskEmail(s.accountEmail)} ${s.topModelDisplay || ''}`.toLowerCase().includes(kw);
    });
    filteredList.sort((a, b) => (sessionSort === 'heavy' ? pickTokenSum(b) - pickTokenSum(a) : (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0)));
    if (countEl) countEl.textContent = l('entriesUnit', filteredList.length);
    const filtered = filteredList.slice(0, 40);
    if (!filtered.length) { listEl.innerHTML = `<div class="lp-empty-box">${esc(l('noSessions'))}</div>`; return; }

    listEl.innerHTML = filtered.map((s) => {
      const hasSub = Array.isArray(s.subagents) && s.subagents.length > 0, isExpanded = expandedSessionIds.has(s.conversationId);
      const cacheTone = s.cacheHitPct >= 75 ? 'ok' : (s.cacheHitPct < 50 ? 'danger' : 'warn');
      const subHtml = hasSub && isExpanded
        ? `<div class="lp-subagent-list">${s.subagents.map((sub) => `<div class="lp-subagent-row"><span class="lp-badge">${esc(sub.agentName || 'subagent')}</span><span class="lp-subagent-title">${esc(sub.title)}</span><span class="lp-session-stats">${esc(fmtModeVal(sub))} · ${esc(fmtUsd(sub.costUsd || 0))} · ${esc(l('netStepsFmt', sub.steps))}</span></div>`).join('')}</div>` : '';
      return `<div class="lp-session-item"><div class="lp-session-row${hasSub ? ' is-expandable' : ''}"${hasSub ? ` data-cid="${esc(s.conversationId)}"` : ''}><div class="lp-session-main">${hasSub ? `<button type="button" class="lp-session-toggle" data-cid="${esc(s.conversationId)}">${isExpanded ? '▾' : '▸'}</button>` : '<span class="lp-session-spacer"></span>'}<span class="lp-session-title" title="${esc(s.title)}">${esc(s.title)}</span>${s.projectName ? `<button type="button" class="lp-badge lp-proj-filter-btn" data-project="${esc(s.projectName)}">${esc(s.projectName)}</button>` : ''}${s.topModelDisplay ? `<span class="lp-badge">${esc(s.topModelDisplay)}</span>` : ''}${s.source === 'cli' ? '<span class="lp-badge">CLI</span>' : ''}${hasSub ? `<span class="lp-badge info">${esc(l('subagentCountTag', s.subagents.length))}</span>` : ''}${s.compactions > 0 ? `<span class="lp-badge warn">${esc(l('compactCountTag', s.compactions))}</span>` : ''}</div><div class="lp-session-meta">${s.lastModifiedMs ? `<span class="lp-session-time">${esc(fmtShortDateTime(s.lastModifiedMs))}</span>` : ''}${s.accountEmail ? `<span class="lp-session-acct">${esc(maskEmail(s.accountEmail))}</span>` : ''}<span class="lp-badge ${cacheTone}">${esc(l('cacheHitFmt', s.cacheHitPct))}</span><span class="lp-session-stats">${esc(fmtModeVal(s))}${tokenDisplayMode !== 'usd' ? ` · ${esc(fmtUsd(s.costUsd || 0))}` : ''}</span></div></div>${subHtml}</div>`;
    }).join('');
  }

  // ── Tab 3: 配额历史图表与流水 ──
  function getFilteredQuotaRows() {
    const search = ($('lpSearchInput')?.value || '').trim().toLowerCase();
    const minBucket = quotaRange === 'all' ? 0 : Math.floor(Date.now() / 60000);
    const key = `${logDataSeq}|${quotaHistory.length}|${quotaHistory[0]?.ts || 0}|${quotaHistory[quotaHistory.length - 1]?.ts || 0}|${quotaRange}|${minBucket}|${quotaDirection}|${search}|${privacyMode}`;
    if (quotaFilterCache.key === key && quotaFilterCache.src === quotaHistory && quotaFilterCache.tagsRef === accountTags) return quotaFilterCache.rows;
    const span = { '1h': 3600_000, '24h': 86400_000, '7d': 7 * 86400_000, '30d': 30 * 86400_000, all: Infinity }[quotaRange];
    const cutoff = span === Infinity ? 0 : Date.now() - span;
    const rows = quotaHistory.filter((e) => {
      if (e.ts < cutoff || (quotaDirection === 'down' && !(e.delta < 0)) || (quotaDirection === 'up' && !(e.delta > 0))) return false;
      if (!search) return true;
      return e.email.toLowerCase().includes(search) || maskEmail(e.email).toLowerCase().includes(search) || (accountTags[e.email] || []).some((t) => t.toLowerCase().includes(search));
    });
    quotaFilterCache = { key, src: quotaHistory, tagsRef: accountTags, rows };
    return rows;
  }

  function renderQuotaChart(force = false) {
    const box = $('lpQuotaChartBox'), legendEl = $('lpSeriesLegend');
    if (!box || !legendEl) return;
    const rows = getFilteredQuotaRows(), byEmail = new Map();
    for (const r of rows) {
      let arr = byEmail.get(r.email);
      if (!arr) { arr = []; byEmail.set(r.email, arr); }
      arr.push(r);
    }
    const emailsList = Array.from(byEmail.keys());
    const curLow = currentEmail.toLowerCase();
    if (!seriesInitialized && emailsList.length) {
      seriesInitialized = true;
      const curMatch = emailsList.find((em) => em.toLowerCase() === curLow);
      if (curMatch) enabledSeriesEmails.add(curMatch);
      emailsList.slice(0, 4).forEach((em) => enabledSeriesEmails.add(em));
    } else if (seriesInitialized) {
      for (const em of emailsList) {
        if (!userToggledSeries.has(em) && !enabledSeriesEmails.has(em) && (em.toLowerCase() === curLow || enabledSeriesEmails.size < 4)) enabledSeriesEmails.add(em);
      }
    }

    const lastRow = rows[rows.length - 1];
    const fp = JSON.stringify({ logDataSeq, quotaRange, quotaPool, quotaDirection, search: $('lpSearchInput')?.value || '', len: rows.length, firstTs: rows[0]?.ts || 0, lastTs: lastRow?.ts || 0, lastRem: lastRow?.remaining ?? null, swLen: switchEvents.length, lastSw: switchEvents[switchEvents.length - 1]?.ts || 0, on: Array.from(enabledSeriesEmails), privacyMode });
    if (!force && fp === fingerprints.quotaChart) return;
    fingerprints.quotaChart = fp;

    legendEl.innerHTML = emailsList.map((em, idx) => `<button type="button" class="lp-series-chip${enabledSeriesEmails.has(em) ? '' : ' is-off'}" data-series-email="${esc(em)}"><span class="lp-dot" style="background:${CHART_COLORS[idx % CHART_COLORS.length]}"></span><span>${esc(maskEmail(em))}</span></button>`).join('');
    const activeSeries = emailsList.filter((em) => enabledSeriesEmails.has(em));
    if (activeSeries.reduce((a, em) => a + byEmail.get(em).length, 0) < 2) { box.innerHTML = `<div class="lp-empty-box">${esc(l('noDataPoints'))}</div>`; return; }

    const W = 960, H = 250, padL = 48, padR = 20, padT = 16, padB = 30, plotW = W - padL - padR, plotH = H - padT - padB;
    let minT = Infinity, maxT = -Infinity;
    for (const em of activeSeries) for (const p of byEmail.get(em)) { if (p.ts < minT) minT = p.ts; if (p.ts > maxT) maxT = p.ts; }
    const spanT = Math.max(1, maxT - minT);

    let grid = '', areas = '', paths = '', dots = '', switchMarks = '';
    for (const pct of [0, 30, 50, 100]) {
      const y = (padT + plotH * (1 - pct / 100)).toFixed(1);
      grid += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${pct === 30 ? 'rgba(245,158,11,0.5)' : 'var(--lp-border)'}" ${pct === 30 ? 'stroke-dasharray="4,4"' : ''} /><text x="${padL - 10}" y="${Number(y) + 4}" text-anchor="end" fill="var(--lp-muted)" font-size="12">${pct}%</text>`;
    }

    quotaDotMeta = [];
    activeSeries.forEach((em) => {
      const color = CHART_COLORS[emailsList.indexOf(em) % CHART_COLORS.length];
      const pts = [...byEmail.get(em)].sort((a, b) => a.ts - b.ts);
      const coords = pts.map((p) => { const yPct = getEntryPoolVal(p, quotaPool); return { x: padL + ((p.ts - minT) / spanT) * plotW, y: padT + (1 - Math.max(0, Math.min(100, yPct)) / 100) * plotH, p }; });
      if (coords.length >= 2) {
        const dStr = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
        paths += `<path d="${dStr}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />`;
        if (activeSeries.length <= 3) areas += `<path d="${dStr} L${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z" fill="${color}" fill-opacity="0.06" />`;
      }
      coords.forEach((c) => { const di = quotaDotMeta.length; quotaDotMeta.push({ email: em, pt: c.p }); dots += `<circle class="lp-q-dot" data-di="${di}" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4.5" fill="${color}" stroke="var(--lp-bg)" stroke-width="1.8" />`; });
    });

    const fmtTick = (ts) => {
      const d = new Date(ts), hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return spanT > 18 * 3600_000 ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}` : hm;
    };
    const xLbls = `<text x="${padL}" y="${H - 8}" fill="var(--lp-muted)" font-size="12">${esc(fmtTick(minT))}</text><text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--lp-muted)" font-size="12">${esc(fmtTick(minT + spanT / 2))}</text><text x="${W - padR}" y="${H - 8}" text-anchor="end" fill="var(--lp-muted)" font-size="12">${esc(fmtTick(maxT))}</text>`;

    quotaSwMeta = [];
    for (const sw of switchEvents) {
      if (!sw || sw.ts < minT || sw.ts > maxT) continue;
      const sxNum = padL + ((sw.ts - minT) / spanT) * plotW, sx = sxNum.toFixed(1), si = quotaSwMeta.length;
      quotaSwMeta.push(sw);
      switchMarks += `<g class="lp-sw-mark" data-si="${si}"><rect x="${(sxNum - 5).toFixed(1)}" y="${padT}" width="10" height="${plotH}" fill="transparent" /><line x1="${sx}" y1="${padT}" x2="${sx}" y2="${padT + plotH}" stroke="var(--lp-warn)" stroke-width="1.4" stroke-dasharray="3,3" stroke-opacity="0.72" /><circle cx="${sx}" cy="${padT + 4}" r="3.5" fill="var(--lp-warn)" /></g>`;
    }
    if (quotaSwMeta.length) legendEl.insertAdjacentHTML('beforeend', `<span class="lp-sw-legend"><span class="lp-sw-legend-line"></span><span>${esc(l('switchLegend'))}</span></span>`);
    box.innerHTML = `<svg class="lp-svg-chart" viewBox="0 0 ${W} ${H}">${grid}${switchMarks}${areas}${paths}${dots}${xLbls}</svg>`;
  }

  function formatPoolsCell(e) {
    if (!e.pools) return '<span class="lp-c-dim">--</span>';
    const parts = [];
    if (typeof e.pools.claude === 'number') parts.push(`C ${e.pools.claude}%`);
    if (typeof e.pools.gemini === 'number') parts.push(`G ${e.pools.gemini}%`);
    if (typeof e.pools.argon === 'number') parts.push(`G4 ${e.pools.argon}%`);
    return parts.length ? `<span class="lp-pool-mini">${esc(parts.join(' · '))}</span>` : '<span class="lp-c-dim">--</span>';
  }

  function renderQuotaTable(force = false) {
    const tbody = $('lpQuotaBody'), countEl = $('lpQuotaCount'), infoEl = $('lpQuotaPageInfo'), prevBtn = $('lpQuotaPrev'), nextBtn = $('lpQuotaNext');
    if (!tbody) return;
    const rows = [...getFilteredQuotaRows()].reverse();
    const totalPages = Math.max(1, Math.ceil(rows.length / QUOTA_PAGE_SIZE));
    if (quotaPage > totalPages) quotaPage = totalPages;
    const fp = JSON.stringify({ logDataSeq, len: rows.length, headTs: rows[0]?.ts || 0, tailTs: rows[rows.length - 1]?.ts || 0, headRem: rows[0]?.remaining ?? null, quotaPage, quotaRange, quotaPool, quotaDirection, search: $('lpSearchInput')?.value || '', privacyMode });
    if (!force && fp === fingerprints.quotaTable) return;
    fingerprints.quotaTable = fp;

    if (countEl) countEl.textContent = l('entriesUnit', rows.length);
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="6"><div class="lp-empty-box">${esc(l('noHistory'))}</div></td></tr>`;
      if (infoEl) infoEl.textContent = '';
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = true;
      return;
    }
    const slice = rows.slice((quotaPage - 1) * QUOTA_PAGE_SIZE, quotaPage * QUOTA_PAGE_SIZE);
    tbody.innerHTML = slice.map((e) => {
      const deltaStr = e.delta > 0 ? `+${e.delta}%` : e.delta < 0 ? `${e.delta}%` : '—';
      const showRem = getEntryPoolVal(e, quotaPool), prettyTier = formatTierLabel(e.tierId);
      return `<tr><td>${esc(new Date(e.ts).toLocaleString())}</td><td class="lp-acct-email">${esc(maskEmail(e.email))}</td><td class="lp-c-${toneByPct(showRem)}">${showRem}%</td><td class="${e.delta > 0 ? 'lp-c-ok' : e.delta < 0 ? 'lp-c-danger' : 'lp-c-dim'}">${esc(deltaStr)}</td><td>${formatPoolsCell(e)}</td><td>${prettyTier ? `<span class="lp-badge">${esc(prettyTier)}</span>` : '<span class="lp-c-dim">--</span>'}</td></tr>`;
    }).join('');
    if (infoEl) infoEl.textContent = l('pageInfo', quotaPage, totalPages, rows.length);
    if (prevBtn) prevBtn.disabled = quotaPage <= 1;
    if (nextBtn) nextBtn.disabled = quotaPage >= totalPages;
  }

  // ── 统一事件委托与交互绑定 ──
  function bindSeg(containerId, attr, onPick) {
    on(containerId, 'click', (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest('.lp-seg-btn') : null;
      const val = btn && btn.getAttribute(attr);
      if (!val || onPick(val) === false) return;
      document.querySelectorAll(`#${containerId} .lp-seg-btn`).forEach((b) => b.classList.toggle('active', b.getAttribute(attr) === val));
    });
  }

  function bindEvents() {
    document.querySelectorAll('.lp-tab').forEach((btn) => btn.addEventListener('click', () => { const t = btn.getAttribute('data-tab'); if (t) switchTab(t); }));
    on('lpPrivacyBtn', 'click', () => {
      privacyMode = !privacyMode; updatePrivacyButton(); updateCurrentPill();
      vscode.postMessage({ type: 'privacyChanged', enabled: privacyMode });
      showToast(privacyMode ? l('privacyOn') : l('privacyOff'));
      renderVisibleTab(true);
    });
    on('lpSettingsBtn', 'click', () => vscode.postMessage({ type: 'openStatusBarSettings' }));
    for (const [id, type] of [['lpRefreshBtn', 'refresh'], ['lpLiveSyncBtn', 'refreshLiveOnly'], ['lpRescanBtn', 'rescanTokens']]) {
      on(id, 'click', () => { startBusyAction(type, $(id), l('refreshing')); vscode.postMessage({ type }); });
    }
    on('lpOverviewSearch', 'input', () => renderPoolMatrixSection(true));
    on('lpOverviewSort', 'change', () => renderPoolMatrixSection(true));
    on('lpOverviewPane', 'click', (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest('button') : null;
      const email = btn && btn.getAttribute('data-email');
      if (!email) return;
      if (btn.classList.contains('lp-switch-trigger')) { startBusyAction(`switch:${email}`, btn, l('switchingBtn')); vscode.postMessage({ type: 'switchAccount', email }); }
      else if (btn.classList.contains('lp-refresh-one-trigger')) { startBusyAction(`refreshOne:${email}`, btn, l('refreshing')); vscode.postMessage({ type: 'refreshOneAccount', email }); }
    });

    // 热力图 + 柱状图 + 配额图全容器单事件委托（省去 >1,000 个闭包监听）
    const showDayTip = (ev, d, compact) => {
      const topName = d.topModelDisplay || d.topModel;
      const rows = compact
        ? [`Weighted: ${fmtCompact(d.weighted || 0)} · ${l('netStepsFmt', d.steps)}`, `In: ${fmtCompact(d.input)} · Out: ${fmtCompact(d.output)} · Cache: ${fmtCompact(d.cacheRead)}`, `${l('apiEstCostFmt', fmtUsd(d.costUsd || 0))}${topName && topName !== 'untagged' ? ' · ' + topName : ''}`]
        : [`Weighted: ${fmtCompact(d.weighted || 0)} · ${l('netStepsFmt', d.steps)}`, `In: ${fmtCompact(d.input)} · Out: ${fmtCompact(d.output)}`, `Cache: ${fmtCompact(d.cacheRead)} · ${l('apiEstCostFmt', fmtUsd(d.costUsd || 0))}`, ...(topName && topName !== 'untagged' ? [`${l('topModelLabel')}: ${topName}`] : [])];
      showFloatingTip(ev.clientX, ev.clientY, d.date, rows);
    };
    const bindDayChart = (wrapId, sel, attr, getList, compact) => {
      const pick = (ev) => { const el = ev.target instanceof Element ? ev.target.closest(sel) : null; return el && getList()[Number(el.getAttribute(attr))]; };
      on(wrapId, 'mouseover', (ev) => { const d = pick(ev); if (d) showDayTip(ev, d, compact); else hideFloatingTip(); });
      on(wrapId, 'mouseleave', hideFloatingTip);
      on(wrapId, 'click', (ev) => { const d = pick(ev); if (!d) return; hideFloatingTip(); selectedHeatDate = selectedHeatDate === d.date ? '' : d.date; renderTokensTab(true); });
    };
    bindDayChart('lpHeatmapWrap', '[data-hidx]', 'data-hidx', () => heatDaysByIdx, false);
    bindDayChart('lpDailyBarWrap', '.lp-bar-hit', 'data-idx', () => dailyBarsData, true);

    on('lpSeriesLegend', 'click', (ev) => {
      const chip = ev.target instanceof Element ? ev.target.closest('[data-series-email]') : null;
      const em = chip && chip.getAttribute('data-series-email');
      if (!em) return;
      userToggledSeries.add(em);
      if (enabledSeriesEmails.has(em)) enabledSeriesEmails.delete(em); else enabledSeriesEmails.add(em);
      renderQuotaChart(true);
    });
    on('lpQuotaChartBox', 'mouseover', (ev) => {
      const el = ev.target instanceof Element ? ev.target.closest('.lp-q-dot, .lp-sw-mark') : null;
      if (!el) { hideFloatingTip(); return; }
      if (el.classList.contains('lp-sw-mark')) {
        const sw = quotaSwMeta[Number(el.getAttribute('data-si'))];
        if (sw) showFloatingTip(ev.clientX, ev.clientY, l('switchMarkerTitle', maskEmail(sw.email)), [new Date(sw.ts).toLocaleString(), ...(sw.fromEmail ? [l('switchMarkerFrom', maskEmail(sw.fromEmail))] : [])]);
      } else {
        const m = quotaDotMeta[Number(el.getAttribute('data-di'))];
        if (!m) return;
        const sign = m.pt.delta > 0 ? `+${m.pt.delta}%` : (m.pt.delta < 0 ? `${m.pt.delta}%` : '—');
        const rows = [new Date(m.pt.ts).toLocaleString(), `${formatPoolLabel(quotaPool)}: ${getEntryPoolVal(m.pt, quotaPool)}% (${sign})`];
        if (m.pt.pools) rows.push(`Claude ${m.pt.pools.claude ?? '--'}% · Gemini ${m.pt.pools.gemini ?? '--'}% · G4 ${m.pt.pools.argon ?? '--'}%`);
        showFloatingTip(ev.clientX, ev.clientY, maskEmail(m.email), rows);
      }
    });
    on('lpQuotaChartBox', 'mouseleave', hideFloatingTip);

    on('lpActiveFilterChips', 'click', (ev) => {
      const k = (ev.target instanceof Element ? ev.target.closest('[data-clear]') : null)?.getAttribute('data-clear');
      if (!k) return;
      if (k === 'all' || k === 'source') { tokenSourceFilter = 'all'; document.querySelectorAll('#lpSourceFilter .lp-seg-btn').forEach((b) => b.classList.toggle('active', b.getAttribute('data-source') === 'all')); }
      if (k === 'all' || k === 'project') tokenProjectFilter = 'all';
      if (k === 'all' || k === 'account') tokenAccountFilter = 'all';
      if (k === 'all' || k === 'date') selectedHeatDate = '';
      renderTokensTab(true);
    });
    bindSeg('lpSourceFilter', 'data-source', (v) => { if (v === tokenSourceFilter) return false; tokenSourceFilter = v; renderTokensTab(true); });
    const modeTips = { weighted: l('modeWeightedTip'), all: l('modeAllTip'), net: l('modeNetTip'), usd: l('modeUsdTip') };
    document.querySelectorAll('#lpTokenModeSeg .lp-seg-btn').forEach((b) => { const m = b.getAttribute('data-mode'); if (m && modeTips[m]) b.title = modeTips[m]; });
    bindSeg('lpTokenModeSeg', 'data-mode', (v) => { if (v === tokenDisplayMode) return false; tokenDisplayMode = v; renderTokensTab(true); });
    on('lpProjectFilter', 'change', (ev) => { tokenProjectFilter = ev.target.value || 'all'; renderTokensTab(true); });
    on('lpAccountFilter', 'change', (ev) => { tokenAccountFilter = ev.target.value || 'all'; renderTokensTab(true); });
    on('lpSessionSort', 'change', (ev) => { sessionSort = ev.target.value === 'heavy' ? 'heavy' : 'recent'; renderTokensTab(true); });
    on('lpLowCacheBtn', 'click', () => { lowCacheOnly = !lowCacheOnly; renderTokensTab(true); });
    on('lpSessionSearch', 'input', (ev) => { sessionSearch = ev.target.value || ''; renderTokensTab(true); });
    on('lpSessionListWrap', 'click', (ev) => {
      const projBtn = ev.target instanceof Element ? ev.target.closest('.lp-proj-filter-btn') : null;
      if (projBtn) { ev.stopPropagation(); const proj = projBtn.getAttribute('data-project') || 'all'; tokenProjectFilter = tokenProjectFilter === proj ? 'all' : proj; renderTokensTab(true); return; }
      const cid = (ev.target instanceof Element ? ev.target.closest('.lp-session-toggle, .lp-session-row.is-expandable') : null)?.getAttribute('data-cid');
      if (!cid) return;
      if (expandedSessionIds.has(cid)) expandedSessionIds.delete(cid); else expandedSessionIds.add(cid);
      renderTokensTab(true);
    });
    on('lpClearDayBtn', 'click', () => { selectedHeatDate = ''; renderTokensTab(true); });
    on('lpToggleUntaggedBtn', 'click', () => { showUntaggedModels = !showUntaggedModels; renderModelRankSection(); });

    const refreshQuota = (resetPage) => { if (resetPage) quotaPage = 1; renderQuotaChart(true); renderQuotaTable(true); };
    bindSeg('lpTimeFilter', 'data-range', (v) => { quotaRange = v; refreshQuota(true); });
    bindSeg('lpQuotaPoolSeg', 'data-pool', (v) => { quotaPool = v; refreshQuota(false); });
    on('lpDirectionFilter', 'change', (ev) => { quotaDirection = ev.target.value || 'all'; refreshQuota(true); });
    on('lpSearchInput', 'input', () => refreshQuota(true));
    on('lpQuotaPrev', 'click', () => { if (quotaPage > 1) { quotaPage--; renderQuotaTable(true); } });
    on('lpQuotaNext', 'click', () => { const maxP = Math.max(1, Math.ceil(getFilteredQuotaRows().length / QUOTA_PAGE_SIZE)); if (quotaPage < maxP) { quotaPage++; renderQuotaTable(true); } });
    on('lpClearHistoryBtn', 'click', () => {
      const btn = $('lpClearHistoryBtn');
      if (!btn) return;
      if (!clearConfirmPending) {
        clearConfirmPending = true; btn.textContent = l('confirmClear'); btn.classList.add('lp-btn-danger-confirm');
        clearConfirmTimer = setTimeout(() => { clearConfirmPending = false; btn.textContent = l('clearHistory'); btn.classList.remove('lp-btn-danger-confirm'); }, 3500);
        return;
      }
      clearConfirmPending = false; if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
      btn.textContent = l('clearHistory'); btn.classList.remove('lp-btn-danger-confirm');
      vscode.postMessage({ type: 'clearHistory' });
    });
  }

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'switchTab' && msg.tab) {
      if (typeof msg.account === 'string' && msg.account) { tokenAccountFilter = msg.account.toLowerCase(); fingerprints.ledger = ''; }
      else if (msg.tab === 'tokens' && tokenAccountFilter !== 'all') { tokenAccountFilter = 'all'; fingerprints.ledger = ''; }
      switchTab(msg.tab); return;
    }
    if (msg.type === 'privacyMode') { privacyMode = msg.enabled === true; updatePrivacyButton(); updateCurrentPill(); renderVisibleTab(true); return; }
    if (msg.type === 'liveContextUpdate') { liveContext = msg.liveContext || null; if (activeTab === 'overview') safeRender('lpLiveBody', () => renderLiveSection()); return; }
    if (msg.type === 'tokenLedgerData') { ledgerError = ''; ledgerData = msg.ledger || null; if (activeTab === 'tokens') safeRender('lpTokenKpis', () => renderTokensTab(true)); return; }
    if (msg.type === 'tokenLedgerError') { ledgerError = msg.error || l('actionFailed'); if (ledgerData) showToast(ledgerError, 5000); if (activeTab === 'tokens') safeRender('lpTokenKpis', () => renderTokensTab(true)); return; }
    if (msg.type === 'actionResult') {
      const act = msg.action || '';
      stopBusyAction(msg.email ? (act === 'switchAccount' ? `switch:${msg.email}` : `refreshOne:${msg.email}`) : act);
      if (msg.ok === false) showToast(msg.error || l('actionFailed'), 5000);
      else if (act === 'refresh' || act === 'refreshLiveOnly' || act === 'rescanTokens') showToast(l('refreshed'));
      else if (act === 'switchAccount') showToast(msg.degraded && msg.message ? msg.message : l('switchDone', maskEmail(msg.email || '')), msg.degraded ? 5000 : 2600);
      else if (act === 'clearHistory') showToast(l('historyCleared'));
      return;
    }
    if (msg.type === 'logData') {
      logDataSeq++;
      if (typeof msg.privacyMode === 'boolean') privacyMode = msg.privacyMode;
      currentEmail = msg.currentEmail || '';
      if ('liveContext' in msg) liveContext = msg.liveContext || null;
      overviewData = Array.isArray(msg.overview) ? msg.overview : [];
      poolMetrics = msg.poolMetrics || null;
      quotaHistory = Array.isArray(msg.quotaHistory) ? msg.quotaHistory : [];
      switchEvents = Array.isArray(msg.switchEvents) ? msg.switchEvents : [];
      accountTags = msg.accountTags || {};
      updatePrivacyButton(); updateCurrentPill(); renderVisibleTab();
    }
  });

  bindEvents();
  vscode.postMessage({ type: 'webviewReady' });
})();
