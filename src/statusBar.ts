/** 底部状态栏管理器（7 档传统样式 + 默认 pulse 灵动最佳视图） */
import * as vscode from 'vscode';
import * as accountStore from './accountStore';
import { getAccountChannelBadge } from './googleOAuth';
import { t } from './i18n';
import { LiveContextSnapshot } from './liveContextMeter';
import { LIVE_CONTEXT_CMD, LiveContextStatusBar } from './liveContextStatusBar';
import { logWarn } from './logger';
import {
  StatusBarPosition, StatusBarStyle, VALID_POSITIONS, barColor, colorDot, degradeFlat,
  displayName, displayTierLabel, fmtDuration, formatCredits, formatFamilySegments,
  formatPulseMainText, formatResetHint, formatWindowShort, pickHealthMark,
  sortPoolForQuickPick, validateStyle,
} from './statusBarFormat';
import { AccountHealth, ModelQuota, StoredAccount, UsageSnapshot } from './types';
import { notifyUi } from './uiChannel';

export * from './statusBarFormat';

const OPEN_SIDEBAR_CMD = 'antigravityKite.openSidebar';
const ALL_FAMILIES = ['claude', 'gemini', 'argon'];
const escMd = (s: string): string => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');

function safeDispose(item: vscode.Disposable | undefined, label: string): void {
  if (!item) return;
  try { item.dispose(); }
  catch (err) { logWarn('statusBar.dispose', { label, error: err instanceof Error ? err.message : String(err) }); }
}

export interface StatusBarDeps {
  getUsage?: (email: string) => UsageSnapshot | undefined;
  refreshCurrent?: (email: string) => Promise<void>;
  refreshAll?: () => Promise<void>;
  openSettings?: () => void;
  openAppearanceSettings?: () => void;
  openUnifiedOAuth?: () => void;
  getPrivacy?: () => boolean;
  getUsageError?: (email: string) => string | undefined;
  getLiveContext?: () => LiveContextSnapshot | null;
  refreshLiveContext?: () => Promise<LiveContextSnapshot | null>;
  setLiveContextEnabled?: (enabled: boolean) => void;
  openLogPanel?: () => void;
}

