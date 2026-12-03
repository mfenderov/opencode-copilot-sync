import * as vscode from 'vscode';
import { resolveApiKey, promptAndSetApiKey } from './infrastructure/vscode/secret-store.js';
import {
  buildUnifiedModels,
  syncOpenCodeModels,
  type SyncOpenCodeOptions,
  type SyncOpenCodeResult,
} from './models/application/synchronize-models.js';
import {
  CATALOG_CACHE_KEY,
  catalogKeyHash,
  createCatalogCache,
  readCatalogCache,
  type CatalogSelection,
} from './models/infrastructure/catalog-cache.js';
import { getChatLanguageModelsPath } from './sync-targets.js';
import { formatSyncFailureMessage, formatSyncFailureTooltip } from './sync-status.js';
import { buildSyncOptions, shouldPromptForApiKey } from './sync-options.js';
import { OpenCodeChatAdapter } from './infrastructure/vscode/open-code-chat-adapter.js';
import { updateUsageMeter } from './usage/application/refresh-usage.js';
import { setVSCodeProxyUrl, setProxyWarningHandler } from './infrastructure/http/proxy-routing.js';
import { OpenCodeUsageTreeProvider } from './usage/infrastructure/usage-tree-adapter.js';

function createChannel(context: vscode.ExtensionContext): vscode.LogOutputChannel {
  const outputChannel = vscode.window.createOutputChannel('OpenCode Copilot Sync', { log: true });
  context.subscriptions.push(outputChannel);
  outputChannel.info(
    `[Platform] OS: ${process.platform} (${process.arch}), Remote: ${vscode.env.remoteName || 'local'}, App: ${vscode.env.appName}`
  );
  return outputChannel;
}

function watchProxySetting(context: vscode.ExtensionContext, outputChannel: vscode.LogOutputChannel): void {
  const applyProxySetting = () => {
    const proxyUrl = vscode.workspace.getConfiguration('http').get<string>('proxy');
    setVSCodeProxyUrl(proxyUrl || undefined);
  };
  applyProxySetting();
  setProxyWarningHandler((message) => {
    outputChannel.warn(message);
  });
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('http.proxy')) {
        applyProxySetting();
      }
    })
  );
}

function createChatProvider(
  context: vscode.ExtensionContext,
  outputChannel: vscode.LogOutputChannel
): OpenCodeChatAdapter {
  return new OpenCodeChatAdapter(
    context,
    (message) => {
      if (vscode.workspace.getConfiguration('opencode').get<boolean>('streamDiagnostics', false)) {
        outputChannel.info(message);
      }
    },
    {},
    {
      multiPartToolContent: vscode.workspace
        .getConfiguration('opencode')
        .get<boolean>('multiPartToolContent', false),
    }
  );
}

function readCacheSelection(): CatalogSelection {
  return {
    includeGo: vscode.workspace.getConfiguration('opencode').get<boolean>('includeGoModels', true),
    includeZen: vscode.workspace.getConfiguration('opencode').get<boolean>('includeZenModels', true),
  };
}

async function restoreCachedCatalog(
  context: vscode.ExtensionContext,
  outputChannel: vscode.LogOutputChannel,
  chatProvider: OpenCodeChatAdapter,
  cacheSelection: CatalogSelection
): Promise<string | undefined> {
  try {
    const apiKey = await resolveApiKey(context.secrets, false);
    const cached = apiKey && readCatalogCache(context.globalState.get(CATALOG_CACHE_KEY), apiKey, cacheSelection);
    if (cached && apiKey) {
      const restored = buildUnifiedModels(cached.ids.goModelIds, cached.ids.zenModelIds, cached.metadata);
      if (restored.models.length) {
        chatProvider.updateModels(restored.models);
        outputChannel.info(`Loaded ${restored.models.length} models from the last successful OpenCode catalog.`);
        restored.warnings.forEach((warning) => { outputChannel.warn(`[Cached catalog] ${warning}`); });
        return catalogScope(apiKey, cacheSelection);
      }
    }
  } catch (error) {
    outputChannel.warn(`Unable to restore the cached OpenCode catalog: ${formatSyncFailureMessage(error)}`);
  }
  return undefined;
}

function registerChatProvider(
  context: vscode.ExtensionContext,
  outputChannel: vscode.LogOutputChannel,
  chatProvider: OpenCodeChatAdapter
): void {
  context.subscriptions.push(chatProvider, vscode.lm.registerLanguageModelChatProvider('opencode', chatProvider));
  outputChannel.info('OpenCode model sync active: SDK adapter supplies conversation headers and forwards responses.');
}

