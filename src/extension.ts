import * as vscode from 'vscode';
import * as accountStore from './accountStore';
import { getAccountTimeline } from './accountTimeline';
import { startDeclarationSuppressor, stopDeclarationSuppressor } from './declarationSuppressor';
import { registerHostAppRoot } from './googleOAuth';
import { logInfo } from './logger';
import * as logPanel from './logPanelProvider';
import { QuotaOrchestrator } from './quotaOrchestrator';
import { LiveContextMeter } from './liveContextMeter';
import { isSupportedRemoteSession } from './remoteAuthSync';
import { SidebarProvider } from './sidebarProvider';
import { StatusBarManager } from './statusBar';
import { disposeSwitchOrchestrator, switchAccount, syncStartupAuthToRemote } from './switchOrchestrator';
import { TokenLedger } from './tokenLedger';
import { registerUiPresenter, unregisterUiPresenter } from './uiChannel';
import { autoCheckOnStartup, checkForUpdates, showUpdateNotesOnStartup } from './updater';
import { UsageTracker } from './usageTracker';

export { SidebarProvider } from './sidebarProvider';

let sidebarProvider: SidebarProvider | undefined;
let statusBarManager: StatusBarManager | undefined;
let quotaOrchestrator: QuotaOrchestrator | undefined;
let usageTracker: UsageTracker | undefined;
let tokenLedger: TokenLedger | undefined;

function migrateLegacyStatusBarStyle(context: vscode.ExtensionContext): void {
  const key = 'styleMigratedPulse.v3';
  if (context.globalState.get<boolean>(key)) return;
  const cfg = vscode.workspace.getConfiguration('antigravityKite');
  const explicit = cfg.inspect<string>('statusBar.style')?.globalValue;
  if (!explicit || explicit === 'full' || explicit === 'smart') {
    void cfg.update('statusBar.style', 'pulse', vscode.ConfigurationTarget.Global);
    logInfo('migrate.statusBarStyle', { from: explicit || 'unset', to: 'pulse' });
  }
  void context.globalState.update(key, true);
}

