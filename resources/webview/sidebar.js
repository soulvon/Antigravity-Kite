/* eslint-disable */
const ERROR_TOAST_PROTECT_MS = 10000;
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
const setTxt = (id, v) => { const el = $(id); if (el) el.textContent = v; };
const setHid = (id, v) => { const el = $(id); if (el) el.hidden = !!v; };
const setDis = (id, v) => { const el = $(id); if (el) el.disabled = !!v; };
const errMsg = (e) => (e && e.message ? e.message : String(e));

window.onerror = function (msg, url, line, col, err) {
  document.title = 'ERR: ' + msg + ' @L' + line;
  const d = document.createElement('pre');
  d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:red;color:white;font-size:12px;padding:8px;white-space:pre-wrap;';
  d.textContent = msg + '\nLine: ' + line + ', Col: ' + col + '\n' + ((err && err.stack) || '');
  document.body.prepend(d);
  try { vscode.postMessage({ type: 'webviewError', message: String(msg), line, col, stack: (err && err.stack) || '' }); } catch {}
};

// ── i18n ──
const L = window.__KITE_I18N__ || {};
function tl(key) {
  let s = L[key] || key;
  for (let i = 1; i < arguments.length; i++) s = String(s).split('{' + (i - 1) + '}').join(String(arguments[i]));
  return s;
}
(function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach(el => { const v = L[el.getAttribute('data-i18n')]; if (v !== undefined) el.textContent = v; });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = tl(el.getAttribute('data-i18n-ph')); });
  document.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = tl(el.getAttribute('data-i18n-title')); });
  setTxt('gridCount', tl('accountsCount', 0));
  setTxt('batchCount', tl('selectedCount', 0));
})();

let accounts = [], currentEmail = '', searchTerm = '', activeFilter = 'all';
let filterTags = new Set(), filterPlans = new Set();
let sortBy = 'recommend', sortDir = 'desc', pageSize = 20, currentPage = 1;
let privacyMode = false, selectMode = false, statsCollapsed = false, legacyBannerDismissed = false;
let tagEditMode = null, tagEditEmail = null, tagEditBatchEmails = null, tagEditPendingTags = [], pendingLegacySwitchEmail = null;
const selectedEmails = new Set(), refreshingEmails = new Set();
let cardViewMode = 'classic', showCardTokens = true, perAccountTokens = {}, lastTodayStats = null, settingsLoaded = false;
const sameEmail = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

const readState = () => { try { return vscode.getState() || {}; } catch { return {}; } };
const patchState = (patch) => { try { vscode.setState(Object.assign(readState(), patch)); } catch {} };

(function restorePrefs() {
  const st = readState();
  if (Array.isArray(st._filterTags)) filterTags = new Set(st._filterTags);
  if (['default', 'recommend', 'email', 'time'].includes(st._sortBy)) sortBy = st._sortBy;
  if (st._sortDir === 'asc' || st._sortDir === 'desc') sortDir = st._sortDir;
  if ([0, 10, 20, 50].includes(st._pageSize)) pageSize = st._pageSize;
  if (typeof st._statsCollapsed === 'boolean') statsCollapsed = st._statsCollapsed;
  if (typeof st._legacyBannerDismissed === 'boolean') legacyBannerDismissed = st._legacyBannerDismissed;
})();

const persistViewPrefs = () => patchState({ _sortBy: sortBy, _sortDir: sortDir, _pageSize: pageSize, _statsCollapsed: statsCollapsed });
const persistTagFilters = () => patchState({ _filterTags: [...filterTags] });
const getAccTags = (a) => (a.tags && a.tags.length > 0 ? a.tags : (a.tag ? [a.tag] : []));
const getTagList = () => { const s = new Set(); accounts.forEach(a => getAccTags(a).forEach(t => s.add(t))); return [...s].sort(); };
const escHtml = (text) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attrEsc = (text) => escHtml(text).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const maskEmail = (email) => {
  if (!email) return '';
  const at = email.indexOf('@');
  if (at <= 0) return email.slice(0, 2) + '***';
  const name = email.slice(0, at);
  return (name.length <= 2 ? name[0] + '***' : name.slice(0, 2) + '***' + name.slice(-1)) + '@***';
};
const displayEmail = (email) => (privacyMode ? maskEmail(email) : email);
const pctClass = (pct) => (pct < 10 ? 'is-danger' : pct < 30 ? 'is-warn' : pct < 50 ? 'is-info' : 'is-ok');

const STALE_SYNC_AGE_MS = 24 * 60 * 60 * 1000;
function formatRelativeSync(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffMs = Math.max(0, Date.now() - ts);
  if (diffMs < 60000) return tl('syncJustNow');
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return tl('syncMinsAgo', mins);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return tl('syncHoursAgo', hours);
  return tl('syncDaysAgo', Math.floor(hours / 24));
}

function formatResetTime(isoTime, isStale) {
  if (!isoTime) return '';
  const ts = Date.parse(isoTime);
  if (!Number.isFinite(ts)) return '';
  const diffMs = ts - Date.now();
  if (!(diffMs > 0)) return isStale ? tl('resetExpiredStale') : tl('resetDone');
  const hours = Math.floor(diffMs / 3600000), mins = Math.floor((diffMs % 3600000) / 60000), days = Math.floor(hours / 24);
  if (days > 0) return tl('resetDays', days, hours % 24);
  if (hours > 0) return tl('resetHours', hours, mins);
  return mins > 0 ? tl('resetMinutes', mins) : tl('resetSoon');
}

function planTierClass(tierId) {
  if (!tierId) return 'tier-unknown';
  const t = String(tierId).toLowerCase();
  if (t.includes('ultra') || t.includes('helium')) return 'tier-ultra';
  if (t.includes('plus')) return 'tier-plus';
  if (t.includes('free') || t.includes('starter')) return 'tier-free';
  if (t.includes('pro') || t.includes('premium') || t.includes('advanced')) return 'tier-pro';
  if (t.includes('trial')) return 'tier-trial';
  if (t.includes('enterprise') || t.includes('standard') || t.includes('business') || t.startsWith('gcp_') || t.includes('vertex')) return 'tier-enterprise';
  return 'tier-unknown';
}

const FREE_PLAN_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/></svg>';
const PLAN_ICONS = {
  'tier-pro': '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41l-7.59-7.59a2.41 2.41 0 0 0-3.41 0Z"/></svg>',
  'tier-ultra': '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 3 8 9l4 13 4-13-2.5-6"/><path d="M17 3a2 2 0 0 1 1.6.8l3 4a2 2 0 0 1 .013 2.382l-7.99 10.986a2 2 0 0 1-3.247 0l-7.99-10.986A2 2 0 0 1 2.4 7.8l2.998-3.997A2 2 0 0 1 7 3z"/><path d="M2 9h20"/></svg>',
  'tier-plus': '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="12" cy="12" r="10"/></svg>',
  'tier-free': FREE_PLAN_SVG, 'tier-unknown': FREE_PLAN_SVG,
};
const planChipIcon = (tc) => PLAN_ICONS[tc] || '';

function planTierLabel(tierId) {
  if (!tierId) return '...';
  const s = String(tierId), t = s.toLowerCase(), mult = /(\d+x)/i.exec(s);
  if (t.includes('ultra') || t.includes('helium')) return 'Ultra' + (mult ? ' ' + mult[1] : '');
  if (t.includes('plus')) return 'Plus';
  if (t.includes('free') || t.includes('starter')) return 'Free';
  if (t.includes('pro') || t.includes('premium') || t.includes('advanced')) return 'Pro';
  if (t.includes('trial')) return 'Trial';
  if (t.includes('enterprise') || t.includes('standard') || t.includes('business') || t.startsWith('gcp_') || t.includes('vertex')) return 'Enterprise';
  return t.includes('team') ? 'Team' : s;
}

function bindOverlayClose(overlayId, btnIds, fn) {
  btnIds.forEach(id => on(id, 'click', fn));
  on(overlayId, 'click', (e) => { if (e.target === $(overlayId)) fn(); });
}

// ── 顶部统计抽屉与工具栏 ──
function syncStatsCollapseUI() {
  const btn = $('statsCollapseBtn'), drawer = $('sidebarStatsDrawer');
  if (btn) { btn.classList.toggle('is-collapsed', statsCollapsed); btn.setAttribute('aria-expanded', statsCollapsed ? 'false' : 'true'); }
  if (drawer) drawer.classList.toggle('is-collapsed', statsCollapsed);
  if (statsCollapsed && $('sbTodayPopover')) $('sbTodayPopover').hidden = true;
}
function applySortDirIcon() {
  const wrap = $('sortDirectionBtn')?.querySelector('svg');
  if (wrap) wrap.style.transform = sortDir === 'asc' ? 'rotate(180deg)' : 'rotate(0deg)';
}

(function initTopControls() {
  if ($('sortSelect')) $('sortSelect').value = sortBy;
  if ($('pageSizeSelect')) $('pageSizeSelect').value = String(pageSize);
  applySortDirIcon();
  syncStatsCollapseUI();
  on('statsCollapseBtn', 'click', () => { statsCollapsed = !statsCollapsed; syncStatsCollapseUI(); persistViewPrefs(); });
  on('sbTodayStripBtn', 'click', () => vscode.postMessage({ type: 'openStatsPanel', tab: 'tokens' }));
  const wrap = $('sbTodayWrap'), pop = $('sbTodayPopover');
  if (wrap && pop) {
    const show = () => { if (!statsCollapsed && lastTodayStats) pop.hidden = false; };
    const hide = () => { pop.hidden = true; };
    wrap.addEventListener('mouseenter', show); wrap.addEventListener('mouseleave', hide);
    wrap.addEventListener('focusin', show); wrap.addEventListener('focusout', hide);
  }
})();

// ── 刷新旋转态 ──
const REFRESH_SPIN_SELECTOR = '#refreshAllBtn, .icon-btn.is-refresh';
function toggleRefreshSpin(el, onFlag) {
  if (!el) return;
  if (el.__kiteRefreshTimer) { clearTimeout(el.__kiteRefreshTimer); el.__kiteRefreshTimer = null; }
  el.classList.toggle('is-spinning', !!onFlag);
  if (onFlag) el.__kiteRefreshTimer = setTimeout(() => { el.classList.remove('is-spinning'); el.__kiteRefreshTimer = null; }, 60000);
}
const setRefreshSpinning = (sel, onFlag) => document.querySelectorAll(sel).forEach(el => toggleRefreshSpin(el, onFlag));
const refreshingTimers = new Map();
function markEmailRefreshing(email, onFlag) {
  const low = String(email || '').toLowerCase();
  if (!low) return;
  const old = refreshingTimers.get(low);
  if (old) { clearTimeout(old); refreshingTimers.delete(low); }
  if (onFlag) {
    refreshingEmails.add(low);
    refreshingTimers.set(low, setTimeout(() => { refreshingEmails.delete(low); refreshingTimers.delete(low); renderAccounts(); }, 60000));
  } else refreshingEmails.delete(low);
}
const refreshUsage = (btn, email) => { toggleRefreshSpin(btn, true); markEmailRefreshing(email, true); renderAccounts(); vscode.postMessage({ type: 'refreshUsage', email }); };

// 添加账号弹窗 + 搜索/排序/隐私/导出
const setAddModal = (open) => setHid('addAccountModal', !open);
on('addAccountBtn', 'click', () => setAddModal(true));
bindOverlayClose('addAccountModal', ['closeAddModal'], () => setAddModal(false));
for (const [id, msg] of [['btnOAuth', { type: 'oauthLogin', openBrowser: false, copyUrl: false }], ['btnImport', { type: 'importLocal' }], ['btnImportCockpit', { type: 'importFromCockpitTools' }], ['btnImportManager', { type: 'importFromAntigravityManager' }]]) {
  on(id, 'click', () => { setAddModal(false); vscode.postMessage(msg); });
}
on('btnImportJson', 'click', () => { setAddModal(false); openSmartImportModal(); });