async function enableAgentHostBridge(outputChannel: vscode.LogOutputChannel): Promise<void> {
  try {
    const agentHostCfg = vscode.workspace.getConfiguration('chat.agentHost');
    if (!agentHostCfg.get<boolean>('byokModels.enabled', false)) {
      await agentHostCfg.update('byokModels.enabled', true, vscode.ConfigurationTarget.Global);
      outputChannel.info('Enabled chat.agentHost.byokModels.enabled for Agent Mode support.');
    }
  } catch (err: unknown) {
    outputChannel.warn(`Note: Could not set chat.agentHost.byokModels.enabled: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function createUi(context: vscode.ExtensionContext, outputChannel: vscode.LogOutputChannel): {
  statusBarItem: vscode.StatusBarItem;
  usageTreeProvider: OpenCodeUsageTreeProvider;
} {
  watchProxySetting(context, outputChannel);
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  statusBarItem.text = '$(hubot) OpenCode';
  statusBarItem.tooltip = 'Click to sync OpenCode models & refresh usage';
  statusBarItem.command = 'opencode-copilot-sync.sync';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);
  const usageTreeProvider = new OpenCodeUsageTreeProvider(async () => resolveApiKey(context.secrets, false));
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('opencode-usage-view', usageTreeProvider)
  );
  return { statusBarItem, usageTreeProvider };
}

export async function activate(context: vscode.ExtensionContext) {
  const outputChannel = createChannel(context);
  const chatProvider = createChatProvider(context, outputChannel);
  const cacheSelection = readCacheSelection();
  let activeCatalogScope = await restoreCachedCatalog(context, outputChannel, chatProvider, cacheSelection);
  registerChatProvider(context, outputChannel, chatProvider);
  await enableAgentHostBridge(outputChannel);
  const { statusBarItem, usageTreeProvider } = createUi(context, outputChannel);

  async function openApiKeyPageAndSet(): Promise<void> {
    try {
      await vscode.env.openExternal(vscode.Uri.parse('https://opencode.ai'));
    } catch {}
    await vscode.commands.executeCommand('opencode-copilot-sync.setApiKey');
  }

  const missingKeyActions: Partial<Record<string, () => Thenable<unknown>>> = {
    'Set API Key': () => vscode.commands.executeCommand('opencode-copilot-sync.setApiKey'),
    'Get API Key (opencode.ai)': openApiKeyPageAndSet,
  };

  function handleMissingApiKeyChoice(choice: string | undefined): void {
    const action = missingKeyActions[String(choice)];
    if (action) void action();
  }

  async function warnMissingApiKey(): Promise<void> {
    await vscode.window.showInformationMessage(
      'OpenCode Copilot Sync: Enter your OpenCode API key to enable flat-rate Go and Zen models in Copilot.',
      'Set API Key',
      'Get API Key (opencode.ai)'
    ).then(handleMissingApiKeyChoice);
  }

  function showMissingApiKeyMessage(interactive: boolean): void {
    if (interactive) {
      void vscode.window.showWarningMessage('OpenCode sync cancelled: No API key provided.');
      return;
    }

    void warnMissingApiKey();
  }

  async function getSyncApiKey(interactive: boolean): Promise<string | undefined> {
    const promptIfMissing = shouldPromptForApiKey(interactive, Boolean(process.env.CI));
    const promptWindow = promptIfMissing ? vscode.window : undefined;
    return resolveApiKey(context.secrets, promptIfMissing, promptWindow);
  }

  async function runSyncWithProgress(
    interactive: boolean,
    apiKey: string,
    syncOptions: SyncOpenCodeOptions
  ): Promise<SyncOpenCodeResult> {
    // Sync is atomic: catalog failures throw before any write, and the
    // thrown error is reported through reportSyncFailure — no in-sync
    // channel plumbing needed.
    if (!interactive) return syncOpenCodeModels(apiKey, syncOptions);

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'OpenCode: Fetching models and syncing to Copilot...',
        cancellable: false,
      },
      () => syncOpenCodeModels(apiKey, syncOptions)
    );
  }

  function logSyncResult(syncResult: SyncOpenCodeResult, interactive: boolean): void {
    outputChannel.info(
      `${interactive ? '' : '[Startup] '}Synced ${syncResult.totalCount} unified OpenCode models (${syncResult.goCount} Go + ${syncResult.zenCount} Zen) to OpenCode.`
    );
    syncResult.warnings.forEach((warning) => {
      outputChannel.warn(`[Sync] ${warning}`);
    });
  }

  function reportSyncResult(syncResult: SyncOpenCodeResult, interactive: boolean): void {
    logSyncResult(syncResult, interactive);
    if (interactive || syncResult.warnings.length > 0) notifySyncResult(syncResult);
  }

  function notifySyncResult(syncResult: SyncOpenCodeResult): void {
    if (syncResult.warnings.length > 0) {
      vscode.window.showWarningMessage(
        `Synced OpenCode models with ${syncResult.warnings.length} warning(s). See the OpenCode Copilot Sync output channel for details.`
      );
      return;
    }

    vscode.window.showInformationMessage(
      `Synced ${syncResult.totalCount} OpenCode models (${syncResult.goCount} Go flat-rate + ${syncResult.zenCount} Zen exclusive) to Copilot!`
    );
  }

  function updateModelCatalog(syncResult: SyncOpenCodeResult): void {
    usageTreeProvider.updateModelCounts(syncResult.goCount, syncResult.zenCount);
  }

  function reportSyncFailure(error: unknown): void {
    const message = formatSyncFailureMessage(error);
    outputChannel.error(`[Sync Error] ${message}`);
    if (activeCatalogScope) {
      vscode.window.showWarningMessage(`OpenCode sync failed; using the last cached catalog. ${message}`);
    } else {
      vscode.window.showErrorMessage(`OpenCode sync failed; no validated cached model catalog is available. ${message}`);
    }
    statusBarItem.text = '$(hubot) OpenCode';
    statusBarItem.tooltip = formatSyncFailureTooltip();
  }

  async function runSyncWorkflow(interactive: boolean): Promise<void> {
    const syncOptions = buildSyncOptions(
      vscode.workspace.getConfiguration('opencode'),
      context.globalStorageUri.fsPath,
      vscode.env.remoteName
    );
    const apiKey = await getSyncApiKey(interactive);
    if (!apiKey) {
      showMissingApiKeyMessage(interactive);
      return;
    }

    const scope = catalogScope(apiKey, syncOptions);
    if (activeCatalogScope && activeCatalogScope !== scope) {
      chatProvider.updateModels([]);
      activeCatalogScope = undefined;
    }
    statusBarItem.text = '$(sync~spin) OpenCode';
    statusBarItem.tooltip = 'Syncing OpenCode models...';
    const syncResult = await runSyncWithProgress(interactive, apiKey, syncOptions);
    chatProvider.updateModels(syncResult.models);
    activeCatalogScope = scope;
    try {
      await context.globalState.update(CATALOG_CACHE_KEY, createCatalogCache(apiKey, syncOptions, syncResult.cacheSource));
    } catch (error) {
      syncResult.warnings.push(`Unable to save the model catalog cache: ${formatSyncFailureMessage(error)}`);
    }
    reportSyncResult(syncResult, interactive);
    updateModelCatalog(syncResult);
    await updateUsageMeter(statusBarItem, usageTreeProvider, context.secrets, apiKey);
  }

  async function performSync(interactive: boolean): Promise<void> {
    try {
      await runSyncWorkflow(interactive);
    } catch (error: unknown) {
      reportSyncFailure(error);
    }
  }

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('opencode-copilot-sync.sync', () => performSync(true)),
    vscode.commands.registerCommand('opencode-copilot-sync.refreshUsage', async () => {
      // updateUsageMeter already fans out to the status bar and the tree view.
      await updateUsageMeter(statusBarItem, usageTreeProvider, context.secrets);
    }),
    vscode.commands.registerCommand('opencode-copilot-sync.setApiKey', async () => {
      const key = await promptAndSetApiKey(context.secrets, vscode.window);
      if (key) {
        vscode.window.showInformationMessage('OpenCode API Key saved! Syncing models to Copilot...');
        await performSync(true);
      }
    }),
    vscode.commands.registerCommand('opencode-copilot-sync.openConfig', async () => {
      const p = getChatLanguageModelsPath(context.globalStorageUri.fsPath);
      try {
        const doc = await vscode.workspace.openTextDocument(p);
        await vscode.window.showTextDocument(doc);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Unable to open config: ${err.message}`);
      }
    })
  );

  // Background sync on startup / reload if enabled (waits 3s for network/bridges)
  const config = vscode.workspace.getConfiguration('opencode');
  const autoSync = config.get<boolean>('autoSyncOnStartup', true);
  if (autoSync) {
    setTimeout(() => {
      void performSync(false);
    }, 3000);
  }

  // Periodic usage meter refresh (every 60 seconds)
  const usageTimer = setInterval(() => {
    void updateUsageMeter(statusBarItem, usageTreeProvider, context.secrets);
  }, 60000);
  context.subscriptions.push({ dispose: () => { clearInterval(usageTimer); } });

  return {
    chatProvider,
    statusBarItem,
    performSync,
  };
}

export function deactivate() {}

function catalogScope(apiKey: string, selection: CatalogSelection): string {
  return JSON.stringify([catalogKeyHash(apiKey), selection.includeGo, selection.includeZen]);
}
