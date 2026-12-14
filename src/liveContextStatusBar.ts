/** 底栏实时上下文与 Token 速度分段控制器 */
import * as vscode from 'vscode';
import { LiveContextSnapshot } from './liveContextMeter';
import { t } from './i18n';
import { logWarn } from './logger';

export const LIVE_CONTEXT_CMD = 'antigravityKite.showLiveContextDetails';
export interface LiveContextBarOptions { showContext: boolean; showSpeed: boolean; pulseMode?: boolean; }

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}K`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

export function formatLiveContextBarText(snapshot: LiveContextSnapshot | null, opts: LiveContextBarOptions): string | null {
  if (!snapshot || (!opts.showContext && !opts.showSpeed)) return null;
  const pct = snapshot.percent !== null ? Math.round(snapshot.percent) : null;
  const speedVal = snapshot.streamingTps ?? snapshot.tps;
  const usedBudget = snapshot.usedTokens !== null
    ? `${snapshot.isEstimated ? '~' : ''}${formatCompactTokens(snapshot.usedTokens)}${snapshot.budgetTokens ? `/${formatCompactTokens(snapshot.budgetTokens)}` : ''}`
    : '';

  if (opts.pulseMode) {
    if (snapshot.isRunning) {
      const segs: string[] = [];
      if (opts.showContext) {
        const ctxVal = pct !== null ? `${pct}%` : (snapshot.usedTokens !== null ? formatCompactTokens(snapshot.usedTokens) : '');
        segs.push(ctxVal ? `$(sync~spin) ${ctxVal}` : '$(sync~spin)');
      }
      if (opts.showSpeed) segs.push(speedVal !== null ? `⚡ ${speedVal} tok/s` : '⚡ ...');
      if ((snapshot.activeSubagents ?? 0) > 0) segs.push(`+${snapshot.activeSubagents} sub`);
      return segs.length > 0 ? segs.join(' · ') : null;
    }
    if (opts.showContext && snapshot.usedTokens !== null) {
      if (pct !== null && pct >= 80) return `${pct >= 90 ? '🟠' : '🟡'} ${usedBudget} (${pct}%)`;
      return `$(pulse) ${pct !== null ? `${pct}%` : formatCompactTokens(snapshot.usedTokens)}`;
    }
    return opts.showSpeed && speedVal !== null ? `⚡ ${speedVal} tok/s` : null;
  }

  const parts: string[] = [];
  if (opts.showContext && snapshot.usedTokens !== null) {
    const icon = snapshot.isRunning ? '$(sync~spin)' : (pct !== null && pct >= 90 ? '🟠' : pct !== null && pct >= 75 ? '🟡' : '$(pulse)');
    parts.push(`${icon} ${usedBudget}${pct !== null ? ` (${pct}%)` : ''}`);
  }
  if (opts.showSpeed) {
    if (speedVal !== null) parts.push(`⚡ ${speedVal} tok/s`);
    else if (snapshot.isRunning) parts.push('⚡ ...');
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function buildLiveContextTooltip(snapshot: LiveContextSnapshot | null): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.isTrusted = { enabledCommands: ['antigravityKite.openAppearanceSettings'] };
  md.supportThemeIcons = true;
  if (!snapshot) { md.appendMarkdown(`**Antigravity Kite**\n\n_${t('sbCtxNoData')}_`); return md; }

  const safeTitle = (snapshot.title || snapshot.cascadeId.slice(0, 8)).replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
  md.appendMarkdown(`**$(comment-discussion) ${safeTitle}** · ${snapshot.isRunning ? t('sbCtxRunning') : t('sbCtxIdle')}\n\n`);
  if (snapshot.modelName) md.appendMarkdown(`${t('sbCtxModel')}: \`${snapshot.modelName.replace(/`/g, '')}\`\n\n`);

  if (snapshot.usedTokens !== null) {
    const est = snapshot.isEstimated ? ` _(${t('sbCtxEstimated')})_` : '';
    const budget = snapshot.budgetTokens ? ` / ${snapshot.budgetTokens.toLocaleString()}` : '';
    const pct = snapshot.percent !== null ? ` (**${snapshot.percent}%**)` : '';
    md.appendMarkdown(`---\n\n**$(pulse) ${t('sbCtxUsageTitle')}**: ${snapshot.usedTokens.toLocaleString()}${budget}${pct}${est}\n\n`);
    if (typeof snapshot.remainingToCompactTokens === 'number') {
      md.appendMarkdown(`- ${snapshot.remainingToCompactTokens > 0 ? t('sbCtxCompactRemain', formatCompactTokens(snapshot.remainingToCompactTokens)) : t('sbCtxCompactDue')}\n`);
    }
    const cols: string[] = [];
    if (snapshot.inputTokens !== null) cols.push(`Input ${formatCompactTokens(snapshot.inputTokens)}`);
    if (snapshot.cacheReadTokens !== null) cols.push(`Cache ${formatCompactTokens(snapshot.cacheReadTokens)}`);
    if (snapshot.outputTokens !== null) cols.push(`Output ${formatCompactTokens(snapshot.outputTokens)}`);
    if (snapshot.thinkingTokens !== null && snapshot.thinkingTokens > 0) cols.push(`Thinking ${formatCompactTokens(snapshot.thinkingTokens)}`);
    if (cols.length) md.appendMarkdown(`- ${cols.join(' · ')}\n`);
    if ((snapshot.activeSubagents ?? 0) > 0) md.appendMarkdown(`- ${t('sbCtxSubagents', snapshot.activeSubagents ?? 0)}\n`);
    md.appendMarkdown('\n');
  }

  if (snapshot.streamingTps !== null || snapshot.tps !== null || snapshot.ttftSec !== null) {
    md.appendMarkdown(`---\n\n**⚡ ${t('sbCtxSpeedTitle')}**${snapshot.isPreviousSpeed ? ` _(${t('sbCtxPrevTurn')})_` : ''}\n\n`);
    if (snapshot.streamingTps !== null) md.appendMarkdown(`- ${t('sbCtxStreamingSpeed')}: **${snapshot.streamingTps} tok/s**\n`);
    if (snapshot.tps !== null) md.appendMarkdown(`- ${t('sbCtxOverallSpeed')}: ${snapshot.tps} tok/s\n`);
    if (snapshot.ttftSec !== null) {
      md.appendMarkdown(`- TTFT: ${snapshot.ttftSec}s${snapshot.durationSec !== null ? ` · ${t('sbCtxTotalDur')}: ${snapshot.durationSec}s` : ''}\n`);
    }
    md.appendMarkdown('\n');
  }

  md.appendMarkdown(`---\n\n[$(sliders) ${t('sbJumpViewSettings')}](command:antigravityKite.openAppearanceSettings)${snapshot.updatedAt ? ` · _${t('sbUpdated')} ${new Date(snapshot.updatedAt).toLocaleTimeString()}_` : ''} · _${t('sbCtxClickTip')}_`);
  return md;
}