export function activate(context: vscode.ExtensionContext): void {
  registerHostAppRoot(vscode.env.appRoot);
  logInfo('activate.start', {
    version: context.extension.packageJSON.version, extensionId: context.extension.id,
    extensionPath: context.extensionPath, globalStorage: context.globalStorageUri.fsPath,
  });

  accountStore.init(context);
  const bootEmail = context.globalState.get<string>('currentEmail') || '';
  if (bootEmail) getAccountTimeline().recordActiveAccount(bootEmail);
  logInfo('activate.init-done', { accounts: accountStore.count(), storageDir: accountStore.getStorageDirPath() });

  const tracker = (usageTracker = new UsageTracker(context));
  const orchestrator = (quotaOrchestrator = new QuotaOrchestrator(context, tracker, {
    onUsageUpdated: (email, snapshot) => { statusBarManager?.updateUsage(email, snapshot); sidebarProvider?.postMessage({ type: 'usage', email, snapshot }); },
    onUsageError: (email, error) => { sidebarProvider?.postMessage({ type: 'usage', email, error }); statusBarManager?.update(); },
    onHealthUpdated: (email, health) => { sidebarProvider?.postMessage({ type: 'health', email, health }); statusBarManager?.update(); },
    onAccountsRefreshNeeded: () => sidebarProvider?.refresh(),
    onTrackerChanged: () => { logPanel.pushLogPanelData(context, tracker); sidebarProvider?.refreshStatsSummary(false); },
  }));

  const broadcastPrivacy = (enabled: boolean, source: 'sidebar' | 'logPanel') => {
    statusBarManager?.update();
    if (source === 'sidebar') logPanel.broadcastPrivacyToLogPanel(enabled);
    else sidebarProvider?.broadcastPrivacy(enabled);
  };

  const ledger = (tokenLedger = new TokenLedger());
  const sidebar = (sidebarProvider = new SidebarProvider(context.extensionUri, context, {
    requestSwitch: (email) => switchAccount(context, email, {
      usageTracker: tracker,
      refreshAfterSwitch: (e) => orchestrator.schedulePostSwitchRefresh(e),
      pushAccounts: () => sidebar.refresh(),
      postMessage: (m) => sidebar.postMessage(m),
      onLogPanelUpdate: () => { ledger.invalidateSummaryCache(); sidebar.refreshStatsSummary(false); logPanel.pushLogPanelData(context, tracker); },
    }),
    refreshOneUsage: (email) => orchestrator.refreshOneAccountUsage(email),
    refreshAllWithProgress: (onProgress) => orchestrator.refreshAllWithProgress(onProgress),
    isRefreshInFlight: () => orchestrator.isRefreshInFlight(),
    getUsageSnapshot: (email) => orchestrator.getUsage(email),
    getUsageError: (email) => orchestrator.getUsageError(email),
    ingestUsageSnapshots: (snaps) => orchestrator.ingestExternalSnapshots(snaps),
    onQuotaRefreshMinutesChanged: () => orchestrator.applyRefreshInterval(),
    onPrivacyChanged: (enabled) => broadcastPrivacy(enabled, 'sidebar'),
    getTrackerSummary: () => tracker.getSummary(),
    getLedgerSummary: (force) => ledger.getSummary(force),
  }));
  registerUiPresenter(sidebar);
  migrateLegacyStatusBarStyle(context);

  const liveContextMeter = new LiveContextMeter();
  logPanel.setLogPanelDeps({
    getUsage: (e) => orchestrator.getUsage(e),
    getUsageError: (e) => orchestrator.getUsageError(e),
    getLiveContext: () => liveContextMeter.getSnapshot(),
    refreshLiveContext: () => liveContextMeter.refreshNow(),
    refreshAllPool: () => orchestrator.refreshAllInteractive().then(() => undefined),
    refreshOneAccount: (e) => orchestrator.refreshOneAccountUsage(e).then(() => undefined),
    requestSwitch: (e) => sidebar.requestSwitch(e),
    openStatusBarSettings: () => { void vscode.commands.executeCommand('antigravityKite.openSidebar'); sidebar.openSettingsUi('statusBar'); },
    tokenLedger: ledger,
  });

  const statusBar = (statusBarManager = new StatusBarManager(
    context, () => sidebar.refresh(), (e) => sidebar.requestSwitch(e),
    {
      getUsage: (e) => orchestrator.getUsage(e),
      refreshCurrent: (e) => orchestrator.refreshOneAccountUsage(e).then(() => undefined),
      refreshAll: () => orchestrator.refreshAllInteractive().then(() => undefined),
      openSettings: () => sidebar.openSettingsUi(),
      openAppearanceSettings: () => sidebar.openSettingsUi('appearance'),
      openUnifiedOAuth: () => sidebar.openUnifiedOAuthUi(),
      getPrivacy: () => context.globalState.get<boolean>('privacyMode', false),
      getUsageError: (e) => orchestrator.getUsageError(e),
      getLiveContext: () => liveContextMeter.getSnapshot(),
      refreshLiveContext: () => liveContextMeter.refreshNow(),
      setLiveContextEnabled: (en) => liveContextMeter.setEnabled(en),
      openLogPanel: () => void vscode.commands.executeCommand('antigravityKite.openLogPanel'),
    },
  ));
  startDeclarationSuppressor();

  if (isSupportedRemoteSession()) {
    const timer = setTimeout(() => void syncStartupAuthToRemote(context), 800);
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
  }

  context.subscriptions.push(
    sidebar, statusBar, liveContextMeter,
    liveContextMeter.onDidChange(() => {
      const snap = liveContextMeter.getSnapshot();
      if (ledger.recordSpeedSample(snap)) sidebar.refreshStatsSummary(true);
      statusBar.updateLiveContext();
      logPanel.pushLiveContextToLogPanel(snap);
    }),
    orchestrator.scheduleStartupTasks(),
    autoCheckOnStartup(),
    showUpdateNotesOnStartup(context),
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewType, sidebar),
    accountStore.onChange(() => { sidebar.refresh(); logPanel.pushLogPanelData(context, tracker); }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('antigravityKite.locale')) { statusBar.update(); logPanel.reloadLogPanelForLocale(context.extensionUri); }
      if (e.affectsConfiguration('antigravityKite.quotaRefreshMinutes') || e.affectsConfiguration('antigravityKite.quotaRefreshScope')) {
        orchestrator.applyRefreshInterval();
      }
      sidebar.onExternalConfigurationChanged(e);
    }),
    vscode.commands.registerCommand('antigravityKite.checkForUpdates', () => checkForUpdates(false)),
    vscode.commands.registerCommand('antigravityKite.openLogPanel', (target?: logPanel.LogPanelOpenTarget) =>
      logPanel.openLogPanel(context, tracker, context.extensionUri, target, (en) => broadcastPrivacy(en, 'logPanel'))),
    vscode.commands.registerCommand('antigravityKite.refreshQuota', () => orchestrator.refreshAllInteractive()),
    vscode.commands.registerCommand('antigravityKite.openSettings', () => sidebar.openSettingsUi()),
    vscode.commands.registerCommand('antigravityKite.openAppearanceSettings', () => sidebar.openSettingsUi('appearance')),
  );
}

export function deactivate(): void {
  stopDeclarationSuppressor();
  disposeSwitchOrchestrator();
  logPanel.disposeLogPanel();
  tokenLedger?.dispose();
  quotaOrchestrator?.dispose();
  sidebarProvider?.dispose();
  unregisterUiPresenter();
  accountStore.dispose();
  usageTracker?.dispose();
  statusBarManager?.dispose();
}