on('searchInput', 'input', (e) => { searchTerm = e.target.value.toLowerCase(); currentPage = 1; setHid('searchClear', !searchTerm); renderAccounts(); });
on('searchClear', 'click', () => { if ($('searchInput')) $('searchInput').value = ''; searchTerm = ''; currentPage = 1; setHid('searchClear', true); renderAccounts(); });
on('sortSelect', 'change', (e) => { sortBy = e.target.value; currentPage = 1; persistViewPrefs(); renderAccounts(); });
on('pageSizeSelect', 'change', (e) => { pageSize = parseInt(e.target.value, 10) || 0; currentPage = 1; persistViewPrefs(); renderAccounts(); });
on('sortDirectionBtn', 'click', () => { sortDir = sortDir === 'desc' ? 'asc' : 'desc'; applySortDirIcon(); persistViewPrefs(); currentPage = 1; renderAccounts(); });
on('refreshAllBtn', 'click', () => { setRefreshSpinning(REFRESH_SPIN_SELECTOR, true); vscode.postMessage({ type: 'refreshAll' }); });
on('exportAccountsBtn', 'click', () => vscode.postMessage({ type: 'exportAccounts' }));

const PRIVACY_EYE_SVG = '<svg class="privacy-eye" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const PRIVACY_EYE_OFF_SVG = '<svg class="privacy-eye" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19C5 19 1 12 1 12a20.29 20.29 0 0 1 5.06-5.94"/><path d="M9.9 4.24A10.84 10.84 0 0 1 12 4c7 0 11 8 11 8a20.88 20.88 0 0 1-2.16 3.19"/><path d="M14.12 14.12A3 3 0 0 1 9.88 9.88"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
function syncPrivacyBtnUI() {
  const btn = $('privacyModeBtn');
  if (!btn) return;
  btn.classList.toggle('is-active', privacyMode);
  btn.innerHTML = privacyMode ? PRIVACY_EYE_OFF_SVG : PRIVACY_EYE_SVG;
  btn.title = privacyMode ? tl('privacyOn') : tl('privacyOff');
}
on('privacyModeBtn', 'click', () => { privacyMode = !privacyMode; syncPrivacyBtnUI(); vscode.postMessage({ type: 'privacyChanged', enabled: privacyMode }); renderAccounts(); });
if (readState()._privacy) { privacyMode = true; syncPrivacyBtnUI(); }

// ── 筛选下拉与激活条件条 ──
const filterCheckRow = (kind, value, count, checked, label) =>
  `<label class="filter-option-check"><input type="checkbox" data-kind="${kind}" data-value="${attrEsc(value)}"${checked ? ' checked' : ''}><span>${escHtml(label || value)}</span><span style="margin-left:auto;opacity:0.55;font-size:12px">${count}</span></label>`;

function renderFilterDropdown() {
  const planList = $('filterPlanList'), tagList = $('filterTagList'), statusList = $('filterStatusList');
  if (!planList || !tagList || !statusList) return;
  try {
    const plans = {}, tagCounts = {};
    let activeCnt = 0, disabledCnt = 0;
    for (const a of accounts) {
      const p = ((a.usage && a.usage.tierId) || tl('unknown')).toUpperCase();
      plans[p] = (plans[p] || 0) + 1;
      for (const t of getAccTags(a)) tagCounts[t] = (tagCounts[t] || 0) + 1;
      if (a.disabled) disabledCnt++; else activeCnt++;
    }
    const planKeys = Object.keys(plans).sort(), tags = Object.keys(tagCounts).sort();
    if ($('filterPlanSection')) $('filterPlanSection').style.display = planKeys.length ? '' : 'none';
    if ($('filterTagSection')) $('filterTagSection').style.display = tags.length ? '' : 'none';
    planList.innerHTML = planKeys.map(p => filterCheckRow('plan', p, plans[p], filterPlans.has(p), planTierLabel(p))).join('');
    tagList.innerHTML = tags.map(t => filterCheckRow('tag', t, tagCounts[t], filterTags.has(t))).join('');
    statusList.innerHTML = [['all', tl('filterAll'), accounts.length], ['active', tl('active'), activeCnt], ['disabled', tl('disabled'), disabledCnt]]
      .map(([k, lbl, c]) => filterCheckRow('status', k, c, activeFilter === k, lbl)).join('');
  } catch (err) {
    planList.innerHTML = `<div class="panel-render-error">${escHtml(tl('renderPanelError', err && err.message ? err.message : String(err)))}</div>`;
    tagList.innerHTML = statusList.innerHTML = '';
  }
}

function updateFilterTriggerLabel() {
  const n = filterPlans.size + filterTags.size + (activeFilter !== 'all' ? 1 : 0);
  if ($('filterLabel')) $('filterLabel').textContent = n > 0 ? tl('filteredCount', n) : tl('filterAll');
}

function clearAllFilters(keepSearch) {
  if (!keepSearch) { searchTerm = ''; if ($('searchInput')) $('searchInput').value = ''; if ($('searchClear')) $('searchClear').hidden = true; }
  activeFilter = 'all'; filterTags.clear(); filterPlans.clear();
  persistTagFilters(); renderFilterDropdown(); updateFilterTriggerLabel(); currentPage = 1; renderAccounts();
}

function toggleTagFilter(tag) {
  if (!tag) return;
  if (filterTags.has(tag)) filterTags.delete(tag); else filterTags.add(tag);
  persistTagFilters(); currentPage = 1; updateFilterTriggerLabel(); renderAccounts();
}

(function bindFilters() {
  const trig = $('filterTrigger'), dd = $('filterDropdown');
  if (trig && dd) {
    trig.addEventListener('click', (e) => { e.stopPropagation(); if (dd.hidden) renderFilterDropdown(); dd.hidden = !dd.hidden; });
    document.addEventListener('click', (e) => { if (!dd.hidden && !dd.contains(e.target) && e.target !== trig) dd.hidden = true; });
    dd.addEventListener('change', (e) => {
      const cb = e.target.closest('input[type="checkbox"]');
      if (!cb) return;
      const { kind, value } = cb.dataset;
      if (kind === 'plan') (cb.checked ? filterPlans.add(value) : filterPlans.delete(value));
      else if (kind === 'tag') { cb.checked ? filterTags.add(value) : filterTags.delete(value); persistTagFilters(); }
      else if (kind === 'status') {
        activeFilter = cb.checked ? value : 'all';
        dd.querySelectorAll('input[data-kind="status"]').forEach(x => { x.checked = x.dataset.value === activeFilter; });
      }
      currentPage = 1; updateFilterTriggerLabel(); renderAccounts();
    });
  }
  on('filterClearBtn', 'click', () => { clearAllFilters(true); if (dd) dd.hidden = true; });
  on('activeFilterBar', 'click', (e) => {
    if (e.target.closest('#activeFilterClearBtn')) { clearAllFilters(false); return; }
    const pill = e.target.closest('.active-filter-pill');
    if (!pill) return;
    const { clear: kind, val } = pill.dataset;
    if (kind === 'search') { searchTerm = ''; if ($('searchInput')) $('searchInput').value = ''; if ($('searchClear')) $('searchClear').hidden = true; }
    else if (kind === 'status') activeFilter = 'all';
    else if (kind === 'plan' && val) filterPlans.delete(val);
    else if (kind === 'tag' && val) { filterTags.delete(val); persistTagFilters(); }
    currentPage = 1; renderFilterDropdown(); updateFilterTriggerLabel(); renderAccounts();
  });
  updateFilterTriggerLabel();
})();

function renderActiveFilterBar() {
  const bar = $('activeFilterBar');
  if (!bar) return;
  const pill = (clear, text, val) => `<button type="button" class="active-filter-pill" data-clear="${clear}"${val !== undefined ? ` data-val="${attrEsc(val)}"` : ''}>${escHtml(text)}<span class="pill-x">×</span></button>`;
  const pills = [];
  if (searchTerm) pills.push(pill('search', searchTerm));
  if (activeFilter !== 'all') pills.push(pill('status', activeFilter === 'active' ? tl('active') : tl('disabled')));
  filterPlans.forEach(p => pills.push(pill('plan', planTierLabel(p), p)));
  filterTags.forEach(t => pills.push(pill('tag', t, t)));
  bar.hidden = pills.length === 0;
  bar.innerHTML = pills.length ? `<span class="active-filter-label">${escHtml(tl('activeFilters'))}</span>${pills.join('')}<button type="button" class="active-filter-clear" id="activeFilterClearBtn">${escHtml(tl('clearFilterShort'))}</button>` : '';
}

// ── 多选批量操作 ──
function getVisibleAccounts() {
  return accounts.filter(a => {
    if (searchTerm && !(a.email || '').toLowerCase().includes(searchTerm) && !(a.name || '').toLowerCase().includes(searchTerm) && !getAccTags(a).some(t => t.toLowerCase().includes(searchTerm))) return false;
    if (activeFilter === 'active' && a.disabled) return false;
    if (activeFilter === 'disabled' && !a.disabled) return false;
    if (filterTags.size > 0) {
      const at = getAccTags(a);
      if (at.length > 0 ? !at.some(t => filterTags.has(t)) : !filterTags.has(tl('untagged'))) return false;
    }
    if (filterPlans.size > 0 && !filterPlans.has(((a.usage && a.usage.tierId) || tl('unknown')).toUpperCase())) return false;
    return true;
  });
}

function updateBatchCount() {
  if ($('batchCount')) $('batchCount').textContent = tl('selectedCount', selectedEmails.size);
  const allCb = $('batchCheckAll'), visible = getVisibleAccounts();
  if (allCb) allCb.checked = visible.length > 0 && visible.every(a => selectedEmails.has(a.email));
}

function setSelectMode(onFlag) {
  selectMode = onFlag;
  if ($('selectModeBtn')) $('selectModeBtn').classList.toggle('is-active', selectMode);
  if ($('batchBar')) $('batchBar').hidden = !selectMode;
  if (!selectMode) selectedEmails.clear();
  updateBatchCount(); renderAccounts();
}
on('selectModeBtn', 'click', () => setSelectMode(!selectMode));
on('batchCancelBtn', 'click', () => setSelectMode(false));
on('batchCheckAll', 'change', (e) => {
  getVisibleAccounts().forEach(a => (e.target.checked ? selectedEmails.add(a.email) : selectedEmails.delete(a.email)));
  updateBatchCount(); renderAccounts();
});
on('batchTagBtn', 'click', () => { if (!selectedEmails.size) { showToast(tl('pickFirst'), 'warning'); return; } openTagEditModalBatch([...selectedEmails]); });
on('batchEnableBtn', 'click', () => { if (selectedEmails.size) vscode.postMessage({ type: 'batchEnable', emails: [...selectedEmails] }); });
on('batchDisableBtn', 'click', () => { if (selectedEmails.size) vscode.postMessage({ type: 'batchDisable', emails: [...selectedEmails] }); });
on('batchExportBtn', 'click', () => { if (!selectedEmails.size) { showToast(tl('pickFirst'), 'warning'); return; } vscode.postMessage({ type: 'batchExport', emails: [...selectedEmails] }); });
on('batchDeleteBtn', 'click', () => {
  if (!selectedEmails.size) return;
  showConfirm(tl('confirmBatchDelete', selectedEmails.size), {
    title: tl('batchDeleteTitle'), okText: tl('batchDelete'),
    onConfirm: () => { vscode.postMessage({ type: 'batchDelete', emails: [...selectedEmails] }); selectedEmails.clear(); updateBatchCount(); }
  });
});

