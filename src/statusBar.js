let defaultVscode = null;
try {
  defaultVscode = require('vscode');
} catch (e) {
  // Running outside VS Code extension host (e.g. unit tests)
}

function clampPercentage(remainingFraction) {
  const frac = typeof remainingFraction === 'number' && !Number.isNaN(remainingFraction)
    ? remainingFraction
    : 1;
  return Math.max(0, Math.min(100, Math.round(frac * 100)));
}

/**
 * Pick the most restrictive bucket within a model group (lowest remaining percentage).
 * Handles both primary (5h + weekly) and fallback (per-model) bucket lists.
 */
function selectMostRestrictiveBucket(buckets) {
  if (!Array.isArray(buckets) || buckets.length === 0) {
    return null;
  }

  let chosen = null;
  let chosenPct = Infinity;

  for (const bucket of buckets) {
    if (!bucket) continue;
    const pct = clampPercentage(bucket.remainingFraction);

    if (pct < chosenPct) {
      chosen = bucket;
      chosenPct = pct;
    } else if (pct === chosenPct && chosen) {
      // Tie-breaker: prefer 5h window or earlier valid reset time
      if (bucket.window === '5h' && chosen.window !== '5h') {
        chosen = bucket;
      } else if (bucket.resetTime && !chosen.resetTime) {
        chosen = bucket;
      }
    }
  }

  return chosen ? { bucket: chosen, pct: chosenPct } : null;
}

class QuotaStatusBar {
  constructor(vscodeApi = defaultVscode) {
    this.vscode = vscodeApi;
    this.statusBarItem = this.vscode.window.createStatusBarItem(
      this.vscode.StatusBarAlignment.Right,
      100 // High priority in status bar
    );
    this.statusBarItem.command = 'antigravityQuota.showDetails';
    this.lastQuotaData = null;
    this.lastUserStatus = null;
    this.lastUpdatedAt = null;
    this.lastError = null;
  }

  /**
   * Format ISO date string into human readable hours & minutes remaining (e.g. "4h 26m")
   */
  formatTimeRemaining(resetTimeString) {
    if (!resetTimeString) return '';
    const resetDate = new Date(resetTimeString);
    if (Number.isNaN(resetDate.getTime()) || resetDate.getFullYear() < 2020) {
      return '';
    }

    const now = new Date();
    const diffMs = resetDate - now;

    if (diffMs <= 0) return 'Ready!';

    const totalMinutes = Math.floor(diffMs / (1000 * 60));
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;

    if (hours > 24) {
      const days = Math.floor(hours / 24);
      const remHours = hours % 24;
      return `${days}d ${remHours}h`;
    }

    if (hours > 0) {
      return `${hours}h ${mins}m`;
    }

    return `${mins}m`;
  }

  /**
   * Show non-alarming startup state while Antigravity backend (`agy` / `language_server`) initializes
   */
  showConnecting() {
    this.statusBarItem.text = '$(sync~spin) Quota: Connecting...';
    this.statusBarItem.tooltip = 'Waiting for local Antigravity server to initialize...';
    this.statusBarItem.show();
  }

  /**
   * Update status bar item text, tooltip, and icons based on quota data
   */
  update(quotaData, userStatus, options = {}) {
    if (!options.keepTimestamp) {
      this.lastUpdatedAt = new Date();
    }
    this.lastQuotaData = quotaData;
    this.lastUserStatus = userStatus;
    this.lastError = options.staleError ? { message: options.staleError, stale: true } : null;

    if (!quotaData || !Array.isArray(quotaData.groups) || quotaData.groups.length === 0) {
      this.statusBarItem.text = '$(dashboard) Quota: N/A';
      this.statusBarItem.tooltip = 'Unable to load model quota information.';
      this.statusBarItem.show();
      return;
    }

    const config = this.vscode.workspace.getConfiguration('antigravityQuota');
    const showModelName = config.get('showModelName', true);
    const showCountdown = config.get('showCountdown', true);

    const parts = [];

    for (const group of quotaData.groups) {
      const picked = selectMostRestrictiveBucket(group.buckets);
      if (!picked) continue;

      const { bucket: activeBucket, pct } = picked;
      const timeStr = this.formatTimeRemaining(activeBucket.resetTime);

      // Contextual status icon per model group
      let icon = '$(shield)';
      if (pct <= 20) icon = '$(warning)';
      else if (pct <= 50) icon = '$(pulse)';

      let groupLabel = group.displayName || 'Models';
      if (/gemini/i.test(groupLabel)) groupLabel = 'Gemini';
      else if (/claude|gpt/i.test(groupLabel)) groupLabel = 'Claude/GPT';

      let partText = `${icon} `;
      if (showModelName) {
        partText += `${groupLabel}: `;
      }
      partText += `${pct}%`;

      if (showCountdown && timeStr && pct < 100) {
        partText += ` (${timeStr})`;
      }

      parts.push(partText);
    }

    const stalePrefix = options.staleError ? '$(history) ' : '';
    this.statusBarItem.text = parts.length > 0
      ? `${stalePrefix}${parts.join(' | ')}`
      : '$(dashboard) Quota: N/A';

    this.statusBarItem.tooltip = this.buildTooltipMarkdown(quotaData, userStatus, options);
    this.statusBarItem.show();
  }

