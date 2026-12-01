const { exec } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const util = require('util');

const execAsync = util.promisify(exec);

const EXEC_OPTIONS = {
  windowsHide: true,
  timeout: 6000,
  maxBuffer: 4 * 1024 * 1024
};

const RPC_SUMMARY_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const RPC_USER_STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
const DEFAULT_METADATA_BODY = {
  metadata: {
    ideName: 'antigravity',
    extensionName: 'antigravity',
    locale: 'en'
  }
};

const DEFAULT_FALLBACK_PORTS = [53530, 53527, 53529, 53533, 53534, 53538, 53541, 53552];

let vscode = null;
try {
  vscode = require('vscode');
} catch (e) {
  // Running outside VS Code extension host (e.g. unit tests)
}

/**
 * Structured error with machine-readable code for clear UI diagnostics
 */
class QuotaError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Extract CSRF token supporting both `--csrf_token <val>` and `--csrf_token=<val>`
 */
function extractCsrfToken(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return null;
  const match = commandLine.match(/--csrf_token(?:=|\s+)["']?([a-z0-9_-]{8,})["']?/i);
  return match ? match[1] : null;
}

/**
 * Extract explicit listening ports passed via CLI flags (e.g. `--hub-port=52038`)
 */
function extractCliPorts(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return [];
  const ports = [];
  const patterns = [
    /--hub[_-]port(?:=|\s+)["']?(\d{2,5})["']?/gi,
    /--extension[_-]server[_-]port(?:=|\s+)["']?(\d{2,5})["']?/gi,
    /--port(?:=|\s+)["']?(\d{2,5})["']?/gi
  ];

  for (const regex of patterns) {
    for (const match of commandLine.matchAll(regex)) {
      const p = parseInt(match[1], 10);
      if (p > 0 && p <= 65535 && !ports.includes(p)) {
        ports.push(p);
      }
    }
  }

  return ports;
}

/**
 * Normalize filesystem paths for cross-platform workspace comparison
 */
function normalizeFsPath(p) {
  if (!p) return '';
  return p
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * Check if a candidate process commandLine corresponds to the active workspace path.
 * Supports both legacy `--workspace_id file_...` and modern `agy --add-dir=...`.
 */
function matchesWorkspace(commandLine, workspacePath) {
  if (!commandLine || !workspacePath) return false;
  const normWorkspace = normalizeFsPath(workspacePath);
  if (!normWorkspace) return false;

  // 1. Check `--add-dir` (repeatable flag in `agy`)
  const addDirMatches = commandLine.matchAll(/--add-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/gi);
  for (const m of addDirMatches) {
    const rawDir = m[1] || m[2] || m[3] || '';
    const normDir = normalizeFsPath(rawDir);
    if (normDir && (normWorkspace === normDir || normWorkspace.startsWith(`${normDir}/`) || normDir.startsWith(`${normWorkspace}/`))) {
      return true;
    }
  }

  // 2. Check legacy `--workspace_id` (e.g. file_c_3A_Users_Pichau_Projects_cnc_machine)
  const wsMatch = commandLine.match(/--workspace_id(?:=|\s+)([^\s"']+)/i);
  if (wsMatch) {
    const rawId = wsMatch[1].toLowerCase();
    const withoutPrefix = rawId.replace(/^file_/, '');
    let decodedId = withoutPrefix;
    try {
      const pctEncoded = withoutPrefix.replace(/_([0-9a-f]{2})(?=_|$)/gi, '%$1').replace(/_/g, '/');
      decodedId = decodeURIComponent(pctEncoded);
    } catch (e) {
      decodedId = withoutPrefix.replace(/_/g, '/');
    }
    const normDecoded = normalizeFsPath(decodedId);
    const alnumWorkspace = normWorkspace.replace(/[^a-z0-9]/g, '');
    const alnumDecoded = normDecoded.replace(/[^a-z0-9]/g, '');
    if (
      (normDecoded && (normWorkspace.includes(normDecoded) || normDecoded.includes(normWorkspace))) ||
      (alnumDecoded.length >= 6 && (alnumWorkspace.includes(alnumDecoded) || alnumDecoded.includes(alnumWorkspace)))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Determine if a process entry belongs to Antigravity (`language_server*` or `agy`)
 */
function isAntigravityBackendProcess(name, commandLine) {
  if (!extractCsrfToken(commandLine)) return false;
  const hay = `${name || ''} ${commandLine || ''}`;
  if (/language_server/i.test(hay)) return true;
  if (/(?:^|[\\/\s"'])agy(?:\.exe)?(?=[\s"']|$)/i.test(hay)) return true;
  return false;
}

/**
 * Parse a daemon discovery JSON payload (e.g. ~/.gemini/antigravity/daemon/hub_<port>.json)
 * written by modern standalone Antigravity `language_server` hub processes.
 */
function parseDaemonFileData(rawData, mtimeMs = 0) {
  if (!rawData || typeof rawData !== 'object') return null;

  const pid = Number(rawData.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const csrfToken = typeof rawData.csrfToken === 'string' ? rawData.csrfToken.trim() : '';
  if (csrfToken.length < 8) return null;

  const parsePort = (val) => {
    const p = Number(val);
    return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null;
  };

  const httpPort = parsePort(rawData.httpPort);
  const httpsPort = parsePort(rawData.httpsPort);
  const genericPort = parsePort(rawData.port);

  const ports = [];
  for (const p of [httpPort, genericPort, httpsPort]) {
    if (p && !ports.includes(p)) {
      ports.push(p);
    }
  }

  return {
    pid,
    ppid: null,
    name: 'daemon',
    commandLine: '',
    csrfToken,
    ports,
    httpPort,
    httpsPort,
    lsVersion: typeof rawData.lsVersion === 'string' ? rawData.lsVersion : null,
    mtimeMs: Number(mtimeMs) || 0,
    source: 'daemon'
  };
}

/**
 * Normalize primary RetrieveUserQuotaSummary response
 */
function normalizeQuotaSummary(rawData) {
  if (!rawData || typeof rawData !== 'object') return null;
  const payload = rawData.response || rawData;
  if (!payload || !Array.isArray(payload.groups) || payload.groups.length === 0) {
    return null;
  }
  return {
    ...payload,
    source: 'summary'
  };
}

/**
 * Normalize GetUserStatus response (unwrapping `userStatus` root when present)
 */
function normalizeUserStatus(rawData) {
  if (!rawData || typeof rawData !== 'object') return null;
  const inner = rawData.userStatus && typeof rawData.userStatus === 'object'
    ? rawData.userStatus
    : rawData;
  return {
    ...inner,
    email: inner.email || rawData.email || null
  };
}

/**
 * Build compatible `{ groups }` quota structure from GetUserStatus `clientModelConfigs`
 * Used automatically when RetrieveUserQuotaSummary fails (e.g. HTTP 503 / timeout) or returns empty.
 */
function buildQuotaFromUserStatus(rawData) {
  const status = normalizeUserStatus(rawData);
  const configs = status?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || configs.length === 0) {
    return null;
  }

  const groupMap = {
    gemini: {
      displayName: 'Gemini Models',
      description: 'Cached local quota via Language Server (fallback)',
      buckets: []
    },
    claudeGpt: {
      displayName: 'Claude / GPT Models',
      description: 'Cached local quota via Language Server (fallback)',
      buckets: []
    },
    other: {
      displayName: 'Other Models',
      description: 'Cached local quota via Language Server (fallback)',
      buckets: []
    }
  };

  const seenLabels = new Set();

  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const label = String(cfg.label || cfg.displayName || cfg.modelOrAlias?.model || cfg.modelOrAlias?.alias || '').trim();
    if (!label) continue;

    // Only include models that carry quota tracking metadata (or known primary families)
    if (!cfg.quotaInfo && !/gemini|claude|gpt|sonnet|opus|haiku|o1|o3|o4/i.test(label)) {
      continue;
    }

    const dedupeKey = label.toLowerCase();
    if (seenLabels.has(dedupeKey)) continue;
    seenLabels.add(dedupeKey);

    const rawFraction = cfg.quotaInfo?.remainingFraction;
    const remainingFraction = typeof rawFraction === 'number' && !Number.isNaN(rawFraction)
      ? Math.max(0, Math.min(1, rawFraction))
      : 1;

    const bucket = {
      displayName: label,
      window: '5h',
      remainingFraction,
      resetTime: cfg.quotaInfo?.resetTime || null
    };

    if (/gemini/i.test(label)) {
      groupMap.gemini.buckets.push(bucket);
    } else if (/claude|sonnet|opus|haiku|gpt|o1|o3|o4/i.test(label)) {
      groupMap.claudeGpt.buckets.push(bucket);
    } else {
      groupMap.other.buckets.push(bucket);
    }
  }

  const groups = [groupMap.gemini, groupMap.claudeGpt, groupMap.other].filter(g => g.buckets.length > 0);
  if (groups.length === 0) {
    return null;
  }

  return {
    groups,
    source: 'userStatusFallback'
  };
}

class QuotaService {
  constructor(options = {}) {
    this.cachedPort = null;
    this.cachedToken = null;
    this.cachedPid = null;
    this.cachedProtocol = 'http';
    this.inFlightPromise = null;

    this.summaryTimeoutMs = options.summaryTimeoutMs || 8000;
    this.statusTimeoutMs = options.statusTimeoutMs || 4000;
    this.probeTimeoutMs = options.probeTimeoutMs || 2500;
    this.execFn = options.execFn || ((cmd) => execAsync(cmd, EXEC_OPTIONS));
    if (Array.isArray(options.daemonDirs)) {
      this.daemonDirs = options.daemonDirs;
    } else if (typeof options.daemonDir === 'string') {
      this.daemonDirs = [options.daemonDir];
    } else {
      this.daemonDirs = [path.join(os.homedir(), '.gemini', 'antigravity', 'daemon')];
    }
  }

  invalidateCache() {
    this.cachedPort = null;
    this.cachedToken = null;
    this.cachedPid = null;
    this.cachedProtocol = 'http';
  }

  isPidAlive(pid) {
    if (!pid || typeof pid !== 'number') return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM means the process exists even if owned by another context
      return err && err.code === 'EPERM';
    }
  }

  /**
   * Read live Antigravity daemon discovery JSON files (e.g. ~/.gemini/antigravity/daemon/hub_<port>.json).
   * Newer Antigravity IDE builds (v2.36+) launch `language_server` without `--csrf_token` in argv
   * and publish PID, ports, and CSRF token in daemon discovery files instead.
   */
  async getDaemonCandidates() {
    const byPid = new Map();

    for (const dir of this.daemonDirs) {
      if (!dir) continue;
      let entries;
      try {
        entries = await fs.promises.readdir(dir);
      } catch (e) {
        continue;
      }

      for (const fileName of entries) {
        if (!fileName.toLowerCase().endsWith('.json')) continue;
        const fullPath = path.join(dir, fileName);
        try {
          const [stat, rawText] = await Promise.all([
            fs.promises.stat(fullPath),
            fs.promises.readFile(fullPath, 'utf8')
          ]);
          const parsed = parseDaemonFileData(JSON.parse(rawText), stat.mtimeMs);
          if (!parsed) continue;
          if (!this.isPidAlive(parsed.pid)) continue;

          const existing = byPid.get(parsed.pid);
          if (!existing || parsed.mtimeMs >= existing.mtimeMs) {
            byPid.set(parsed.pid, parsed);
          }
        } catch (e) {
          // Ignore malformed or concurrently removed daemon files
        }
      }
    }

    return Array.from(byPid.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  /**
   * Query candidate `language_server*` and `agy` processes on Windows, Linux, and macOS
   */
  async getCandidateProcesses() {
    const candidates = [];

    if (process.platform === 'win32') {
      try {
        const { stdout } = await this.execFn(
          'powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \\"Name LIKE \'%language_server%\' OR Name = \'agy.exe\'\\" | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress"'
        );
        if (stdout?.trim()) {
          const parsed = JSON.parse(stdout.trim());
          const list = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of list) {
            if (item && isAntigravityBackendProcess(item.Name, item.CommandLine)) {
              candidates.push({
                pid: Number(item.ProcessId),
                ppid: Number(item.ParentProcessId) || null,
                name: item.Name || '',
                commandLine: item.CommandLine
              });
            }
          }
        }
      } catch (e) {
        // Fallback to wmic (record-block parsed to avoid index misalignment)
        try {
          const { stdout } = await this.execFn(
            'wmic process where "name like \'%language_server%\' or name=\'agy.exe\'" get name,processid,parentprocessid,commandline /format:list'
          );
          const blocks = String(stdout || '').split(/\r?\n\s*\r?\n/);
          for (const block of blocks) {
            const cmdMatch = block.match(/^CommandLine=(.+)$/im);
            const pidMatch = block.match(/^ProcessId=(\d+)\s*$/im);
            const ppidMatch = block.match(/^ParentProcessId=(\d+)\s*$/im);
            const nameMatch = block.match(/^Name=(.+)$/im);
            const cmd = cmdMatch?.[1]?.trim() || '';
            const name = nameMatch?.[1]?.trim() || '';
            if (pidMatch && isAntigravityBackendProcess(name, cmd)) {
              candidates.push({
                pid: parseInt(pidMatch[1], 10),
                ppid: ppidMatch ? parseInt(ppidMatch[1], 10) : null,
                name,
                commandLine: cmd
              });
            }
          }
        } catch (errWmic) {
          console.error('[QuotaService] Error in wmic fallback:', errWmic);
        }
      }
    } else {
      // Linux / macOS: parse `ps` directly in Node.js without fragile grep exit codes
      try {
        const { stdout } = await this.execFn('ps -eo pid=,ppid=,args=');
        const lines = String(stdout || '').split('\n');
        for (const line of lines) {
          const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
          if (match && isAntigravityBackendProcess('', match[3])) {
            candidates.push({
              pid: Number(match[1]),
              ppid: Number(match[2]),
              name: '',
              commandLine: match[3]
            });
          }
        }
      } catch (e) {
        try {
          const { stdout } = await this.execFn('ps aux');
          const lines = String(stdout || '').split('\n').slice(1);
          for (const line of lines) {
            const parts = line.trim().split(/\s+/);
            const cmd = parts.slice(10).join(' ');
            if (parts.length > 10 && !Number.isNaN(Number(parts[1])) && isAntigravityBackendProcess('', cmd)) {
              candidates.push({
                pid: parseInt(parts[1], 10),
                ppid: null,
                name: '',
                commandLine: cmd
              });
            }
          }
        } catch (errPs) {
          console.error('[QuotaService] Error in ps fallback:', errPs);
        }
      }
    }

    return candidates;
  }

  /**
   * Rank candidate processes so the current IDE window's backend comes first,
   * while keeping secondary candidates as fallbacks if the first is unresponsive.
   */
  rankCandidates(candidates, workspacePath = null) {
    const resolvedWorkspace = workspacePath ?? (
      vscode?.workspace?.workspaceFolders?.length
        ? vscode.workspace.workspaceFolders[0].uri.fsPath
        : null
    );

    const ranked = [];
    for (const c of candidates) {
      const csrfToken = c.csrfToken || extractCsrfToken(c.commandLine);
      if (!csrfToken || !c.pid) continue;

      let score = 0;
      if (resolvedWorkspace && matchesWorkspace(c.commandLine, resolvedWorkspace)) {
        score += 100;
      }
      if (c.ppid && (c.ppid === process.pid || c.ppid === process.ppid)) {
        score += 50;
      }
      if ((Array.isArray(c.ports) && c.ports.length > 0) || extractCliPorts(c.commandLine).length > 0) {
        score += 10;
      }

      ranked.push({
        pid: c.pid,
        ppid: c.ppid,
        commandLine: c.commandLine,
        csrfToken,
        ports: Array.isArray(c.ports) ? c.ports : undefined,
        httpPort: c.httpPort || null,
        httpsPort: c.httpsPort || null,
        source: c.source || 'process',
        score
      });
    }

    ranked.sort((a, b) => b.score - a.score);
    return ranked;
  }

  /**
   * Discover ranked candidate process info (retains discoverProcessInfo() for backward compatibility)
   */
  async discoverProcessCandidates() {
    const daemonCandidates = await this.getDaemonCandidates();
    if (daemonCandidates.length > 0) {
      return daemonCandidates;
    }

    const rawCandidates = await this.getCandidateProcesses();
    const ranked = this.rankCandidates(rawCandidates);

    if (ranked.length === 0) {
      throw new QuotaError(
        'PROCESS_NOT_FOUND',
        'Antigravity backend process (agy / language_server) not found.'
      );
    }

    return ranked;
  }

  async discoverProcessInfo() {
    const ranked = await this.discoverProcessCandidates();
    return {
      csrfToken: ranked[0].csrfToken,
      pid: ranked[0].pid,
      commandLine: ranked[0].commandLine
    };
  }

  /**
   * Get TCP listening ports for a specific PID (including explicit CLI flags and direct child PIDs)
   */
  async getListeningPorts(pid, commandLine = '') {
    const ports = extractCliPorts(commandLine);

    if (process.platform === 'win32' && pid) {
      try {
        const psScript = [
          `$c = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${pid}" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId)`,
          `$pids = @(${pid}) + $c`,
          'Get-NetTCPConnection -OwningProcess $pids -State Listen -ErrorAction SilentlyContinue | Select-Object LocalPort | ConvertTo-Json -Compress'
        ].join('; ');
        const { stdout } = await this.execFn(
          `powershell -NoProfile -ExecutionPolicy Bypass -Command "${psScript}"`
        );
        if (stdout && stdout.trim()) {
          const parsed = JSON.parse(stdout.trim());
          const items = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of items) {
            const p = Number(item?.LocalPort);
            if (p > 0 && !ports.includes(p)) {
              ports.push(p);
            }
          }
        }
      } catch (err) {
        // Ignore and fall back if needed
      }
    } else if ((process.platform === 'linux' || process.platform === 'darwin') && pid) {
      let pidList = [pid];
      try {
        const { stdout: childOut } = await this.execFn(`pgrep -P ${pid}`);
        for (const line of String(childOut || '').split('\n')) {
          const cp = parseInt(line.trim(), 10);
          if (cp > 0 && !pidList.includes(cp)) pidList.push(cp);
        }
      } catch (e) {
        // No child processes
      }

      try {
        const { stdout } = await this.execFn(`lsof -a -iTCP -sTCP:LISTEN -p ${pidList.join(',')} -n -P`);
        for (const m of String(stdout || '').matchAll(/:(\d+)\s+\(LISTEN\)/g)) {
          const p = parseInt(m[1], 10);
          if (p > 0 && !ports.includes(p)) ports.push(p);
        }
      } catch (e) {
        try {
          const { stdout } = await this.execFn('ss -tlnp');
          for (const line of String(stdout || '').split('\n')) {
            if (pidList.some(id => line.includes(`pid=${id},`))) {
              const m = line.match(/:(\d+)\s+/);
              const p = m ? parseInt(m[1], 10) : 0;
              if (p > 0 && !ports.includes(p)) ports.push(p);
            }
          }
        } catch (e2) {
          // Ignore fallback failure
        }
      }
    }

    // Only append legacy static ports when neither CLI flags nor OS socket tables yielded ports
    if (ports.length === 0) {
      for (const p of DEFAULT_FALLBACK_PORTS) {
        if (!ports.includes(p)) ports.push(p);
      }
    }

    return ports;
  }

  /**
   * Make Connect RPC request over HTTP or HTTPS (localhost loopback only)
   */
  makeRpcRequest(port, token, rpcPath, bodyObj = {}, options = {}) {
    const protocol = options.protocol || 'http';
    const timeout = options.timeout || this.summaryTimeoutMs;
    const transport = protocol === 'https' ? https : http;

    return new Promise((resolve) => {
      const postData = JSON.stringify(bodyObj);
      const reqOptions = {
        hostname: '127.0.0.1',
        port,
        path: rpcPath,
        method: 'POST',
        timeout,
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token,
          'connect-protocol-version': '1',
          'Content-Length': Buffer.byteLength(postData)
        }
      };

      if (protocol === 'https') {
        // Loopback Language Server uses an ephemeral self-signed certificate on 127.0.0.1
        reqOptions.rejectUnauthorized = false;
      }

      const req = transport.request(reqOptions, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          const status = res.statusCode || 0;
          if (status === 200) {
            try {
              resolve({ success: true, status, data: JSON.parse(data), protocol });
            } catch (e) {
              resolve({
                success: false,
                status,
                raw: data,
                protocol,
                error: 'Invalid JSON response'
              });
            }
            return;
          }

          const isAuthError = status === 401 || status === 403 || /unauthenticated|csrf/i.test(data);
          const isServerError = status >= 500;
          resolve({
            success: false,
            status,
            raw: data,
            protocol,
            isAuthError,
            isServerError,
            error: `HTTP ${status}`
          });
        });
      });

      req.on('error', (err) => {
        resolve({
          success: false,
          protocol,
          error: err.message,
          errorCode: err.code || null,
          isNetworkError: true
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({
          success: false,
          protocol,
          error: 'timeout',
          errorCode: 'ETIMEDOUT',
          isTimeout: true,
          isServerError: true
        });
      });

      req.write(postData);
      req.end();
    });
  }

  /**
   * Probe a single port across HTTP/HTTPS using fast local GetUserStatus (fallback to Summary if 404)
   */
  async probePort(port, token, preferredProtocol = 'http') {
    let sawAuthError = false;
    let sawServerError = false;
    const protocols = preferredProtocol === 'https' ? ['https', 'http'] : ['http', 'https'];

    for (let i = 0; i < protocols.length; i += 1) {
      const protocol = protocols[i];
      const statusRes = await this.makeRpcRequest(
        port,
        token,
        RPC_USER_STATUS_PATH,
        DEFAULT_METADATA_BODY,
        { protocol, timeout: this.probeTimeoutMs }
      );

      if (statusRes.success) {
        return { connected: true, protocol, userStatusRes: statusRes };
      }

      if (statusRes.isAuthError) {
        sawAuthError = true;
      }

      // If endpoint returned 404/405/501 on GetUserStatus, verify with RetrieveUserQuotaSummary
      if (statusRes.status === 404 || statusRes.status === 405 || statusRes.status === 501) {
        const sumRes = await this.makeRpcRequest(
          port,
          token,
          RPC_SUMMARY_PATH,
          {},
          { protocol, timeout: this.probeTimeoutMs }
        );
        if (sumRes.success) {
          return { connected: true, protocol, summaryRes: sumRes };
        }
        if (sumRes.isAuthError) sawAuthError = true;
        if (sumRes.isServerError) sawServerError = true;
      } else if (statusRes.isServerError && !statusRes.isTimeout) {
        sawServerError = true;
      }

      // Only try the alternate protocol if the first failed due to socket reset/parse mismatch or 400
      const shouldTryAlternate =
        i === 0 &&
        (statusRes.isNetworkError || statusRes.status === 400 || statusRes.isTimeout);
      if (!shouldTryAlternate) {
        break;
      }
    }

    return { connected: false, sawAuthError, sawServerError };
  }

  /**
   * Probe a list of candidate backends and cache the first working connection
   */
  async _probeCandidates(candidates) {
    let sawAuthError = false;
    let sawServerError = false;

    for (const candidate of candidates) {
      const ports = (Array.isArray(candidate.ports) && candidate.ports.length > 0)
        ? candidate.ports
        : await this.getListeningPorts(candidate.pid, candidate.commandLine);

      for (const port of ports) {
        const preferredProtocol =
          candidate.httpsPort && port === candidate.httpsPort && port !== candidate.httpPort
            ? 'https'
            : 'http';
        const probe = await this.probePort(port, candidate.csrfToken, preferredProtocol);
        if (probe.connected) {
          this.cachedPort = port;
          this.cachedToken = candidate.csrfToken;
          this.cachedPid = candidate.pid;
          this.cachedProtocol = probe.protocol;
          return {
            connected: true,
            connection: {
              port,
              token: candidate.csrfToken,
              protocol: probe.protocol,
              userStatusRes: probe.userStatusRes || null,
              summaryRes: probe.summaryRes || null
            }
          };
        }
        if (probe.sawAuthError) sawAuthError = true;
        if (probe.sawServerError) sawServerError = true;
      }
    }

    return { connected: false, sawAuthError, sawServerError };
  }

  /**
   * Ensure we have a valid local RPC connection AND fetch GetUserStatus in a single step
   */
  async ensureConnectionAndStatus() {
    // 1. Reuse cached connection if available
    if (this.cachedPort && this.cachedToken) {
      const cachedStatus = await this.makeRpcRequest(
        this.cachedPort,
        this.cachedToken,
        RPC_USER_STATUS_PATH,
        DEFAULT_METADATA_BODY,
        { protocol: this.cachedProtocol, timeout: this.statusTimeoutMs }
      );

      if (cachedStatus.success) {
        return {
          port: this.cachedPort,
          token: this.cachedToken,
          protocol: this.cachedProtocol,
          userStatusRes: cachedStatus
        };
      }

      // Keep cached port if PID is still alive and failure was upstream/timeout rather than local socket/auth
      const localDead =
        cachedStatus.isNetworkError ||
        cachedStatus.isAuthError ||
        (this.cachedPid && !this.isPidAlive(this.cachedPid));

      if (!localDead) {
        return {
          port: this.cachedPort,
          token: this.cachedToken,
          protocol: this.cachedProtocol,
          userStatusRes: cachedStatus
        };
      }

      this.invalidateCache();
    }

    // 2. Full process + port discovery across ranked candidates (daemon JSON first, then CLI scan)
    const candidates = await this.discoverProcessCandidates();
    const firstPass = await this._probeCandidates(candidates);
    if (firstPass.connected) {
      return firstPass.connection;
    }

    let { sawAuthError, sawServerError } = firstPass;

    // If daemon files existed (e.g. recycled PID) but none connected, fall back to CLI process scan
    if (candidates.length > 0 && candidates.every(c => c.source === 'daemon')) {
      const rawProcessCandidates = await this.getCandidateProcesses();
      const rankedProcessCandidates = this.rankCandidates(rawProcessCandidates);
      if (rankedProcessCandidates.length > 0) {
        const secondPass = await this._probeCandidates(rankedProcessCandidates);
        if (secondPass.connected) {
          return secondPass.connection;
        }
        if (secondPass.sawAuthError) sawAuthError = true;
        if (secondPass.sawServerError) sawServerError = true;
      }
    }

    if (sawAuthError) {
      throw new QuotaError(
        'AUTH_FAILED',
        'CSRF authentication rejected by local Antigravity server.'
      );
    }

    if (sawServerError) {
      throw new QuotaError(
        'UPSTREAM_UNAVAILABLE',
        'Antigravity quota backend is temporarily unavailable (5xx / timeout).'
      );
    }

    throw new QuotaError(
      'LOCAL_PORT_UNREACHABLE',
      'Could not connect to active Antigravity RPC port.'
    );
  }

  /**
   * Backward-compatible connect() method
   */
  async connect() {
    const conn = await this.ensureConnectionAndStatus();
    return { port: conn.port, token: conn.token, protocol: conn.protocol };
  }

  /**
   * Fetch complete quota snapshot (Quota Summary + UserStatus + automatic fallback)
   * Deduplicates concurrent in-flight requests.
   */
  async fetchQuotaSnapshot() {
    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }

    this.inFlightPromise = this._doFetchQuotaSnapshot().finally(() => {
      this.inFlightPromise = null;
    });

    return this.inFlightPromise;
  }

  async _doFetchQuotaSnapshot() {
    const conn = await this.ensureConnectionAndStatus();
    const userStatus = conn.userStatusRes?.success
      ? normalizeUserStatus(conn.userStatusRes.data)
      : null;

    // Fetch primary cloud-backed quota summary (1x per cycle, 8s timeout)
    const summaryRes = conn.summaryRes || await this.makeRpcRequest(
      conn.port,
      conn.token,
      RPC_SUMMARY_PATH,
      {},
      { protocol: conn.protocol, timeout: this.summaryTimeoutMs }
    );

    // If local socket died right between GetUserStatus and RetrieveUserQuotaSummary, invalidate for next poll
    if (summaryRes.isNetworkError || summaryRes.isAuthError) {
      this.invalidateCache();
    }

    const primaryQuota = summaryRes.success ? normalizeQuotaSummary(summaryRes.data) : null;
    if (primaryQuota) {
      return {
        quotaData: primaryQuota,
        userStatus
      };
    }

    // Fallback: extract cached model quotas from GetUserStatus when cloud summary fails or is empty
    const fallbackQuota = conn.userStatusRes?.success
      ? buildQuotaFromUserStatus(conn.userStatusRes.data)
      : null;

    if (fallbackQuota) {
      return {
        quotaData: {
          ...fallbackQuota,
          fallbackReason: summaryRes.success
            ? 'Empty primary quota summary'
            : (summaryRes.error || `HTTP ${summaryRes.status}`)
        },
        userStatus
      };
    }

    if (!summaryRes.success) {
      throw new QuotaError(
        summaryRes.isServerError ? 'UPSTREAM_UNAVAILABLE' : 'RPC_FAILED',
        `Quota service temporarily unavailable (${summaryRes.error || `HTTP ${summaryRes.status}`}).`
      );
    }

    throw new QuotaError(
      'EMPTY_QUOTA_DATA',
      'Connected to Antigravity server, but no model quota data is available yet.'
    );
  }

  /**
   * Backward-compatible methods
   */
  async fetchQuotaSummary() {
    const { quotaData } = await this.fetchQuotaSnapshot();
    return quotaData;
  }

  async fetchUserStatus() {
    try {
      const conn = await this.ensureConnectionAndStatus();
      if (conn.userStatusRes?.success) {
        return normalizeUserStatus(conn.userStatusRes.data);
      }
    } catch (err) {
      console.error('[QuotaService] Error fetching user status:', err);
    }
    return null;
  }
}

module.exports = {
  QuotaService,
  QuotaError,
  extractCsrfToken,
  extractCliPorts,
  matchesWorkspace,
  isAntigravityBackendProcess,
  parseDaemonFileData,
  normalizeQuotaSummary,
  normalizeUserStatus,
  buildQuotaFromUserStatus
};