// ── 标签编辑弹窗 ──
function openTagEditOverlay(title) {
  setHid('tagEditOverlay', false); setTxt('tagEditTitle', title);
  if ($('tagEditInput')) { $('tagEditInput').value = ''; $('tagEditInput').focus(); }
  renderTagEditUI();
}
function openTagEditModal(email) {
  tagEditMode = 'edit'; tagEditEmail = email; tagEditBatchEmails = null;
  const acc = accounts.find(a => sameEmail(a.email, email));
  tagEditPendingTags = acc ? [...getAccTags(acc)] : [];
  openTagEditOverlay(tl('editTagsFor', privacyMode ? maskEmail(email) : email.split('@')[0]));
}
function openTagEditModalBatch(emails) {
  tagEditMode = 'batch'; tagEditEmail = null; tagEditBatchEmails = [...emails];
  const ba = emails.map(e => accounts.find(a => sameEmail(a.email, e))).filter(Boolean);
  tagEditPendingTags = ba.length ? [...new Set(getAccTags(ba[0]))].filter(t => ba.every(a => getAccTags(a).includes(t))) : [];
  openTagEditOverlay(tl('tagBatchTitle', emails.length));
}
function renderTagEditUI() {
  const sel = $('tagEditSelected'), ex = $('tagEditExisting');
  if (!sel || !ex) return;
  const emptySpan = `<span style="color:var(--muted);font-size:12px">${escHtml(tl('noTags'))}</span>`;
  sel.innerHTML = tagEditPendingTags.length ? tagEditPendingTags.map(t => `<span class="tag-edit-chip" data-tag="${attrEsc(t)}">${escHtml(t)}<span class="tag-edit-remove">×</span></span>`).join('') : emptySpan;
  const pending = new Set(tagEditPendingTags), delTip = attrEsc(tl('deleteTagTitle'));
  ex.innerHTML = getTagList().map(t => `<span class="tag-edit-opt${pending.has(t) ? ' is-selected' : ''}" data-tag="${attrEsc(t)}" role="button" tabindex="0"><span class="tag-edit-opt-label">${escHtml(t)}</span><button type="button" class="tag-edit-opt-del" data-tag="${attrEsc(t)}" title="${delTip}" aria-label="${delTip}">×</button></span>`).join('') || emptySpan;
}
function addTagFromInput() {
  const inp = $('tagEditInput'), val = inp && inp.value.trim();
  if (!val) return;
  if (!tagEditPendingTags.includes(val)) { tagEditPendingTags.push(val); renderTagEditUI(); }
  inp.value = ''; inp.focus();
}
function closeTagEditModal() { $('tagEditOverlay').hidden = true; tagEditMode = tagEditEmail = tagEditBatchEmails = null; tagEditPendingTags = []; }
function saveTagEdit() {
  if (tagEditMode === 'edit' && tagEditEmail) vscode.postMessage({ type: 'updateTag', email: tagEditEmail, tags: [...tagEditPendingTags] });
  else if (tagEditMode === 'batch' && tagEditBatchEmails?.length) vscode.postMessage({ type: 'batchTag', emails: tagEditBatchEmails, tags: [...tagEditPendingTags] });
  closeTagEditModal();
}
(function bindTagEdit() {
  on('tagEditSelected', 'click', (e) => {
    const chip = e.target.closest('.tag-edit-remove')?.closest('.tag-edit-chip');
    if (!chip) return;
    e.stopPropagation(); tagEditPendingTags = tagEditPendingTags.filter(x => x !== chip.dataset.tag); renderTagEditUI();
  });
  const toggleOpt = (tag) => { if (!tag) return; tagEditPendingTags = tagEditPendingTags.includes(tag) ? tagEditPendingTags.filter(x => x !== tag) : [...tagEditPendingTags, tag]; renderTagEditUI(); };
  on('tagEditExisting', 'click', (e) => {
    const delBtn = e.target.closest('.tag-edit-opt-del');
    if (delBtn) {
      e.stopPropagation();
      const tag = delBtn.dataset.tag;
      if (!tag) return;
      showConfirm(tl('confirmDeleteTag', tag, accounts.filter(a => getAccTags(a).includes(tag)).length), {
        title: tl('deleteTagTitle'), okText: tl('deleteTagBtn'),
        onConfirm: () => {
          tagEditPendingTags = tagEditPendingTags.filter(x => x !== tag);
          if (filterTags.delete(tag)) { persistTagFilters(); renderFilterDropdown(); updateFilterTriggerLabel(); }
          accounts.forEach(a => { if (Array.isArray(a.tags)) a.tags = a.tags.filter(x => x !== tag); if (a.tag === tag) delete a.tag; });
          renderTagEditUI(); renderAccounts(); vscode.postMessage({ type: 'deleteTag', tag });
        }
      });
      return;
    }
    const opt = e.target.closest('.tag-edit-opt');
    if (opt) toggleOpt(opt.dataset.tag);
  });
  on('tagEditExisting', 'keydown', (e) => {
    if (e.target.closest('.tag-edit-opt-del')) return;
    const opt = e.target.closest('.tag-edit-opt');
    if (opt && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleOpt(opt.dataset.tag); }
  });
  bindOverlayClose('tagEditOverlay', ['tagEditClose', 'tagEditCancel'], closeTagEditModal);
  on('tagEditSave', 'click', saveTagEdit);
  on('tagEditAddBtn', 'click', addTagFromInput);
  on('tagEditInput', 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTagFromInput(); } });
})();

// ── 通用询问/确认/Toast 弹窗 ──
let askId = null, _confirmCb = null, authWaitTimer = null, authWaitStartedAt = 0;
const askQueue = [];
function renderAsk(data) {
  const ov = $('askOverlay');
  if (!ov) return;
  askId = data.id || null;
  $('askTitle').textContent = data.title || '';
  $('askMeta').textContent = data.meta || ''; $('askMeta').hidden = !data.meta;
  $('askMessage').textContent = data.message || ''; $('askMessage').hidden = !data.message;
  $('askOk').textContent = data.okText || tl('ok');
  $('askCancel').textContent = data.cancelText || tl('askCancelBtn');
  ov.hidden = false;
  if (document.hasFocus()) $('askOk').focus();
}
function closeAskOverlay() { if ($('askOverlay')) $('askOverlay').hidden = true; askId = null; }
function showNextAsk() { const next = askQueue.shift(); if (next) renderAsk(next); }
function showAsk(data) { if (askId) askQueue.push(data); else renderAsk(data); }
function answerAsk(ok) { const id = askId; closeAskOverlay(); if (id) vscode.postMessage({ type: 'askResult', id, ok }); showNextAsk(); }
on('askOk', 'click', () => answerAsk(true));
on('askCancel', 'click', () => answerAsk(false));
on('askClose', 'click', () => answerAsk(false));

function showConfirm(message, opts = {}) {
  const okBtn = $('confirmOk');
  if (!$('confirmTitle') || !$('confirmMessage') || !okBtn) return;
  $('confirmTitle').textContent = opts.title || tl('confirmTitle');
  $('confirmMessage').textContent = message;
  okBtn.textContent = opts.okText || tl('ok');
  okBtn.style.background = opts.danger === false ? 'var(--ac-emerald, #10b981)' : 'var(--gh-red, #f85149)';
  _confirmCb = opts.onConfirm || null;
  $('confirmOverlay').hidden = false;
}
function closeConfirm() { if ($('confirmOverlay')) $('confirmOverlay').hidden = true; _confirmCb = null; }
bindOverlayClose('confirmOverlay', ['confirmClose', 'confirmCancel'], closeConfirm);
on('confirmOk', 'click', () => { const cb = _confirmCb; closeConfirm(); if (cb) cb(); });

const WARN_ERR_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="8" r="6.5"/><line x1="8" y1="5" x2="8" y2="9" stroke-linecap="round"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor" stroke="none"/></svg>';
const TOAST_ICONS = {
  success: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8l3 3 7-7"/></svg>',
  error: WARN_ERR_SVG, warning: WARN_ERR_SVG,
  info: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="8" r="6.5"/><line x1="8" y1="11.5" x2="8" y2="7.5" stroke-linecap="round"/><circle cx="8" cy="4.8" r="0.6" fill="currentColor" stroke="none"/></svg>',
};

function showToast(message, type = 'info', duration, raw = false) {
  const dur = duration == null ? (type === 'error' ? 10000 : type === 'warning' ? 6000 : 3000) : duration;
  let container = $('toastContainer');
  if (!container) { container = document.createElement('div'); container.id = 'toastContainer'; container.className = 'toast-container'; document.body.appendChild(container); }
  const existing = container.querySelector('.toast');
  if (existing && (!Number(existing.dataset.protectUntil || 0) || Date.now() >= Number(existing.dataset.protectUntil))) existing.remove();
  const toast = document.createElement('div');
  toast.className = 'toast toast-' + type;
  const icon = type === 'loading' ? '<span class="toast-spinner"></span>' : '<span class="toast-icon">' + (TOAST_ICONS[type] || TOAST_ICONS.info) + '</span>';
  toast.innerHTML = `${icon}<span class="toast-msg">${raw ? String(message) : escHtml(message)}</span><button type="button" class="toast-close" aria-label="Close">×</button>`;
  if (dur > 0 && (type === 'error' || type === 'warning' || dur >= ERROR_TOAST_PROTECT_MS)) toast.dataset.protectUntil = String(Date.now() + dur);
  let hideTimer = null;
  toast.querySelector('.toast-close')?.addEventListener('click', () => { if (hideTimer) clearTimeout(hideTimer); toast.remove(); });
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  if (dur > 0) hideTimer = setTimeout(() => { toast.classList.remove('show'); setTimeout(() => toast.remove(), 300); }, dur);
  return toast;
}

function setAuthWaitBar(action, active) {
  const bar = $('authWaitBar');
  if (!bar) return;
  if (authWaitTimer) { clearInterval(authWaitTimer); authWaitTimer = null; }
  if (!active) { authWaitStartedAt = 0; bar.hidden = true; bar.innerHTML = ''; return; }
  authWaitStartedAt = Date.now();
  const label = action === 'oauth' ? tl('oauthWaiting') : tl('detectingLocal');
  const render = () => { bar.innerHTML = `<span class="auth-wait-spinner"></span><span class="auth-wait-text">${escHtml(label)}</span><span class="auth-wait-sec">${Math.max(0, Math.floor((Date.now() - authWaitStartedAt) / 1000))}s</span>`; };
  bar.hidden = false; render(); authWaitTimer = setInterval(render, 1000);
}