export class StatusBarManager implements vscode.Disposable {
  private _main: vscode.StatusBarItem;
  private _pool: vscode.StatusBarItem;
  private _liveContext: LiveContextStatusBar;
  private _disposables: vscode.Disposable[] = [];
  private _currentAlignment: vscode.StatusBarAlignment = vscode.StatusBarAlignment.Right;
  private _redrawTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly _ctx: vscode.ExtensionContext,
    onAccountSwitched?: (email: string) => void | Promise<void>,
    switchRequest?: (email: string) => Promise<unknown>,
    private readonly _deps: StatusBarDeps = {},
  ) {
    this._main = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this._main.command = 'antigravityKite.quickSwitchAccount';
    this._main.name = 'Kite Quota';
    this._pool = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    this._pool.command = OPEN_SIDEBAR_CMD;
    this._pool.name = 'Kite Pool';
    this._liveContext = new LiveContextStatusBar(vscode.StatusBarAlignment.Right);

    this._redrawTimer = setInterval(() => this.update(), 60 * 1000);
    this._disposables.push(
      vscode.commands.registerCommand(OPEN_SIDEBAR_CMD, () => vscode.commands.executeCommand('antigravityKite.sidebar.focus')),
      vscode.commands.registerCommand(LIVE_CONTEXT_CMD, () => void this.showLiveContextDetails()),
      vscode.commands.registerCommand('antigravityKite.quickSwitchAccount', () => this._showQuickSwitch(onAccountSwitched, switchRequest)),
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('antigravityKite.statusBar')) this.update(); }),
      accountStore.onChange(() => this.update()),
      { dispose: () => { if (this._redrawTimer) { clearInterval(this._redrawTimer); this._redrawTimer = null; } } },
    );
    this.update();
  }

  updateUsage(_email: string, _usage: UsageSnapshot): void { this.update(); }

  async refreshUsage(): Promise<void> {
    const cur = this._ctx.globalState.get<string>('currentEmail') || '';
    if (cur && this._deps.refreshCurrent) await this._deps.refreshCurrent(cur);
    else this.update();
  }

  private _sbCfg<T>(key: string, dft: T): T {
    return vscode.workspace.getConfiguration('antigravityKite.statusBar').get<T>(key, dft);
  }
  private _getStyle(): StatusBarStyle { return validateStyle(this._sbCfg<string>('style', 'pulse')); }
  private _getPosition(): StatusBarPosition {
    const v = this._sbCfg<string>('position', 'right');
    return VALID_POSITIONS.includes(v as StatusBarPosition) ? (v as StatusBarPosition) : 'right';
  }

  private _ensureAlignment(position: StatusBarPosition): void {
    const target = position === 'left' ? vscode.StatusBarAlignment.Left : vscode.StatusBarAlignment.Right;
    if (target === this._currentAlignment) return;
    safeDispose(this._main, 'main');
    safeDispose(this._pool, 'pool');
    this._main = vscode.window.createStatusBarItem(target, 100);
    this._pool = vscode.window.createStatusBarItem(target, 99);
    this._main.command = 'antigravityKite.quickSwitchAccount';
    this._main.name = 'Kite Quota';
    this._pool.command = OPEN_SIDEBAR_CMD;
    this._pool.name = 'Kite Pool';
    this._currentAlignment = target;
    this._liveContext.setAlignment(target);
  }

  update(): void {
    if (!this._sbCfg('enabled', true)) { this.hide(); this._deps.setLiveContextEnabled?.(false); return; }
    this._ensureAlignment(this._getPosition());
    this._renderMain();
    this._renderPool();
    this.updateLiveContext();
  }

  updateLiveContext(): void {
    const enabled = this._sbCfg('enabled', true);
    const showContext = this._sbCfg('showLiveContext', true);
    const showSpeed = this._sbCfg('showLiveSpeed', true);
    const active = enabled && (showContext || showSpeed);
    this._deps.setLiveContextEnabled?.(active);
    this._liveContext.render(active, this._deps.getLiveContext?.() ?? null, { showContext, showSpeed, pulseMode: this._getStyle() === 'pulse' });
  }

  async showLiveContextDetails(): Promise<void> { this._deps.openLogPanel?.(); }

  private _filteredModels(usage: UsageSnapshot): ModelQuota[] {
    const v = this._sbCfg<string[]>('families', ALL_FAMILIES);
    const set = Array.isArray(v) ? new Set(v.filter((x): x is string => typeof x === 'string' && ALL_FAMILIES.includes(x))) : null;
    const fams = set && set.size > 0 ? set : new Set(ALL_FAMILIES);
    return usage.models.filter((m) => fams.has((m.modelId || '').split(':')[0]));
  }

  private _healthShortLabel(health?: AccountHealth): string {
    switch (health?.status) {
      case 'banned': return t('sbHealthBanned');
      case 'auth_invalid': return t('sbHealthAuthInvalid');
      case 'unknown': return t('sbHealthUnknown');
      case 'unreachable': return t('sbHealthUnreachable');
      default: return '';
    }
  }

  private _renderMain(): void {
    const curEmail = this._ctx.globalState.get<string>('currentEmail') || '';
    const account = curEmail ? accountStore.getByEmail(curEmail) : undefined;
    const rawUsage = this._deps.getUsage?.(curEmail);
    const style = this._getStyle();
    const showAccount = this._sbCfg('showAccount', true), showModels = this._sbCfg('showModels', true);
    const showCredits = this._sbCfg('showCredits', true), showTier = this._sbCfg('showTier', true), showReset = this._sbCfg('showResetCountdown', true);
    const short = curEmail ? displayName(curEmail, this._deps.getPrivacy?.() ?? false) : t('sbNotLoggedIn');
    const health = pickHealthMark(account?.health);
    const healthIcon = health.banner ? health.icon : '';
    const healthLabel = this._healthShortLabel(account?.health);

    const models = rawUsage ? this._filteredModels(rawUsage) : [];
    const hasQuota = showModels && models.length > 0;
    const pcts = models.map((m) => m.remainingPercent).filter((v) => typeof v === 'number');
    const min = hasQuota && pcts.length > 0 ? Math.min(...pcts) : 100;
    const quotaIcon = colorDot(min);
    const creditsStr = showCredits && rawUsage ? formatCredits(rawUsage.availableAICredits) : '';
    const tier = rawUsage?.tierId ? displayTierLabel(String(rawUsage.tierId)) : '';
    const tierStr = showTier && tier && tier !== 'Free' ? ` ·${tier}` : '';
    const resetStr = showReset && hasQuota ? formatResetHint(models) : '';

    this._main.backgroundColor = health.bg === 'error'
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : health.bg === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

    const smartText = (): string | null => {
      if (health.banner) return `${health.icon} ${short} ${healthLabel}`.trim();
      const parts: string[] = [];
      if (showAccount) parts.push(`$(account) ${short}${tierStr}`);
      if (hasQuota) parts.push(`${quotaIcon} ${min}%${resetStr ? ' ' + resetStr : ''}`);
      if (creditsStr) parts.push(creditsStr);
      return parts.length > 0 ? parts.join(' ').trim() : null;
    };

    const buildFlat = (withReset: boolean, withCredits: boolean): string | null => {
      const segs: string[] = [];
      if (healthIcon) {
        segs.push(`${healthIcon} ${short} ${healthLabel}`.trim());
      } else {
        if (showAccount) segs.push(`$(account) ${short}${tierStr}`);
        if (showModels) { const f = formatFamilySegments(models, undefined, withReset && showReset); if (f) segs.push(f); }
        if (style === 'full' && showCredits && withCredits && creditsStr) segs.push(creditsStr);
      }
      return segs.length > 0 ? segs.join(' | ') : null;
    };

    let text: string | null = null;
    if (rawUsage && models.length > 0) {
      switch (style) {
        case 'pulse': text = formatPulseMainText({ short, minPct: min, healthBanner: health.banner, healthIcon, healthLabel, resetStr, showAccount, showModels }); break;
        case 'dot': text = healthIcon || (hasQuota ? quotaIcon : null); break;
        case 'percent': text = hasQuota ? `${min}%` : null; break;
        case 'compact': text = hasQuota ? `${healthIcon || quotaIcon} ${min}%${resetStr ? ' ' + resetStr : ''}` : null; break;
        case 'dual': text = hasQuota ? `${healthIcon || quotaIcon} ${min}%${resetStr ? ' ' + resetStr : ''}${creditsStr ? ' | ' + creditsStr : ''}` : (creditsStr || null); break;
        case 'smart': text = smartText(); break;
        case 'labeled':
        case 'full':
          text = health.banner
            ? smartText()
            : (showAccount || hasQuota || (style === 'full' && Boolean(creditsStr))
              ? degradeFlat(buildFlat, `${quotaIcon} ${min}% | $(account) ${short}`)
              : null);
          break;
      }
    }
    if (text === null) { text = smartText(); if (text === null) { this._main.hide(); return; } }
    if (!health.banner && this._deps.getUsageError?.(curEmail)) text = `${text} $(history)`;

    this._main.text = text;
    this._main.tooltip = this._buildTooltip(curEmail, rawUsage);
    this._main.show();
  }

  private _buildTooltip(email: string, usage?: UsageSnapshot): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.isTrusted = { enabledCommands: ['antigravityKite.openAppearanceSettings', 'antigravityKite.openLogPanel'] };
    md.supportThemeIcons = md.supportHtml = true;
    const emailLow = email.toLowerCase();
    const enabled = accountStore.getAll().filter((a) => !a.disabled);
    const total = enabled.length, available = enabled.filter((a) => a.email.toLowerCase() !== emailLow).length;

    if (!email) {
      md.appendMarkdown(`**Antigravity Kite**\n\n${t('sbNotSignedInTip')}\n\n[$(sliders) ${t('sbJumpViewSettings')}](command:antigravityKite.openAppearanceSettings)`);
      return md;
    }
    const account = accountStore.getByEmail(email);
    const poolChip = total > 0 ? ` · ${t('sbPool')} ${available}/${total}` : '';
    const safeDisp = escMd(displayName(email, this._deps.getPrivacy?.() ?? false));
    const safeName = account?.name ? ` · ${escMd(account.name)}` : '';
    const safeTier = usage?.tierId ? ` · ${escMd(usage.tierId.toUpperCase())}` : '';
    md.appendMarkdown(`**$(account) ${safeDisp}**${safeName}${safeTier}${poolChip}\n\n`);

    const health = account?.health;
    if (health && health.status !== 'ok') {
      md.appendMarkdown(`${pickHealthMark(health).icon} **${this._healthShortLabel(health)}**${health.detail ? ` —— ${escMd(health.detail.replace(/\|/g, '/'))}` : ''}\n\n`);
      if (health.checkedAt) md.appendMarkdown(`_${t('sbHealthCheckedAt')} ${new Date(health.checkedAt).toLocaleString()}_\n\n`);
    }
    if (account && getAccountChannelBadge(account) === 'personal') {
      md.appendMarkdown(`$(warning) **${t('sbLegacyTooltipWarn')}**\n\n`);
    }
    if (usage && usage.models.length > 0) {
      for (const m of usage.models) {
        const w = Math.max(0, Math.min(100, m.remainingPercent));
        const bar = `<span style="display:inline-block;width:120px;height:6px;border-radius:3px;background:#8884;"><span style="display:inline-block;width:${w}%;height:6px;border-radius:3px;background:${barColor(m.remainingPercent)};vertical-align:top;"></span></span>`;
        const left = m.resetTime ? fmtDuration(new Date(m.resetTime).getTime() - Date.now()) : '';
        md.appendMarkdown(`**${colorDot(m.remainingPercent)} ${escMd(formatWindowShort(m))}**：${m.remainingPercent}% ${bar}${left ? ` · _${t('sbResetIn', left)}_` : ''}\n\n`);
      }
      if (typeof usage.availableAICredits === 'number' && usage.availableAICredits > 0) md.appendMarkdown(`---\n\n**🪙 ${t('sbAiCredits')}**：${usage.availableAICredits}\n\n`);
      if (usage.updatedAt) md.appendMarkdown(`_${t('sbUpdated')} ${new Date(usage.updatedAt).toLocaleTimeString()}_\n\n`);
      const cacheError = this._deps.getUsageError?.(email);
      if (cacheError) {
        const at = usage.updatedAt ? new Date(usage.updatedAt).toLocaleTimeString() : t('ui.unknown');
        md.appendMarkdown(`$(history) **${t('sbCached')}** —— ${t('sbRefreshFailedTip', at, escMd(cacheError.replace(/\|/g, '/')))}\n\n`);
      }
    } else {
      md.appendMarkdown(`_${t('sbNoQuotaData')}_\n\n`);
    }
    md.appendMarkdown(`---\n\n[$(sliders) ${t('sbJumpViewSettings')}](command:antigravityKite.openAppearanceSettings) &nbsp;·&nbsp; [$(graph) ${t('sbOpenStatsPanel')}](command:antigravityKite.openLogPanel)\n\n_${t('sbTooltipClick')}_`);
    return md;
  }

  private _renderPool(): void {
    if (this._getStyle() === 'pulse' || !this._sbCfg('showPool', true)) { this._pool.hide(); return; }
    const curLow = (this._ctx.globalState.get<string>('currentEmail') || '').toLowerCase();
    const enabled = accountStore.getAll().filter((a) => !a.disabled);
    if (enabled.length === 0) { this._pool.hide(); return; }
    const available = enabled.filter((a) => a.email.toLowerCase() !== curLow).length;
    this._pool.text = `${t('sbPool')} ${available}/${enabled.length}`;
    this._pool.tooltip = `${t('sbPoolTooltip', available, enabled.length)}\n\n_${t('sbOpenPoolTip')}_`;
    this._pool.show();
  }

  private async _showQuickSwitch(
    onAccountSwitched?: (email: string) => void | Promise<void>,
    switchRequest?: (email: string) => Promise<unknown>,
  ): Promise<void> {
    const accounts = accountStore.getAll();
    if (accounts.length === 0) { notifyUi('warning', t('sbPoolEmpty')); return; }
    const curEmail = this._ctx.globalState.get<string>('currentEmail') || '';
    const curLower = curEmail.toLowerCase();
    const privacy = this._deps.getPrivacy?.() ?? false;
    const getUsage = (email: string) => this._deps.getUsage?.(email);
    const enabled = accounts.filter((a) => !a.disabled);
    const availBackup = enabled.filter((a) => a.email.toLowerCase() !== curLower).length;

    interface QPItem extends vscode.QuickPickItem { type: 'account' | 'action'; email?: string; actionId?: string; }
    const iconOf = (a: StoredAccount) => a.disabled ? '$(circle-slash)' : (pickHealthMark(a.health).icon || (a.email.toLowerCase() === curLower ? '$(check)' : '$(account)'));

    const items: QPItem[] = sortPoolForQuickPick(accounts, getUsage, curEmail).map((a) => {
      const isCurrent = a.email.toLowerCase() === curLower;
      const usage = getUsage(a.email);
      const details: string[] = [];
      const hLbl = this._healthShortLabel(a.health);
      if (hLbl) details.push(hLbl);
      if (usage?.models.length) {
        details.push(usage.models.map((m) => `${formatWindowShort(m)} ${m.remainingPercent}%`).join(' · '));
        if (typeof usage.availableAICredits === 'number' && usage.availableAICredits > 0) details.push(formatCredits(usage.availableAICredits));
      }
      const tier = usage?.tierId ? displayTierLabel(String(usage.tierId)) : '';
      const badge = getAccountChannelBadge(a);
      const channelTag = badge === 'dual'
        ? t('sbChannelDual')
        : badge === 'unified'
          ? t('sbChannelUnified')
          : badge === 'gcp'
            ? t('sbChannelGcp')
            : t('sbChannelLegacyShort');
      return {
        label: `${iconOf(a)} ${displayName(a.email, privacy)}`,
        description: [isCurrent ? t('sbCurrent') : (a.name || ''), tier && tier !== 'Free' ? tier : '', channelTag].filter(Boolean).join(' · ') || undefined,
        detail: details.length > 0 ? details.join(' | ') : (a.disabled ? t('sbDisabled') : t('sbAvailable')),
        type: 'account', email: a.email,
      };
    });

    items.push(
      { label: t('qpQuickActions'), kind: vscode.QuickPickItemKind.Separator, type: 'action' },
      { label: `$(sliders) ${t('qpOpenAppearanceSettings')}`, detail: t('qpOpenAppearanceSettingsDesc'), actionId: 'openAppearanceSettings', type: 'action' },
      { label: `$(refresh) ${t('qpRefreshAll')}`, detail: t('qpRefreshAllDesc'), actionId: 'refreshAll', type: 'action' },
      { label: `$(layout-sidebar-left) ${t('qpOpenPanel')}`, detail: t('qpOpenPanelDesc'), actionId: 'openPanel', type: 'action' },
      { label: `$(graph) ${t('sbOpenStatsPanel')}`, detail: t('sbCtxClickTip'), actionId: 'openLogPanel', type: 'action' },
    );

    const selected = await vscode.window.showQuickPick(items, {
      title: `Antigravity Kite · ${t('sbPool')} ${availBackup}/${enabled.length}`,
      placeHolder: t('sbPickAccount'), matchOnDescription: true, matchOnDetail: true,
    });
    if (!selected) return;

    if (selected.type === 'action') {
      if (selected.actionId === 'openAppearanceSettings') (this._deps.openAppearanceSettings || this._deps.openSettings)?.();
      else if (selected.actionId === 'openLogPanel') this._deps.openLogPanel?.();
      else if (selected.actionId === 'openPanel') await vscode.commands.executeCommand(OPEN_SIDEBAR_CMD);
      else if (selected.actionId === 'refreshAll') {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('qpRefreshAll'), cancellable: false }, async () => {
          try { await this._deps.refreshAll?.(); } catch (err) { notifyUi('error', t('refreshAllFailed', 1, err instanceof Error ? err.message : String(err))); }
        });
        this.update();
      }
      return;
    }

    const account = selected.email ? accounts.find((a) => a.email.toLowerCase() === selected.email!.toLowerCase()) : undefined;
    if (!account) return;
    if (account.disabled) { notifyUi('warning', t('sbAccountDisabled', account.email)); return; }
    if (account.email.toLowerCase() === curLower) { notifyUi('info', t('sbAlreadyCurrent', account.email)); return; }
    if (getAccountChannelBadge(account) === 'personal') {
      const reauthBtn = t('sbLegacySwitchReauth'), proceedBtn = t('sbLegacySwitchProceed');
      const choice = await vscode.window.showWarningMessage(
        t('sbLegacySwitchWarn', displayName(account.email, privacy)),
        reauthBtn,
        proceedBtn,
      );
      if (choice === reauthBtn) {
        if (this._deps.openUnifiedOAuth) this._deps.openUnifiedOAuth();
        else await vscode.commands.executeCommand(OPEN_SIDEBAR_CMD);
        return;
      }
      if (choice !== proceedBtn) return;
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('sbSwitching', account.email), cancellable: false }, async () => {
      try { await switchRequest?.(account.email); await onAccountSwitched?.(account.email); this.update(); }
      catch (err) { notifyUi('error', t('sbSwitchFail', err instanceof Error ? err.message : String(err))); }
    });
  }

  hide(): void { this._main.hide(); this._pool.hide(); this._liveContext.hide(); }
  show(): void { this.update(); }

  dispose(): void {
    safeDispose(this._main, 'main');
    safeDispose(this._pool, 'pool');
    safeDispose(this._liveContext, 'liveContext');
    for (const d of this._disposables) safeDispose(d, 'subscription');
    this._disposables = [];
  }
}