export class LiveContextStatusBar implements vscode.Disposable {
  private _item: vscode.StatusBarItem;
  constructor(private _alignment: vscode.StatusBarAlignment) { this._item = this._createItem(_alignment); }

  private _createItem(alignment: vscode.StatusBarAlignment): vscode.StatusBarItem {
    const item = vscode.window.createStatusBarItem(alignment, 98);
    item.command = LIVE_CONTEXT_CMD;
    item.name = 'Kite Live Context';
    return item;
  }

  setAlignment(alignment: vscode.StatusBarAlignment): void {
    if (alignment === this._alignment) return;
    try { this._item.dispose(); } catch (err) { logWarn('liveContextBar.dispose', { error: err instanceof Error ? err.message : String(err) }); }
    this._alignment = alignment;
    this._item = this._createItem(alignment);
  }

  render(enabled: boolean, snapshot: LiveContextSnapshot | null, opts: LiveContextBarOptions): void {
    const text = enabled && (opts.showContext || opts.showSpeed) ? formatLiveContextBarText(snapshot, opts) : null;
    if (!text) { this._item.hide(); return; }
    this._item.text = text;
    this._item.tooltip = buildLiveContextTooltip(snapshot);
    this._item.show();
  }

  hide(): void { this._item.hide(); }
  dispose(): void { try { this._item.dispose(); } catch {} }
}