// ── Google OAuth 弹窗 ──
let oauthElapsedTimer = null, oauthStartedAt = 0, oauthCopyResetTimer = null, oauthSubmitting = false, oauthChannel = 'unified';
function syncOAuthChannelUI(ch) {
  oauthChannel = (ch === 'personal' || ch === 'gcp') ? ch : 'unified';
  const isPersonal = oauthChannel === 'personal', isGcp = oauthChannel === 'gcp';
  const btnPer = $('oauthChPersonal'), btnUni = $('oauthChUnified');
  if (btnPer) { btnPer.classList.toggle('is-active', isPersonal); btnPer.setAttribute('aria-selected', isPersonal ? 'true' : 'false'); }
  if (btnUni) { btnUni.classList.toggle('is-active', !isPersonal); btnUni.setAttribute('aria-selected', !isPersonal ? 'true' : 'false'); }
  if ($('oauthGcpRow')) $('oauthGcpRow').hidden = isPersonal;
  if ($('oauthGcpCheck')) $('oauthGcpCheck').checked = isGcp;
  setTxt('oauthTipTitle', isPersonal ? tl('oauthTipPersonalTitle') : (isGcp ? tl('oauthTipGcpTitle') : tl('oauthTipUnifiedTitle')));
  setTxt('oauthTipDesc', isPersonal ? tl('oauthTipPersonalDesc') : (isGcp ? tl('oauthTipGcpDesc') : tl('oauthTipUnifiedDesc')));
}
function resetOAuthSubmitBtn() { oauthSubmitting = false; if ($('oauthSubmitBtn')) $('oauthSubmitBtn').disabled = false; if ($('oauthSubmitText')) $('oauthSubmitText').textContent = tl('oauthSubmitCallback'); }
function setOAuthCopyIconState(copied) {
  const btn = $('oauthCopyBtn');
  if (!btn) return;
  btn.classList.toggle('is-copied', !!copied);
  btn.title = copied ? tl('oauthCopied') : tl('oauthCopyLink');
  const c = btn.querySelector('.oauth-icon-copy'), k = btn.querySelector('.oauth-icon-check');
  if (c) c.hidden = !!copied; if (k) k.hidden = !copied;
}
function flashOAuthCopiedState() {
  if (oauthCopyResetTimer) clearTimeout(oauthCopyResetTimer);
  setOAuthCopyIconState(true);
  oauthCopyResetTimer = setTimeout(() => { setOAuthCopyIconState(false); oauthCopyResetTimer = null; }, 2000);
}
function setOAuthError(message) {
  const el = $('oauthErrorMsg');
  if (!el) return;
  el.textContent = String(message || '');
  el.hidden = !el.textContent;
}
function closeOAuthModalLocal() {
  if (oauthElapsedTimer) { clearInterval(oauthElapsedTimer); oauthElapsedTimer = null; }
  if (oauthCopyResetTimer) { clearTimeout(oauthCopyResetTimer); oauthCopyResetTimer = null; }
  oauthStartedAt = 0; resetOAuthSubmitBtn(); setOAuthError(''); setOAuthCopyIconState(false);
  if ($('oauthModal')) $('oauthModal').hidden = true;
}
function handleOAuthSessionMsg(msg) {
  if (!msg || !msg.active) { closeOAuthModalLocal(); return; }
  if (!$('oauthModal')) return;
  syncOAuthChannelUI(msg.channel || oauthChannel);
  if ($('oauthAuthUrl')) $('oauthAuthUrl').value = msg.authUrl || '';
  if ($('oauthCallbackInput')) $('oauthCallbackInput').value = '';
  setOAuthError(''); resetOAuthSubmitBtn(); setOAuthCopyIconState(false);
  if (oauthElapsedTimer) clearInterval(oauthElapsedTimer);
  oauthStartedAt = Date.now();
  const tick = () => { if ($('oauthElapsed') && oauthStartedAt) $('oauthElapsed').textContent = Math.max(0, Math.floor((Date.now() - oauthStartedAt) / 1000)) + 's'; };
  tick(); oauthElapsedTimer = setInterval(tick, 1000);
  $('oauthModal').hidden = false;
  if (msg.copied) flashOAuthCopiedState();
}
(function bindOAuthModal() {
  const cancelFlow = () => { closeOAuthModalLocal(); vscode.postMessage({ type: 'oauthCancel' }); };
  const restartWithChannel = (nextCh) => {
    syncOAuthChannelUI(nextCh);
    setOAuthError('');
    vscode.postMessage({ type: 'oauthLogin', openBrowser: false, copyUrl: false, channel: oauthChannel });
  };
  const submitCb = () => {
    if (oauthSubmitting) return;
    oauthSubmitting = true; setOAuthError('');
    if ($('oauthSubmitBtn')) $('oauthSubmitBtn').disabled = true;
    if ($('oauthSubmitText')) $('oauthSubmitText').textContent = tl('oauthSubmitting');
    vscode.postMessage({ type: 'oauthSubmitCallback', callbackUrl: $('oauthCallbackInput')?.value || '' });
  };
  bindOverlayClose('oauthModal', ['oauthModalClose', 'oauthCancelBtn'], cancelFlow);
  on('oauthChPersonal', 'click', () => { if (oauthChannel !== 'personal') restartWithChannel('personal'); });
  on('oauthChUnified', 'click', () => { if (oauthChannel === 'personal') restartWithChannel($('oauthGcpCheck')?.checked ? 'gcp' : 'unified'); });
  on('oauthGcpCheck', 'change', (e) => { if (oauthChannel !== 'personal') restartWithChannel(e.target.checked ? 'gcp' : 'unified'); });
  on('oauthCopyBtn', 'click', () => { $('oauthAuthUrl')?.select(); vscode.postMessage({ type: 'oauthCopyUrl' }); });
  on('oauthOpenBrowserBtn', 'click', () => vscode.postMessage({ type: 'oauthOpenBrowser' }));
  on('oauthRegenerateBtn', 'click', () => restartWithChannel(oauthChannel));
  on('oauthSubmitBtn', 'click', submitCb);
  on('oauthAuthUrl', 'click', () => $('oauthAuthUrl')?.select());
  on('oauthCallbackInput', 'input', () => setOAuthError(''));
  on('oauthCallbackInput', 'keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submitCb(); } });
})();

// ── 智能导入弹窗 ──
let smartImportBusy = false, smartImportPreviewTimer = null;
const SI_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const SI_RT_RE = /1\/\/(?:[A-Za-z0-9_]|-(?!-{2,}))+/g;
const SI_AT_RE = /ya29\.(?:[A-Za-z0-9._]|-(?!-{2,}))+/g;

const classifyPreview = (em, hasTok) => (em && hasTok ? { kind: 'ok', email: em } : !em && hasTok ? { kind: 'missing_email' } : em ? { kind: 'missing_token' } : { kind: 'unmatched' });

function previewSmartRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'unmatched' };
  const nested = raw.token && typeof raw.token === 'object' && !Array.isArray(raw.token) ? raw.token : null;
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  const rawEm = s(raw.email) || s(raw.mail) || s(raw.id_token_email) || (s(raw.account).includes('@') ? s(raw.account) : '');
  const em = rawEm && SI_EMAIL_RE.test(rawEm) && rawEm.match(SI_EMAIL_RE)[0] === rawEm ? rawEm.toLowerCase() : '';
  const hasTok = Boolean(s(raw.refresh_token) || s(raw.refreshToken) || s(raw.rt) || s(raw.access_token) || s(raw.accessToken) || s(raw.at) || (nested && (s(nested.refresh_token) || s(nested.refreshToken) || s(nested.access_token) || s(nested.accessToken))));
  return classifyPreview(em, hasTok);
}

function previewSmartImportText(rawText) {
  const cleaned = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) return { empty: true, unique: 0, dup: 0, missingEmail: 0, missingToken: 0, unmatched: 0, badJson: false };
  const seen = new Set();
  let dup = 0, missingEmail = 0, missingToken = 0, unmatched = 0, badJson = false;
  const add = (r) => {
    if (r.kind === 'ok') { if (seen.has(r.email)) dup++; else seen.add(r.email); }
    else { unmatched++; if (r.kind === 'missing_email') missingEmail++; else if (r.kind === 'missing_token') missingToken++; }
  };
  if (cleaned[0] === '{' || cleaned[0] === '[') {
    try {
      const p = JSON.parse(cleaned);
      const arr = Array.isArray(p) ? p : (p && typeof p === 'object' ? (Array.isArray(p.accounts) ? p.accounts : Array.isArray(p.items) ? p.items : Array.isArray(p.data) ? p.data : [p]) : []);
      arr.forEach(x => add(previewSmartRecord(x)));
      return { empty: false, unique: seen.size, dup, missingEmail, missingToken, unmatched, badJson: false };
    } catch { badJson = true; }
  }
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const ln = rawLine.trim();
    if (!ln || ln[0] === '#' || ln.startsWith('//')) continue;
    if (ln[0] === '{' && ln[ln.length - 1] === '}') { try { const r = previewSmartRecord(JSON.parse(ln)); if (r.kind !== 'unmatched') { add(r); continue; } } catch {} }
    const hasAt = ln.includes('@'), hasRt = ln.includes('1//'), hasTk = ln.includes('ya29.');
    if (!hasAt && !hasRt && !hasTk) { unmatched++; continue; }
    const em = hasAt ? (ln.match(SI_EMAIL_RE)?.[0] || '').toLowerCase() : '';
    const hasTok = (hasRt && (ln.match(SI_RT_RE) || []).some(t => t.length >= 23)) || (hasTk && (ln.match(SI_AT_RE) || []).some(t => t.length >= 25));
    add(classifyPreview(em, hasTok));
  }
  return { empty: false, unique: seen.size, dup, missingEmail, missingToken, unmatched, badJson: seen.size === 0 && missingEmail === 0 && badJson };
}

