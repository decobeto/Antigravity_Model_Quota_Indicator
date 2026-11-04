const vscode = require('vscode');
const { QuotaService } = require('./src/quotaService');
const { QuotaStatusBar, clampPercentage } = require('./src/statusBar');

const MAX_STALE_FAILURES = 3;
const COLD_START_RETRY_DELAYS_MS = [3000, 7000, 15000];

let quotaService = null;
let statusBar = null;
let pollTimer = null;
let coldStartTimer = null;
let hasLoadedOnce = false;
let consecutiveFailures = 0;
let coldStartAttempt = 0;

/**
 * Extension activation entry point
 */
async function activate(context) {
  console.log('[Antigravity Quota Extension] Activating quota status extension...');

  quotaService = new QuotaService();
  statusBar = new QuotaStatusBar();
  hasLoadedOnce = false;
  consecutiveFailures = 0;
  coldStartAttempt = 0;

  // Register commands
  const refreshCmd = vscode.commands.registerCommand('antigravityQuota.refresh', async () => {
    clearColdStartTimer();
    await fetchAndUpdateQuota(true);
  });

  const detailsCmd = vscode.commands.registerCommand('antigravityQuota.showDetails', async () => {
    await showQuotaQuickPick();
  });

  context.subscriptions.push(refreshCmd);
  context.subscriptions.push(detailsCmd);
  context.subscriptions.push(statusBar);

  // Listen to configuration changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('antigravityQuota')) {
        setupPollingTimer();
        fetchAndUpdateQuota(false);
      }
    })
  );

  // Show smooth startup state and run initial fetch + background polling
  statusBar.showConnecting();
  setupPollingTimer();
  await fetchAndUpdateQuota(false);
}

function clearColdStartTimer() {
  if (coldStartTimer) {
    clearTimeout(coldStartTimer);
    coldStartTimer = null;
  }
}

/**
 * Fetch quota data and update status bar with cold-start retry & stale-while-error protection
 */
async function fetchAndUpdateQuota(showNotification = false) {
  try {
    const { quotaData, userStatus } = await quotaService.fetchQuotaSnapshot();

    hasLoadedOnce = true;
    consecutiveFailures = 0;
    coldStartAttempt = 0;
    clearColdStartTimer();

    statusBar.update(quotaData, userStatus);

    if (showNotification) {
      vscode.window.showInformationMessage('Antigravity model quotas refreshed successfully!');
    }
  } catch (err) {
    const message = err?.message || 'Language Server connection failed';
    const code = err?.code || null;
    consecutiveFailures += 1;

    // 1. Cold start: give `agy` / `language_server` time to finish booting before showing an error
    if (!hasLoadedOnce && !showNotification && coldStartAttempt < COLD_START_RETRY_DELAYS_MS.length) {
      const delayMs = COLD_START_RETRY_DELAYS_MS[coldStartAttempt];
      coldStartAttempt += 1;
      console.warn(
        `[Antigravity Quota Extension] Backend not ready yet (attempt ${coldStartAttempt}/${COLD_START_RETRY_DELAYS_MS.length}): ${message}. Retrying in ${delayMs}ms...`
      );
      statusBar.showConnecting();
      clearColdStartTimer();
      coldStartTimer = setTimeout(() => {
        coldStartTimer = null;
        fetchAndUpdateQuota(false);
      }, delayMs);
      return;
    }

    console.error('[Antigravity Quota Extension] Error fetching quota:', err);

    // 2. Stale-while-error: preserve last valid quota across transient hiccups (< 3 consecutive failures)
    if (hasLoadedOnce && statusBar.lastQuotaData && consecutiveFailures < MAX_STALE_FAILURES) {
      statusBar.markStale(message);
    } else {
      statusBar.showError(message, code);
    }

    if (showNotification) {
      vscode.window.showErrorMessage(`Error fetching Antigravity quota: ${message}`);
    }
  }
}

/**
 * Configure background polling interval
 */
function setupPollingTimer() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  const config = vscode.workspace.getConfiguration('antigravityQuota');
  const intervalSec = config.get('refreshInterval', 60);

  if (intervalSec > 0) {
    pollTimer = setInterval(() => {
      fetchAndUpdateQuota(false);
    }, intervalSec * 1000);
  }
}

/**
 * Show QuickPick dialog with detailed quota breakdown and connection status
 */
async function showQuotaQuickPick() {
  if (!statusBar.lastQuotaData) {
    vscode.window.showWarningMessage('Fetching quota information...');
    await fetchAndUpdateQuota(true);
    if (!statusBar.lastQuotaData) {
      return;
    }
  }

  const quotaData = statusBar.lastQuotaData;
  const items = [];

  if (statusBar.lastError) {
    items.push({
      label: '$(warning) Connection Warning',
      description: statusBar.lastError.stale ? 'Showing cached data' : 'Offline',
      detail: statusBar.lastError.message
    });
  } else if (quotaData.source === 'userStatusFallback') {
    items.push({
      label: '$(info) Local Cache Mode',
      description: 'Fallback active',
      detail: `Primary summary unavailable${quotaData.fallbackReason ? `: ${quotaData.fallbackReason}` : ''}`
    });
  }

  for (const group of quotaData.groups || []) {
    const emoji = /gemini/i.test(group.displayName || '') ? '⚡' : '🤖';

    // Separator item without raw codicon strings
    items.push({
      label: `${emoji} ${group.displayName}`,
      kind: vscode.QuickPickItemKind.Separator
    });

    for (const bucket of group.buckets || []) {
      const pct = clampPercentage(bucket.remainingFraction);
      const timeStr = statusBar.formatTimeRemaining(bucket.resetTime);
      const circleIcon = pct > 50 ? '$(circle-large-filled)' : pct > 20 ? '$(warning)' : '$(error)';

      items.push({
        label: `${circleIcon} ${bucket.displayName}: ${pct}%`,
        description: timeStr ? `Resets in ${timeStr}` : '',
        detail: group.description || ''
      });
    }
  }

  items.push({
    label: '$(sync) Refresh Quotas Now',
    action: 'refresh'
  });

  const selected = await vscode.window.showQuickPick(items, {
    placeHolder: 'Antigravity IDE Model Quota Usage'
  });

  if (selected && selected.action === 'refresh') {
    await fetchAndUpdateQuota(true);
  }
}

/**
 * Extension deactivation
 */
function deactivate() {
  clearColdStartTimer();
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = {
  activate,
  deactivate
};