  /**
   * Preserve last valid percentages during transient polling failures (Stale-While-Error)
   */
  markStale(errorMsg) {
    if (!this.lastQuotaData) {
      this.showError(errorMsg);
      return;
    }
    this.update(this.lastQuotaData, this.lastUserStatus, {
      keepTimestamp: true,
      staleError: errorMsg
    });
  }

  /**
   * Build rich Markdown tooltip (including stale / fallback notices when applicable)
   */
  buildTooltipMarkdown(quotaData, userStatus, options = {}) {
    const md = new this.vscode.MarkdownString();
    md.isTrusted = true;
    md.supportThemeIcons = true;

    md.appendMarkdown('### ⚡ Antigravity Model Quota\n\n');

    const email = userStatus?.email || userStatus?.userStatus?.email;
    if (email) {
      md.appendMarkdown(`**Account:** \`${email}\`\n\n`);
    }

    if (this.lastUpdatedAt) {
      md.appendMarkdown(`**Updated:** ${this.lastUpdatedAt.toLocaleTimeString()}\n\n`);
    }

    if (options.staleError) {
      md.appendMarkdown(`> ⚠️ **Temporary refresh issue** — showing last known quota.\n> *${options.staleError}*\n\n`);
    } else if (quotaData?.source === 'userStatusFallback') {
      const reason = quotaData.fallbackReason ? ` (${quotaData.fallbackReason})` : '';
      md.appendMarkdown(`> ℹ️ *Showing local Language Server quota cache${reason}.*\n\n`);
    }

    for (const group of quotaData?.groups || []) {
      const groupEmoji = /gemini/i.test(group.displayName || '') ? '⚡' : '🤖';
      md.appendMarkdown(`---\n\n#### ${groupEmoji} ${group.displayName}\n`);
      if (group.description) {
        md.appendMarkdown(`*${group.description}*\n\n`);
      }

      md.appendMarkdown('| Limit Window | Remaining (%) | Reset In |\n');
      md.appendMarkdown('| :--- | :---: | :---: |\n');

      for (const bucket of group.buckets || []) {
        const pct = clampPercentage(bucket.remainingFraction);
        const timeStr = this.formatTimeRemaining(bucket.resetTime);
        const pctIcon = pct > 50 ? '🟢' : pct > 20 ? '🟡' : '🔴';

        md.appendMarkdown(`| ${bucket.displayName} | ${pctIcon} **${pct}%** | ${timeStr || 'N/A'} |\n`);
      }
      md.appendMarkdown('\n');
    }

    md.appendMarkdown('---\n*Click to refresh or view detailed quota usage.*');
    return md;
  }

  showError(msg, code = null) {
    this.lastError = { message: msg, code, stale: false };

    if (code === 'UPSTREAM_UNAVAILABLE') {
      this.statusBarItem.text = '$(warning) Quota: Unavailable';
    } else if (code === 'PROCESS_NOT_FOUND' || code === 'LOCAL_PORT_UNREACHABLE') {
      this.statusBarItem.text = '$(error) Quota: Offline';
    } else {
      this.statusBarItem.text = '$(error) Quota: Error';
    }

    const md = new this.vscode.MarkdownString();
    md.isTrusted = true;
    md.supportThemeIcons = true;
    md.appendMarkdown('### ⚠️ Antigravity Quota Unavailable\n\n');
    md.appendMarkdown(`**Reason:** ${msg}\n\n`);

    if (this.lastQuotaData && this.lastUpdatedAt) {
      md.appendMarkdown(`*Last successful reading at ${this.lastUpdatedAt.toLocaleTimeString()} — click to retry.*\n`);
    } else {
      md.appendMarkdown('*Click to retry connection now.*\n');
    }

    this.statusBarItem.tooltip = md;
    this.statusBarItem.show();
  }

  hide() {
    this.statusBarItem.hide();
  }

  dispose() {
    this.statusBarItem.dispose();
  }
}

module.exports = {
  QuotaStatusBar,
  clampPercentage,
  selectMostRestrictiveBucket
};