function setSmartImportError(msg) { const el = $('smartImportError'); if (el) { el.textContent = String(msg || ''); el.hidden = !el.textContent; } }
function renderSmartImportPreview() {
  const input = $('smartImportInput'), sumEl = $('smartImportSummary'), clearBtn = $('smartImportClearBtn'), submitBtn = $('smartImportSubmitBtn');
  if (!input || !sumEl) return;
  const raw = input.value || '', stats = previewSmartImportText(raw);
  if (clearBtn) clearBtn.disabled = smartImportBusy || !raw.trim();
  sumEl.classList.remove('is-ready', 'is-warn');
  if (stats.empty) { sumEl.textContent = tl('smartImportIdleTip'); if (submitBtn) submitBtn.disabled = true; return; }
  if (stats.unique > 0) {
    const parts = [tl('smartImportPreviewOk', stats.unique)];
    if (stats.dup) parts.push(tl('smartImportPreviewDup', stats.dup));
    if (stats.missingEmail) parts.push(tl('smartImportPreviewMissingEmail', stats.missingEmail));
    if (stats.missingToken) parts.push(tl('smartImportPreviewMissingToken', stats.missingToken));
    const other = stats.unmatched - stats.missingEmail - stats.missingToken;
    if (other > 0) parts.push(tl('smartImportPreviewUnmatched', other));
    sumEl.textContent = parts.join(' · '); sumEl.classList.add('is-ready');
  } else {
    sumEl.classList.add('is-warn');
    sumEl.textContent = stats.badJson ? tl('smartImportPreviewBadJson') : stats.missingEmail ? tl('smartImportPreviewMissingEmail', stats.missingEmail) : stats.missingToken ? tl('smartImportPreviewMissingToken', stats.missingToken) : tl('smartImportPreviewNone');
  }
  if (submitBtn) submitBtn.disabled = smartImportBusy;
}
function setSmartImportBusy(mode) {
  smartImportBusy = Boolean(mode);
  const hasVal = !!($('smartImportInput')?.value.trim());
  if ($('smartImportFileBtn')) $('smartImportFileBtn').disabled = smartImportBusy;
  if ($('smartImportFileText')) $('smartImportFileText').textContent = mode === 'file' ? tl('smartImportPickingFile') : tl('smartImportPickFile');
  if ($('smartImportSubmitBtn')) { $('smartImportSubmitBtn').classList.toggle('is-loading', mode === 'text'); $('smartImportSubmitBtn').disabled = smartImportBusy || !hasVal; }
  if ($('smartImportSubmitText')) $('smartImportSubmitText').textContent = mode === 'text' ? tl('smartImportSubmitting') : tl('smartImportSubmit');
  if ($('smartImportClearBtn')) $('smartImportClearBtn').disabled = smartImportBusy || !hasVal;
}
function openSmartImportModal() {
  if (!$('smartImportModal')) return;
  setSmartImportError(''); setSmartImportBusy(null); renderSmartImportPreview();
  $('smartImportModal').hidden = false; $('smartImportInput')?.focus();
}
function closeSmartImportModal(clearText) {
  if (smartImportPreviewTimer) { clearTimeout(smartImportPreviewTimer); smartImportPreviewTimer = null; }
  if (clearText && $('smartImportInput')) $('smartImportInput').value = '';
  setSmartImportError(''); setSmartImportBusy(null);
  if ($('smartImportModal')) $('smartImportModal').hidden = true;
}
(function bindSmartImport() {
  const safeClose = () => { if (!smartImportBusy) closeSmartImportModal(false); };
  const submitText = () => { if (smartImportBusy || !$('smartImportInput') || !$('smartImportInput').value.trim()) return; setSmartImportError(''); setSmartImportBusy('text'); vscode.postMessage({ type: 'importFromText', text: $('smartImportInput').value }); };
  bindOverlayClose('smartImportModal', ['smartImportClose', 'smartImportCancelBtn'], safeClose);
  on('smartImportClearBtn', 'click', () => { if (smartImportBusy || !$('smartImportInput')) return; $('smartImportInput').value = ''; setSmartImportError(''); renderSmartImportPreview(); $('smartImportInput').focus(); });
  on('smartImportFileBtn', 'click', () => { if (smartImportBusy) return; setSmartImportError(''); setSmartImportBusy('file'); vscode.postMessage({ type: 'importFromJsonFile' }); });
  on('smartImportSubmitBtn', 'click', submitText);
  on('smartImportInput', 'input', () => { setSmartImportError(''); if (smartImportPreviewTimer) clearTimeout(smartImportPreviewTimer); smartImportPreviewTimer = setTimeout(() => { smartImportPreviewTimer = null; renderSmartImportPreview(); }, 80); });
  on('smartImportInput', 'keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submitText(); } else if (e.key === 'Escape') { e.preventDefault(); safeClose(); } });
})();

// ── 设置弹窗与状态栏样式预览（严格保留 check_sb_demo / E2 锚点） ──
const SETTINGS_BOOLS = [
  ['setUpdateAutoCheck', 'updateAutoCheck'], ['setUpdateAutoInstall', 'updateAutoInstall'], ['setAutoConfirm', 'autoConfirmDeclaration'],
  ['setSyncGemini', 'syncGeminiFiles'], ['setSyncRemoteAuth', 'syncRemoteAuth'], ['setCardTokens', 'sidebarShowCardTokens'],
  ['setStatusEnabled', 'statusBarEnabled'], ['setStatusAccount', 'statusBarAccount'], ['setStatusModels', 'statusBarModels'],
  ['setStatusCredits', 'statusBarCredits'], ['setStatusPool', 'statusBarPool'], ['setStatusTier', 'statusBarTier'],
  ['setStatusReset', 'statusBarResetCountdown'], ['setStatusLiveContext', 'statusBarLiveContext'], ['setStatusLiveSpeed', 'statusBarLiveSpeed'],
];

function syncQuotaScopeUi() {
  const isManual = $('setQuotaScope')?.value === 'manual';
  if ($('setQuotaRefresh')) $('setQuotaRefresh').disabled = isManual;
  if ($('quotaIntervalRow')) $('quotaIntervalRow').classList.toggle('is-disabled', isManual);
}
function syncStyleCards() {
  const sel = $('setStatusStyle'), grid = $('sbStyleGrid');
  if (sel && grid) grid.querySelectorAll('.sb-style-card').forEach(c => c.classList.toggle('is-on', c.getAttribute('data-style') === sel.value));
}

function fillSettingsForm(s) {
  if (!s) s = {};
  settingsLoaded = true;
  const set = (id, val) => { const el = $(id); if (el) el.value = val; };
  const chk = (id, val) => { const el = $(id); if (!el) return; if (el.classList.contains('v2-tag')) el.classList.toggle('is-on', !!val); else el.checked = !!val; };
  SETTINGS_BOOLS.forEach(([id, key]) => chk(id, s[key] !== false));
  set('setCdpPort', s.cdpPort || 9333);
  set('setCdpHeartbeat', s.cdpHeartbeatMs || 500);
  set('setQuotaScope', s.quotaRefreshScope === 'manual' ? 'manual' : 'active');
  set('setQuotaRefresh', s.quotaRefreshMinutes || 15);
  syncQuotaScopeUi();
  set('setLocale', s.locale || 'auto');
  const nextCardView = s.sidebarCardView === 'compact' ? 'compact' : 'classic';
  const nextShowCardTokens = s.sidebarShowCardTokens !== false;
  set('setCardView', nextCardView);
  set('setStatusPosition', s.statusBarPosition || 'right');
  set('setStatusStyle', s.statusBarStyle || 'pulse');
  const fams = Array.isArray(s.statusBarFamilies) ? s.statusBarFamilies : ['claude', 'gemini', 'argon'];
  chk('setStatusFamClaude', fams.includes('claude'));
  chk('setStatusFamGemini', fams.includes('gemini'));
  chk('setStatusFamArgon', fams.includes('argon'));
  if (cardViewMode !== nextCardView || showCardTokens !== nextShowCardTokens) { cardViewMode = nextCardView; showCardTokens = nextShowCardTokens; renderAccounts(); }
  syncStyleCards(); renderDemos();
}

function openSettingsModal(section) {
  const ov = $('settingsOverlay');
  if (!ov) return;
  ov.hidden = false;
  vscode.postMessage({ type: 'getSettings' }); renderCdpStatus(null); vscode.postMessage({ type: 'getCdpStatus' });
  const targetId = section === 'statusBar' ? 'settingsStatusBarGroup' : (section === 'appearance' ? 'settingsAppearanceGroup' : '');
  if (targetId) {
    const hi = () => { const g = $(targetId); if (!g) return; g.scrollIntoView({ behavior: 'smooth', block: 'start' }); g.classList.add('is-spotlight'); setTimeout(() => g.classList.remove('is-spotlight'), 1200); };
    requestAnimationFrame(hi); setTimeout(hi, 120);
  }
}
let cdpArmed = false, cdpArmTimer = null;
function resetCdpArm() {
  if (cdpArmTimer) { clearTimeout(cdpArmTimer); cdpArmTimer = null; }
  cdpArmed = false;
  const btn = $('cdpEnableBtn');
  if (btn) { btn.classList.remove('is-armed'); btn.textContent = tl('cdpEnableRestart'); }
}
const closeSettingsModal = () => { resetCdpArm(); if ($('settingsOverlay')) $('settingsOverlay').hidden = true; };

function renderCdpStatus(s) {
  const dot = $('cdpStatusDot'), text = $('cdpStatusText'), btn = $('cdpEnableBtn');
  if (!dot || !text) return;
  resetCdpArm();
  if (!s) { dot.className = 'cdp-dot is-unknown'; text.textContent = tl('cdpStatusChecking'); if (btn) btn.disabled = true; return; }
  dot.className = 'cdp-dot ' + (s.connected ? 'is-ok' : 'is-bad');
  text.textContent = s.connected ? tl('cdpStatusConnected', s.port) : tl('cdpStatusDisconnected', s.expected);
  if (btn) btn.disabled = !!s.connected;
}
(function bindCdpActions() {
  on('cdpRecheckBtn', 'click', () => { renderCdpStatus(null); vscode.postMessage({ type: 'getCdpStatus' }); });
  on('cdpEnableBtn', 'click', () => {
    const btn = $('cdpEnableBtn');
    if (!btn || btn.disabled) return;
    if (!cdpArmed) {
      cdpArmed = true; btn.textContent = tl('cdpConfirmRestart'); btn.classList.add('is-armed');
      cdpArmTimer = setTimeout(resetCdpArm, 5000);
      return;
    }
    resetCdpArm();
    btn.disabled = true; btn.textContent = tl('cdpRestarting');
    if ($('cdpStatusText')) $('cdpStatusText').textContent = tl('cdpRestarting');
    if ($('cdpStatusDot')) $('cdpStatusDot').className = 'cdp-dot is-unknown';
    vscode.postMessage({ type: 'enableCdp' });
  });
})();

const SB_USER_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';

function sbOpts() {
  const on = (id) => { const el = document.getElementById(id); return !el || el.classList.contains('is-on'); };
  return { account: on('setStatusAccount'), models: on('setStatusModels'), credits: on('setStatusCredits'), tier: on('setStatusTier'), reset: on('setStatusReset'), claude: on('setStatusFamClaude'), gemini: on('setStatusFamGemini'), argon: on('setStatusFamArgon') };
}

function sbDemoHTML(style) {
  const o = sbOpts(), DOT = '🟢', sep = '<span class="sbd-dim">|</span>', fams = [];
  if (o.claude) fams.push('<span class="sbd-seg">' + DOT + ' Claude 96%/100%</span>');
  if (o.gemini) fams.push('<span class="sbd-seg">' + DOT + ' Gemini 98%</span>');
  if (o.argon) fams.push('<span class="sbd-seg">' + DOT + ' Gemini 4 91%</span>');
  const FAM = fams.join('<span class="sbd-dim">·</span>');
  const acc = o.account ? '<span class="sbd-seg">' + SB_USER_SVG + 'soulvon2501' + (o.tier ? ' ·Pro' : '') + '</span>' : '';
  const pct = o.models ? '<span class="sbd-seg">' + DOT + ' 96%</span>' : '';
  const rst = o.models && o.reset ? '<span class="sbd-seg">🕐 Claude 5h 4h 55m</span>' : '';
  const cred = o.credits ? '<span class="sbd-seg">🪙 87.5</span>' : '';
  const pickedPcts = [o.claude ? 96 : null, o.gemini ? 98 : null, o.argon ? 91 : null].filter(v => v != null);
  const minPct = pickedPcts.length ? Math.min(...pickedPcts) : 96;
  const pctStr = o.models ? minPct + '%' : '';
  const dualLeft = [o.models ? '<span class="sbd-seg">' + DOT + ' ' + pctStr + '</span>' : '', rst].filter(Boolean).join('');
  switch (style) {
    case 'pulse': return [o.account ? '<span class="sbd-seg">' + SB_USER_SVG + 'soulvon2501</span>' : '', o.models ? '<span class="sbd-seg">· ' + DOT + ' ' + minPct + '%</span>' : ''].filter(Boolean).join('') || '<span class="sbd-dim">—</span>';
    case 'smart': return [acc, pct, rst, cred].filter(Boolean).join('') || '<span class="sbd-dim">—</span>';
    case 'dot': return o.models ? '<span class="sbd-seg">' + DOT + '</span>' : (cred || '<span class="sbd-dim">—</span>');
    case 'percent': return o.models ? '<span class="sbd-seg">' + pctStr + '</span>' : '<span class="sbd-dim">—</span>';
    case 'compact': return o.models ? '<span class="sbd-seg">' + DOT + ' ' + pctStr + (rst ? ' 🕐 Claude 5h 4h 55m' : '') + '</span>' : '<span class="sbd-dim">—</span>';
    case 'dual': return [dualLeft, cred].filter(Boolean).join(sep) || '<span class="sbd-dim">—</span>';
    case 'labeled': return [acc, o.models && FAM ? FAM + (o.reset ? '<span class="sbd-seg">🕐 5h 4h 55m</span>' : '') : ''].filter(Boolean).join(sep) || '<span class="sbd-dim">—</span>';
    case 'full': return [acc, o.models && FAM ? FAM : '', cred].filter(Boolean).join(sep) || '<span class="sbd-dim">—</span>';
  }
  return '';
}

function renderDemos() {
  const grid = $('sbStyleGrid');
  if (!grid) return;
  try {
    grid.querySelectorAll('.sb-style-card').forEach(card => { const d = card.querySelector('.sb-style-demo'); if (d) d.innerHTML = sbDemoHTML(card.getAttribute('data-style')); });
  } catch (err) {
    grid.innerHTML = `<div class="panel-render-error">${escHtml(tl('renderPanelError', err && err.message ? err.message : String(err)))}</div>`;
  }
}

(function bindSettings() {
  const ov = $('settingsOverlay');
  if (!ov) return;
  on('openStatsBtn', 'click', () => vscode.postMessage({ type: 'openStatsPanel' }));
  on('settingsBtn', 'click', () => openSettingsModal());
  bindOverlayClose('settingsOverlay', ['settingsClose', 'settingsCancel'], closeSettingsModal);

  const readSettings = () => {
    const val = (id) => $(id)?.value || '';
    const isOn = (id) => { const el = $(id); return el ? (el.classList.contains('v2-tag') ? el.classList.contains('is-on') : !!el.checked) : false; };
    const num = (id, dft, min, max) => { const n = Math.round(Number(val(id))); return Number.isFinite(n) && n >= min && n <= max ? n : dft; };
    const out = {
      cdpPort: num('setCdpPort', 9333, 1024, 65535), cdpHeartbeatMs: num('setCdpHeartbeat', 500, 100, 60000),
      quotaRefreshScope: val('setQuotaScope') === 'manual' ? 'manual' : 'active', quotaRefreshMinutes: num('setQuotaRefresh', 15, 1, 1440),
      locale: val('setLocale') || 'auto', sidebarCardView: val('setCardView') === 'compact' ? 'compact' : 'classic',
      statusBarPosition: val('setStatusPosition') || 'right', statusBarStyle: val('setStatusStyle') || 'pulse',
      statusBarFamilies: ['setStatusFamClaude', 'setStatusFamGemini', 'setStatusFamArgon'].filter(isOn).map(id => $(id).getAttribute('data-family')),
    };
    SETTINGS_BOOLS.forEach(([id, key]) => { out[key] = isOn(id); });
    return out;
  };
  const pushSettings = (silent) => {
    if (!settingsLoaded) return;
    const next = readSettings();
    const changed = cardViewMode !== next.sidebarCardView || showCardTokens !== next.sidebarShowCardTokens;
    cardViewMode = next.sidebarCardView; showCardTokens = next.sidebarShowCardTokens;
    if (changed) renderAccounts();
    vscode.postMessage({ type: 'saveSettings', silent: !!silent, settings: next });
  };

  const grid = $('sbStyleGrid'), sel = $('setStatusStyle');
  if (grid && sel && !grid.dataset.built) {
    grid.dataset.built = '1';
    const NAMES = { pulse: tl('sbStylePulseName'), smart: tl('sbStyleSmartName'), dot: tl('sbStyleDotName'), percent: tl('sbStylePercentName'), compact: tl('sbStyleCompactName'), dual: tl('sbStyleDualName'), labeled: tl('sbStyleLabeledName'), full: tl('sbStyleFullName') };
    grid.innerHTML = Object.keys(NAMES).map(st => `<div class="sb-style-card${sel.value === st ? ' is-on' : ''}" data-style="${st}"><div class="sb-style-head"><span class="sb-style-name">${escHtml(NAMES[st])}</span><span class="sb-style-check" aria-hidden="true"></span></div><div class="sb-style-demo">${sbDemoHTML(st)}</div></div>`).join('');
    grid.addEventListener('click', (e) => { const st = e.target.closest('.sb-style-card')?.getAttribute('data-style'); if (!st) return; sel.value = st; syncStyleCards(); pushSettings(true); });
  }
  ov.querySelectorAll('input, select').forEach(el => { if (el.type !== 'hidden') el.addEventListener('change', () => { if (el.id === 'setQuotaScope') syncQuotaScopeUi(); pushSettings(true); }); });
  ov.querySelectorAll('.v2-tag').forEach(tag => tag.addEventListener('click', () => { tag.classList.toggle('is-on'); pushSettings(true); renderDemos(); }));
  on('settingsReset', 'click', () => {
    const dft = { cdpPort: 9333, cdpHeartbeatMs: 500, quotaRefreshScope: 'active', quotaRefreshMinutes: 15, locale: 'auto', sidebarCardView: 'classic', statusBarPosition: 'right', statusBarStyle: 'pulse', statusBarFamilies: ['claude', 'gemini', 'argon'] };
    SETTINGS_BOOLS.forEach(([, k]) => { dft[k] = true; });
    fillSettingsForm(dft); pushSettings(true);
  });
  on('settingsSave', 'click', () => { pushSettings(true); closeSettingsModal(); });
})();

// ── 导入状态与确认弹窗 ──
let loadingToast = null;
function handleImportStatus(msg) {
  if (msg.status === 'loading') { if (!msg.fromModal) loadingToast = showToast(tl('importingFrom', msg.source), 'loading', 0); return; }
  if (loadingToast) { loadingToast.remove(); loadingToast = null; }
  if (msg.status === 'cancelled') { if (msg.fromModal) setSmartImportBusy(null); return; }
  if (msg.status === 'error') {
    if (msg.fromModal) { setSmartImportBusy(null); setSmartImportError(msg.message); }
    showToast(`${tl('importFailed')}<br><span class="toast-detail">${escHtml(msg.message)}</span>`, 'error', 10000, true);
    return;
  }
  if (msg.status === 'success') {
    if (msg.fromModal) closeSmartImportModal(true);
    const added = typeof msg.added === 'number' ? msg.added : null, updated = typeof msg.updated === 'number' ? msg.updated : null;
    const skipped = Number(msg.skipped) || 0, dup = Number(msg.duplicateInInput) || 0, ignored = Number(msg.unmatchedCount) || 0, imported = Number(msg.imported) || 0;
    const details = [];
    if (added !== null || updated !== null) { if (added > 0) details.push(tl('importAdded', added)); if (updated > 0) details.push(tl('importUpdated', updated)); }
    else if (imported > 0) details.push(tl('importAdded', imported));
    if (skipped > 0) details.push(tl('importSkipped', skipped));
    if (dup > 0) details.push(tl('importDedupInInput', dup));
    if (ignored > 0) details.push(tl('importIgnoredLines', ignored));
    const text = imported + skipped === 0 ? tl('importNone', escHtml(msg.source)) : tl('importDone', escHtml(msg.source)) + (details.length ? `<br><span class="toast-detail">${escHtml(details.join(' · '))}</span>` : '');
    showToast(text, imported > 0 ? 'success' : 'warning', 4500, true);
  }
}

function showImportConfirmModal(email, exists, tokenExpired) {
  $('importConfirmModal')?.remove();
  const modal = document.createElement('div');
  modal.id = 'importConfirmModal'; modal.className = 'import-modal-overlay';
  const warn = tokenExpired ? `<div class="import-modal-warning"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px;margin-right:4px"><circle cx="8" cy="8" r="6.5"/><line x1="8" y1="5" x2="8" y2="9" stroke-linecap="round"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor" stroke="none"/></svg>${escHtml(tl('expiredWarning'))}</div>` : '';
  modal.innerHTML = `<div class="import-modal-content"><div class="import-modal-header"><span class="import-modal-title">${escHtml(exists ? tl('inPool') : tl('detectedLocal'))}</span><button type="button" class="import-modal-close" id="importConfirmClose">×</button></div><div class="import-modal-body"><div class="import-modal-email">${escHtml(email ? displayEmail(email) : tl('unknown'))}</div><div class="import-modal-desc">${escHtml(exists ? tl('overwritePrompt') : tl('addPrompt'))}</div>${warn}</div><div class="import-modal-actions"><button type="button" class="import-modal-btn cancel" id="importConfirmCancel">${escHtml(tl('cancel'))}</button><button type="button" class="import-modal-btn confirm" id="importConfirmOk">${escHtml(exists ? tl('overwrite') : tl('addToPool'))}</button></div></div>`;
  modal.addEventListener('click', (e) => {
    if (e.target === modal || e.target.closest('#importConfirmClose, #importConfirmCancel')) { modal.remove(); vscode.postMessage({ type: 'cancelImport' }); }
    else if (e.target.closest('#importConfirmOk')) { modal.remove(); vscode.postMessage({ type: 'confirmImport' }); }
  });
  document.body.appendChild(modal);
}

// ── 侧栏今日统计条 & 账号网格渲染 ──
const fmtCompactTok = (n) => { const v = Number(n) || 0; return v < 1000 ? Math.round(v) + ' tok' : v < 1e6 ? (v / 1e3).toFixed(v >= 100000 ? 0 : 1) + 'K tok' : v < 1e9 ? (v / 1e6).toFixed(2) + 'M tok' : (v / 1e9).toFixed(2) + 'B tok'; };
const fmtUsdShort = (u) => { const v = Number(u) || 0; return v <= 0 ? '$0.00' : v < 0.01 ? '<$0.01' : '$' + v.toFixed(v >= 100 ? 1 : 2); };

function updateSidebarTodayStats(msg) {
  if (!msg || typeof msg !== 'object') return;
  lastTodayStats = msg;
  const tokens = Number(msg.todayTokens) || 0, weighted = msg.todayWeighted !== undefined ? (Number(msg.todayWeighted) || 0) : tokens;
  const sv = Number(msg.todaySavedUsd) || 0, savedStr = sv > 0 ? '-' + fmtUsdShort(sv) : '$0.00';
  const pairs = [
    ['sbTodayTokensPill', fmtCompactTok(weighted)], ['sbTodayCostPill', fmtUsdShort(msg.todayCostUsd)],
    ['sbPopWeightedVal', fmtCompactTok(weighted)], ['sbPopRawVal', fmtCompactTok(tokens)],
    ['sbPopSplitVal', fmtCompactTok(msg.todayDesktopTokens) + ' / ' + fmtCompactTok(msg.todayCliTokens)],
    ['sbPopSavedVal', savedStr], ['sbPopStepsVal', String(Number(msg.todaySteps) || 0)],
    ['sbPopSwitchVal', String(Number(msg.todaySwitches) || 0)],
  ];
  pairs.forEach(([id, txt]) => { if ($(id)) $(id).textContent = txt; });
  if (msg.perAccountTokens && typeof msg.perAccountTokens === 'object') { perAccountTokens = msg.perAccountTokens; renderAccounts(); }
}
const updateSummary = () => { if ($('gridCount')) $('gridCount').textContent = tl('accountsCount', accounts.length); };

const HEALTH_LABEL_KEYS = { banned: 'healthBanned', auth_invalid: 'healthAuthInvalid', unknown: 'healthUnknown', unreachable: 'healthUnreachable' };
function healthPillHtml(a) {
  const h = a.health;
  if (!h || h.status === 'ok') return '';
  const label = tl(HEALTH_LABEL_KEYS[h.status] || 'healthUnknown');
  const tip = [label, h.checkedAt ? new Date(h.checkedAt).toLocaleString() : '', h.detail || ''].filter(Boolean).join(' · ');
  return `<span class="health-pill is-${attrEsc(h.status)}" title="${attrEsc(tip)}"><span class="health-dot"></span>${escHtml(label)}</span>`;
}

const QUOTA_SORT_ORDER = { 'claude:5h': 1, 'claude:weekly': 2, 'gemini:5h': 3, 'gemini:weekly': 4, 'argon:5h': 5, 'argon:weekly': 6 };
const compactResetShort = (iso) => {
  const ts = iso ? Date.parse(iso) : NaN, diffMs = Number.isFinite(ts) ? ts - Date.now() : 0;
  if (!(diffMs > 0)) return '';
  const m = Math.max(1, Math.round(diffMs / 60000)), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d > 0 ? d + 'd' + (h % 24) + 'h' : (h > 0 ? h + 'h' + (m % 60) + 'm' : m + 'm');
};

function renderLegacyOauthBanner() {
  const banner = $('legacyOauthBanner');
  if (!banner) return;
  const legacyCount = accounts.filter(a => !a.disabled && (a._channelBadge || 'personal') === 'personal').length;
  if (legacyCount === 0) {
    if (legacyBannerDismissed) { legacyBannerDismissed = false; patchState({ _legacyBannerDismissed: false }); }
    banner.hidden = true;
    return;
  }
  if (legacyBannerDismissed) { banner.hidden = true; return; }
  setTxt('legacyBannerTitle', tl('legacyBannerTitle', legacyCount));
  banner.hidden = false;
}
on('legacyBannerClose', 'click', () => {
  legacyBannerDismissed = true;
  patchState({ _legacyBannerDismissed: true });
  setHid('legacyOauthBanner', true);
});

function renderAccounts() {
  const grid = $('accountGrid'), empty = $('emptyState');
  if (!grid || !empty) return;
  try {
    renderLegacyOauthBanner();
    renderActiveFilterBar();
    const hasActiveFilters = Boolean(searchTerm || activeFilter !== 'all' || filterTags.size > 0 || filterPlans.size > 0);
    const filtered = getVisibleAccounts().sort((a, b) => {
      if (sameEmail(a.email, currentEmail)) return -1;
      if (sameEmail(b.email, currentEmail)) return 1;
      if (sortBy === 'default') return 0;
      let cmp = 0;
      if (sortBy === 'email') cmp = b.email.localeCompare(a.email);
      else if (sortBy === 'time') cmp = ((b.importMeta && b.importMeta.importedAt) || '').localeCompare((a.importMeta && a.importMeta.importedAt) || '');
      else if (sortBy === 'recommend') {
        const minOf = (x) => (x.usage?.models?.length ? Math.min(...x.usage.models.map(m => m.remainingPercent)) : -1);
        cmp = minOf(b) - minOf(a);
      }
      if (cmp === 0) cmp = a.email.localeCompare(b.email);
      return sortDir === 'asc' ? -cmp : cmp;
    });

    const totalFiltered = filtered.length, totalPages = pageSize > 0 ? Math.ceil(totalFiltered / pageSize) : 1;
    if (currentPage > totalPages) currentPage = Math.max(1, totalPages);
    const startIdx = pageSize > 0 ? (currentPage - 1) * pageSize : 0;
    const paged = filtered.slice(startIdx, pageSize > 0 ? startIdx + pageSize : totalFiltered);
    const emptyTitle = empty.querySelector('.empty-title'), emptySub = empty.querySelector('.empty-sub');
    if (totalFiltered === 0) {
      grid.innerHTML = ''; empty.style.display = 'block';
      if (emptyTitle) emptyTitle.textContent = hasActiveFilters ? tl('noMatchTitle') : tl('emptyTitle');
      if (emptySub) emptySub.hidden = hasActiveFilters;
      renderPagination(0, 0); return;
    }
    empty.style.display = 'none';
    if (emptySub) emptySub.hidden = false;

    const cards = paged.map(a => {
      const isCurrent = sameEmail(a.email, currentEmail), rawEmail = a.email, safeEmail = attrEsc(rawEmail);
      const showEmail = escHtml(displayEmail(rawEmail)), emailTitle = attrEsc(displayEmail(rawEmail)), isDisabled = a.disabled;
      const usage = a.usage, tierId = (usage && usage.tierId) || '', tierClass = planTierClass(tierId), tierLabel = planTierLabel(tierId);

      // 模型配额：单列竖排
      const models = (usage && usage.models) || [];
      const updatedAtTs = usage && typeof usage.updatedAt === 'number' && Number.isFinite(usage.updatedAt) ? usage.updatedAt : 0;
      const isStaleUsage = updatedAtTs > 0 && Date.now() - updatedAtTs >= STALE_SYNC_AGE_MS;
      const isRef = refreshingEmails.has(rawEmail.toLowerCase());
      const refreshingNoteHtml = isRef
        ? '<div class="quota-refreshing-note"><span class="quota-refresh-spin"></span>' + escHtml(tl('quotaRefreshing')) + '</div>'
        : '';
      const cacheNoteHtml = () => {
        if (isRef) return refreshingNoteHtml;
        if (a._usageError) {
          const cachedAt = updatedAtTs > 0
            ? (isStaleUsage ? formatRelativeSync(updatedAtTs) : new Date(updatedAtTs).toLocaleTimeString())
            : '—';
          const fullTs = updatedAtTs > 0 ? new Date(updatedAtTs).toLocaleString() : '';
          const tipDetail = [fullTs, String(a._usageError)].filter(Boolean).join(' · ');
          return '<div class="quota-cache-note" title="' + attrEsc(tl('quotaCacheTip', tipDetail)) + '"><span class="cache-dot"></span>' + escHtml(tl('quotaCached', cachedAt)) + '</div>';
        }
        if (updatedAtTs > 0) {
          const rel = formatRelativeSync(updatedAtTs);
          const fullTs = new Date(updatedAtTs).toLocaleString();
          const label = isStaleUsage ? tl('quotaStaleCache', rel) : tl('quotaSyncedAt', rel);
          return '<div class="quota-sync-note' + (isStaleUsage ? ' is-stale' : '') + '" title="' + attrEsc(fullTs) + '">' + escHtml(label) + '</div>';
        }
        return '';
      };
      const renderClassicModels = () => [...models].sort((m1, m2) => (QUOTA_SORT_ORDER[m1.modelId] || 99) - (QUOTA_SORT_ORDER[m2.modelId] || 99)).map(m => {
        const isWeekly = (m.modelId && m.modelId.endsWith(':weekly')) || /week/i.test(m.label || '');
        const family = /argon/i.test(m.modelId || '') ? 'Gemini 4' : (/claude/i.test(m.modelId || m.label || '') ? 'Claude' : 'Gemini');
        const cls = pctClass(m.remainingPercent), rst = m.resetTime ? formatResetTime(m.resetTime, isStaleUsage) : '';
        return '<div class="grid-quota-item"><div class="grid-quota-head"><span class="grid-quota-label">' + escHtml(family + ' ' + (isWeekly ? tl('quotaWeekly') : tl('quota5h'))) + '</span><span class="grid-quota-val ' + cls + '">' + m.remainingPercent + '%</span></div><div class="quota-bar"><div class="quota-bar-fill ' + cls + '" style="width:' + Math.max(0, Math.min(100, m.remainingPercent)) + '%"></div></div>' + (rst ? '<div class="grid-quota-reset">' + escHtml(rst) + '</div>' : '') + '</div>';
      }).join('');
      let quotasHtml;
      if (models.length > 0 && cardViewMode === 'compact') {
        const compactRows = [['claude', 'Claude'], ['gemini', 'Gemini'], ['argon', 'Gemini 4']].map(([key, name]) => {
          const m5 = models.find(m => m.modelId === key + ':5h'), mw = models.find(m => m.modelId === key + ':weekly');
          if (!m5 && !mw) return '';
          const pcts = [m5 ? m5.remainingPercent : null, mw ? mw.remainingPercent : null].filter(v => typeof v === 'number' && Number.isFinite(v));
          if (!pcts.length) return '';
          const minPct = Math.min(...pcts), cls = pctClass(minPct), rstSrc = (m5 && m5.resetTime) || (mw && mw.resetTime) || '';
          const rstTitle = rstSrc ? formatResetTime(rstSrc, isStaleUsage) : '', rstShort = minPct < 100 && rstSrc ? compactResetShort(rstSrc) : '';
          return '<div class="grid-quota-compact-row"' + (rstTitle ? ' title="' + attrEsc(rstTitle) + '"' : '') + '><span class="grid-quota-compact-name">' + escHtml(name) + '</span><div class="grid-quota-compact-bar"><div class="quota-bar-fill ' + cls + '" style="width:' + Math.max(0, Math.min(100, minPct)) + '%"></div></div><span class="grid-quota-compact-vals ' + cls + '">' + escHtml(pcts.map(v => v + '%').join(' / ')) + (rstShort ? '<span class="grid-quota-compact-reset">· ' + escHtml(rstShort) + '</span>' : '') + '</span></div>';
        }).join('');
        quotasHtml = (compactRows || renderClassicModels()) + cacheNoteHtml();
      } else if (models.length > 0) {
        quotasHtml = renderClassicModels() + cacheNoteHtml();
      } else {
        const loadErrorHtml = isRef ? refreshingNoteHtml : (a._usageError ? '<div class="quota-load-error">' + escHtml(String(a._usageError)) + '</div>' : '');
        const phHtml = cardViewMode === 'compact'
          ? ['Claude', 'Gemini'].map(name => '<div class="grid-quota-compact-row" style="opacity:0.45;"><span class="grid-quota-compact-name">' + escHtml(name) + '</span><div class="grid-quota-compact-bar"><div class="quota-bar-fill" style="width:0%"></div></div><span class="grid-quota-compact-vals">—</span></div>').join('')
          : ['Claude ' + tl('quota5h'), 'Claude ' + tl('quotaWeekly'), 'Gemini ' + tl('quota5h'), 'Gemini ' + tl('quotaWeekly')].map(label => '<div class="grid-quota-item" style="opacity:0.45;"><div class="grid-quota-head"><span class="grid-quota-label">' + escHtml(label) + '</span><span class="grid-quota-val">—</span></div><div class="quota-bar"><div class="quota-bar-fill" style="width:0%"></div></div></div>').join('');
        quotasHtml = phHtml + loadErrorHtml;
      }

      const creditNum = usage && typeof usage.availableAICredits === 'number' && Number.isFinite(usage.availableAICredits) && usage.availableAICredits > 0 ? usage.availableAICredits : 0;
      const creditChipHtml = creditNum > 0 ? `<span class="grid-credit-chip"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v10"/><path d="M15 9.5c0-1.1-1.3-2-3-2s-3 .9-3 2 1.3 1.8 3 2.2 3 1.1 3 2.3-1.3 2-3 2-3-.9-3-2"/></svg>${escHtml(Number.isInteger(creditNum) ? String(creditNum) : creditNum.toFixed(1))}</span>` : '';

      const chBadge = a._channelBadge || 'personal';
      const channelChipHtml = chBadge === 'dual'
        ? `<span class="grid-channel-chip is-dual" title="${attrEsc(tl('channelDualTip'))}">${escHtml(tl('channelDual'))}</span>`
        : chBadge === 'unified'
          ? `<span class="grid-channel-chip is-unified" title="${attrEsc(tl('channelUnifiedTip'))}">${escHtml(tl('channelUnified'))}</span>`
          : chBadge === 'gcp'
            ? `<span class="grid-channel-chip is-gcp" title="${attrEsc(tl('channelGcpTip'))}">${escHtml(tl('channelGcp'))}</span>`
            : `<button type="button" class="grid-channel-chip is-legacy" data-action="reauth-unified" data-email="${safeEmail}" title="${attrEsc(tl('channelLegacyTip'))}">${escHtml(tl('channelLegacy'))}</button>`;

      const tokStat = showCardTokens ? perAccountTokens[rawEmail.toLowerCase()] : null;
      let cardTokensHtml = '';
      if (showCardTokens && tokStat && tokStat.totalTokens > 0) {
        const dayShow = tokStat.todayWeighted > 0 ? tokStat.todayWeighted : tokStat.todayTokens;
        const totShow = tokStat.totalWeighted > 0 ? tokStat.totalWeighted : tokStat.totalTokens;
        const tip = [tokStat.todayTokens > 0 ? tl('cardTokensToday', fmtCompactTok(dayShow), fmtUsdShort(tokStat.todayCostUsd)) : '', tl('cardTokensTotal', fmtCompactTok(totShow)) + ' (' + fmtUsdShort(tokStat.totalCostUsd) + ')', tl('cardTokensHint')].filter(Boolean).join(' · ');
        cardTokensHtml = `<button type="button" class="grid-card-tokens" data-action="open-account-tokens" data-email="${safeEmail}" title="${attrEsc(tip)}"><span class="grid-card-tokens-main"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>${escHtml(tokStat.todayTokens > 0 ? tl('cardTokensToday', fmtCompactTok(dayShow), fmtUsdShort(tokStat.todayCostUsd)) : tl('cardTokensTotalOnly', fmtCompactTok(totShow), fmtUsdShort(tokStat.totalCostUsd)))}</span>${tokStat.todayTokens > 0 ? `<span class="grid-card-tokens-sub">${escHtml(tl('cardTokensTotal', fmtCompactTok(totShow)))}</span>` : ''}</button>`;
      } else if (showCardTokens && isCurrent) {
        cardTokensHtml = `<div class="grid-card-tokens is-pending"><span>${escHtml(tl('cardTokensPending'))}</span></div>`;
      }

      const accTags = getAccTags(a);
      const cardTagsHtml = accTags.slice(0, 2).map(t => `<button type="button" class="grid-tag-chip${filterTags.has(t) ? ' is-active' : ''}" data-action="toggle-tag-filter" data-tag="${attrEsc(t)}" title="${attrEsc(t)}">${escHtml(t)}</button>`).join('')
        + (accTags.length > 2 ? `<span class="grid-tag-more" title="${attrEsc(accTags.slice(2).join(', '))}">+${accTags.length - 2}</span>` : '');

      const sig = cardSig(a);
      const leftAct = isCurrent
        ? `<span class="grid-current-label"><span style="color:#3fb950">●</span> ${escHtml(tl('inUse'))}</span>`
        : (sameEmail(switchingEmail, rawEmail)
          ? `<button type="button" class="grid-switch-btn is-loading" disabled><span class="btn-spinner"></span><span class="switch-elapsed">${escHtml(tl('switchingElapsed', Math.max(0, Math.floor((Date.now() - switchingStartedAt) / 1000))))}</span></button>`
          : (switchingEmail || isDisabled ? `<button type="button" class="grid-switch-btn" disabled title="${attrEsc(isDisabled ? tl('disabledTag') : tl('switching'))}">${escHtml(tl('switch'))}</button>` : `<button type="button" class="grid-switch-btn" data-action="switch" data-email="${safeEmail}">${escHtml(tl('switch'))}</button>`));

      const html = `<div class="grid-card${isCurrent ? ' is-active' : ''}${selectedEmails.has(rawEmail) ? ' is-selected' : ''}${isDisabled ? ' is-disabled' : ''}${a.health?.status === 'banned' ? ' is-banned' : ''}${selectMode ? ' is-select-mode' : ''}" data-email="${safeEmail}" data-sig="${attrEsc(sig)}">`
        + (selectMode ? `<div class="grid-check-col"><input type="checkbox" class="grid-check-input" data-email="${safeEmail}"${selectedEmails.has(rawEmail) ? ' checked' : ''}></div>` : '')
        + `<div class="grid-card-head"><div class="grid-card-email" title="${emailTitle}">${showEmail}</div>${isCurrent ? `<span class="grid-active-tag">${escHtml(tl('current'))}</span>` : ''}${isDisabled ? `<span class="grid-disabled-tag">${escHtml(tl('disabledTag'))}</span>` : ''}</div>`
        + `<div class="grid-card-meta"><span class="grid-plan-chip ${tierClass}">${planChipIcon(tierClass)}${escHtml(tierLabel)}</span>${channelChipHtml}${creditChipHtml}${cardTagsHtml}</div>`
        + `<div class="grid-card-quotas">${quotasHtml}</div>${cardTokensHtml}`
        + `<div class="grid-card-actions">${leftAct}${healthPillHtml(a)}<div class="grid-actions-right">`
        + `<button type="button" class="icon-btn" data-action="edit-tags" data-email="${safeEmail}" title="${attrEsc(tl('editTagsT'))}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>`
        + `<button type="button" class="icon-btn is-refresh${isRef ? ' is-spinning' : ''}" data-action="refresh-one" data-email="${safeEmail}" data-refresh-email="${safeEmail}" title="${attrEsc(tl('refreshQuotaT'))}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg></button>`
        + `<button type="button" class="icon-btn danger" data-action="remove" data-email="${safeEmail}" title="${attrEsc(tl('removeT'))}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>`
        + `<button type="button" class="status-switch ${isDisabled ? 'is-off' : 'is-on'}" data-action="toggle-disabled" data-email="${safeEmail}" title="${attrEsc(isDisabled ? tl('disabledOnT') : tl('enabledOnT'))}" aria-label="${attrEsc(isDisabled ? tl('ariaEnable') : tl('ariaDisable'))}"><span class="status-switch-thumb"></span></button>`
        + `</div></div></div>`;
      return { email: rawEmail, sig, html };
    });
    applyCards(cards);
    renderPagination(totalFiltered, totalPages);
  } catch (err) {
    grid.innerHTML = `<div class="panel-render-error">${escHtml(tl('renderPanelError', err && err.message ? err.message : String(err)))}</div>`;
    empty.style.display = 'none'; renderPagination(0, 0);
  }
}

function cardSig(a) {
  const u = a.usage || {}, ts = showCardTokens ? perAccountTokens[a.email.toLowerCase()] : null;
  return [
    a.email, a.disabled ? 1 : 0, sameEmail(a.email, currentEmail) ? 1 : 0, privacyMode ? 1 : 0, cardViewMode, showCardTokens ? 1 : 0,
    u.availableAICredits > 0 ? u.availableAICredits : 0, u.updatedAt || '',
    ts ? `${ts.todayTokens}:${ts.todayWeighted || 0}:${ts.todayCostUsd || 0}:${ts.totalTokens}:${ts.totalWeighted || 0}:${ts.totalCostUsd}` : '',
    sameEmail(switchingEmail, a.email) ? 'self' : (switchingEmail ? 'busy' : 'idle'),
    selectedEmails.has(a.email) ? 1 : 0, selectMode ? 1 : 0, refreshingEmails.has(a.email.toLowerCase()) ? 1 : 0,
    u.tierId || '', u.loadError || '', a._usageError || '', a._channelBadge || '',
    a.health ? `${a.health.status}:${a.health.checkedAt || ''}:${a.health.detail || ''}` : '',
    (u.models || []).map(m => `${m.modelId || ''}:${m.remainingPercent}:${m.resetTime || ''}`).join(','),
    getAccTags(a).join('|'), [...filterTags].sort().join(','), a.name || '', a.importMeta?.importedAt || '',
  ].join('#');
}

function applyCards(cards) {
  const grid = $('accountGrid');
  if (!grid) return;
  const sameOrder = grid.children.length === cards.length && cards.every((c, i) => grid.children[i].getAttribute('data-email') === c.email);
  grid.classList.add('no-card-anim');
  if (sameOrder) {
    for (let i = 0; i < cards.length; i++) if (grid.children[i].getAttribute('data-sig') !== cards[i].sig) grid.children[i].outerHTML = cards[i].html;
  } else {
    grid.innerHTML = cards.map(c => c.html).join('');
  }
  requestAnimationFrame(() => requestAnimationFrame(() => grid.classList.remove('no-card-anim')));
}

function renderPagination(total, totalPages) {
  if ($('paginationRow')) $('paginationRow').hidden = total <= 0;
  const pg = $('pagination');
  if (!pg || pageSize === 0 || totalPages <= 1) { if (pg) pg.innerHTML = ''; return; }
  let start = Math.max(1, currentPage - 2), end = Math.min(totalPages, start + 4);
  if (end - start < 4) start = Math.max(1, end - 4);
  let html = `<button type="button" class="page-btn"${currentPage <= 1 ? ' disabled' : ''} data-page="${currentPage - 1}">‹</button>`;
  if (start > 1) html += '<span class="page-ellipsis">1 ...</span>';
  for (let i = start; i <= end; i++) html += `<button type="button" class="page-btn${i === currentPage ? ' is-active' : ''}" data-page="${i}">${i}</button>`;
  if (end < totalPages) html += `<span class="page-ellipsis">... ${totalPages}</span>`;
  pg.innerHTML = html + `<button type="button" class="page-btn"${currentPage >= totalPages ? ' disabled' : ''} data-page="${currentPage + 1}">›</button>`;
}

// ── 网格委托 + 切号倒计时 + 宿主消息分发 ──
let switchingEmail = null, switchingStartedAt = 0, switchingTimer = null, switchingTimeoutId = null;
function clearSwitchingState() {
  if (switchingTimer) { clearInterval(switchingTimer); switchingTimer = null; }
  if (switchingTimeoutId) { clearTimeout(switchingTimeoutId); switchingTimeoutId = null; }
  switchingEmail = null; switchingStartedAt = 0;
}
function closeLegacySwitchModal() {
  pendingLegacySwitchEmail = null;
  setHid('legacySwitchModal', true);
}
function openLegacySwitchModal(email) {
  pendingLegacySwitchEmail = email;
  setTxt('legacySwitchEmail', displayEmail(email));
  setHid('legacySwitchModal', false);
}
bindOverlayClose('legacySwitchModal', ['legacySwitchClose'], closeLegacySwitchModal);
on('legacySwitchProceedBtn', 'click', () => {
  const em = pendingLegacySwitchEmail;
  closeLegacySwitchModal();
  if (em) setCurrent(em, true);
});
on('legacySwitchReauthBtn', 'click', () => {
  closeLegacySwitchModal();
  syncOAuthChannelUI('unified');
  vscode.postMessage({ type: 'oauthLogin', openBrowser: false, copyUrl: false, channel: 'unified' });
});

function setCurrent(email, skipLegacyConfirm) {
  if (switchingEmail) return;
  const target = accounts.find(a => sameEmail(a.email, email));
  if (!skipLegacyConfirm && target && (target._channelBadge || 'personal') === 'personal') {
    openLegacySwitchModal(email);
    return;
  }
  clearSwitchingState(); switchingEmail = email; switchingStartedAt = Date.now(); renderAccounts();
  switchingTimer = setInterval(() => {
    const el = document.querySelector('.grid-switch-btn.is-loading .switch-elapsed');
    if (el && switchingStartedAt) el.textContent = tl('switchingElapsed', Math.max(0, Math.floor((Date.now() - switchingStartedAt) / 1000)));
  }, 1000);
  switchingTimeoutId = setTimeout(() => { if (!switchingEmail) return; clearSwitchingState(); renderAccounts(); showToast(tl('switchTimeout', 30), 'error'); }, 30000);
  vscode.postMessage({ type: 'setCurrentAccount', email });
}
const removeAccount = (email) => showConfirm(tl('confirmRemove', displayEmail(email)), { title: tl('deleteTitle'), okText: tl('batchDelete'), onConfirm: () => vscode.postMessage({ type: 'removeAccount', email }) });

on('accountGrid', 'click', (e) => {
  const cb = e.target.closest('.grid-check-input');
  if (cb && cb.dataset.email) { cb.checked ? selectedEmails.add(cb.dataset.email) : selectedEmails.delete(cb.dataset.email); cb.closest('.grid-card')?.classList.toggle('is-selected', cb.checked); updateBatchCount(); return; }
  const actEl = e.target.closest('[data-action]');
  if (!actEl || actEl.disabled) return;
  const { action, email = '', tag = '' } = actEl.dataset;
  if (action === 'toggle-tag-filter') { e.stopPropagation(); toggleTagFilter(tag); }
  else if (action === 'reauth-unified') { syncOAuthChannelUI('unified'); vscode.postMessage({ type: 'oauthLogin', openBrowser: false, copyUrl: false, channel: 'unified' }); }
  else if (action === 'open-account-tokens' && email) vscode.postMessage({ type: 'openStatsPanel', tab: 'tokens', account: email });
  else if (action === 'switch' && email) setCurrent(email);
  else if (action === 'edit-tags' && email) openTagEditModal(email);
  else if (action === 'refresh-one' && email) refreshUsage(actEl, email);
  else if (action === 'remove' && email) removeAccount(email);
  else if (action === 'toggle-disabled' && email) vscode.postMessage({ type: 'toggleDisabled', email });
});
on('pagination', 'click', (e) => {
  const p = Number(e.target.closest('button[data-page]:not(:disabled)')?.dataset.page);
  if (Number.isFinite(p) && p >= 1) { currentPage = p; renderAccounts(); }
});

window.addEventListener('message', e => {
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'privacyMode') { privacyMode = !!msg.enabled; syncPrivacyBtnUI(); patchState({ _privacy: privacyMode }); renderAccounts(); }
  else if (msg.type === 'sidebarStats') updateSidebarTodayStats(msg);
  else if (msg.type === 'accounts') {
    accounts = msg.accounts || []; currentEmail = msg.currentEmail || '';
    if (msg.perAccountTokens && typeof msg.perAccountTokens === 'object') perAccountTokens = msg.perAccountTokens;
    if (typeof msg.privacyMode === 'boolean' && msg.privacyMode !== privacyMode) { privacyMode = msg.privacyMode; syncPrivacyBtnUI(); patchState({ _privacy: privacyMode }); }
    const emailSet = new Set(accounts.map(a => a.email));
    for (const se of [...selectedEmails]) if (!emailSet.has(se)) selectedEmails.delete(se);
    updateBatchCount();
    const valid = new Set(getTagList());
    let changed = false;
    for (const ft of [...filterTags]) if (!valid.has(ft)) { filterTags.delete(ft); changed = true; }
    if (changed) { persistTagFilters(); renderFilterDropdown(); updateFilterTriggerLabel(); }
    if ($('tagEditOverlay') && !$('tagEditOverlay').hidden) renderTagEditUI();
    renderAccounts(); updateSummary();
  }
  else if (msg.type === 'usage') {
    const acc = accounts.find(a => sameEmail(a.email, msg.email));
    if (acc) { if (msg.snapshot) { acc.usage = msg.snapshot; acc._usageError = msg.snapshot.loadError || null; } else if (msg.error) acc._usageError = msg.error; renderAccounts(); updateSummary(); }
  }
  else if (msg.type === 'health') { const acc = accounts.find(a => sameEmail(a.email, msg.email)); if (acc && msg.health) acc.health = msg.health; renderAccounts(); updateSummary(); }
  else if (msg.type === 'localImportPreview') showImportConfirmModal(msg.email, msg.exists, msg.tokenExpired);
  else if (msg.type === 'importStatus') handleImportStatus(msg);
  else if (msg.type === 'toast') showToast(msg.message, msg.status);
  else if (msg.type === 'settings') fillSettingsForm(msg.settings);
  else if (msg.type === 'openSettings') openSettingsModal(msg.section);
  else if (msg.type === 'authWait') setAuthWaitBar(msg.action, !!msg.active);
  else if (msg.type === 'oauthSession') handleOAuthSessionMsg(msg);
  else if (msg.type === 'oauthUrlCopied') flashOAuthCopiedState();
  else if (msg.type === 'oauthCallbackError') { resetOAuthSubmitBtn(); setOAuthError(msg.message); }
  else if (msg.type === 'switchResult') { clearSwitchingState(); renderAccounts(); }
  else if (msg.type === 'cdpStatus') renderCdpStatus(msg);
  else if (msg.type === 'refreshProgress') {
    const total = Number(msg.total) || 0, badge = $('refreshProgressBadge'), btn = $('refreshAllBtn');
    if (badge && btn && total > 0) { badge.textContent = `${Number(msg.done) || 0}/${total}`; badge.hidden = false; btn.classList.add('has-progress'); }
  }
  else if (msg.type === 'refreshDone') {
    if (msg.scope === 'all') {
      for (const em of [...refreshingEmails]) markEmailRefreshing(em, false);
      setRefreshSpinning(REFRESH_SPIN_SELECTOR, false);
      if ($('refreshProgressBadge')) { $('refreshProgressBadge').hidden = true; $('refreshProgressBadge').textContent = ''; }
      $('refreshAllBtn')?.classList.remove('has-progress');
    } else {
      markEmailRefreshing(msg.email, false);
      document.querySelectorAll('.icon-btn.is-refresh').forEach(el => { if (sameEmail(el.dataset.refreshEmail, msg.email)) toggleRefreshSpin(el, false); });
      renderAccounts();
    }
  }
  else if (msg.type === 'ask') showAsk(msg);
  else if (msg.type === 'askDismiss') {
    for (let i = askQueue.length - 1; i >= 0; i--) if (askQueue[i].id === msg.id) askQueue.splice(i, 1);
    if (msg.id === askId) { closeAskOverlay(); showNextAsk(); }
  }
});

try { vscode.postMessage({ type: 'webviewReady' }); } catch {}
