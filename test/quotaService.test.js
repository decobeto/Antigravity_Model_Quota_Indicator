const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  QuotaService,
  QuotaError,
  extractCsrfToken,
  extractCliPorts,
  matchesWorkspace,
  isAntigravityBackendProcess,
  parseDaemonFileData,
  buildQuotaFromUserStatus
} = require('../src/quotaService');

const {
  QuotaStatusBar,
  selectMostRestrictiveBucket
} = require('../src/statusBar');

function createMockVscode(configOverrides = {}) {
  class MockMarkdownString {
    constructor() {
      this.value = '';
      this.isTrusted = false;
      this.supportThemeIcons = false;
    }
    appendMarkdown(str) {
      this.value += str;
    }
  }

  const item = {
    text: '',
    tooltip: null,
    command: null,
    visible: false,
    show() { this.visible = true; },
    hide() { this.visible = false; },
    dispose() { this.visible = false; }
  };

  return {
    item,
    api: {
      StatusBarAlignment: { Right: 2 },
      MarkdownString: MockMarkdownString,
      window: {
        createStatusBarItem: () => item
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => (key in configOverrides ? configOverrides[key] : def)
        })
      }
    }
  };
}

function startMockRpcServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise(r => server.close(r))
      });
    });
  });
}

test('CLI flag parsers handle both agy.exe (= syntax) and legacy language_server (space syntax)', () => {
  const agyCmd = 'C:\\Users\\Pichau\\.gemini\\bin\\agy.exe --hub --hub-port=52038 --app_data_dir=antigravity --csrf_token=dcc3a927-1519-49f7-ba41-ce2c500b72c2 --add-dir=c:\\Users\\Pichau\\Documents\\antigravity\\quirky-bardeen';
  const legacyCmd = 'C:\\Program Files\\Antigravity\\language_server_windows_x64.exe --csrf_token 99aa11bb-22cc-33dd-44ee-55ff66778899 --extension_server_port 56346 --workspace_id file_c_3A_Users_Pichau_Documents_antigravity_quirky-bardeen';

  assert.equal(extractCsrfToken(agyCmd), 'dcc3a927-1519-49f7-ba41-ce2c500b72c2');
  assert.equal(extractCsrfToken(legacyCmd), '99aa11bb-22cc-33dd-44ee-55ff66778899');

  assert.deepEqual(extractCliPorts(agyCmd), [52038]);
  assert.deepEqual(extractCliPorts(legacyCmd), [56346]);

  assert.equal(isAntigravityBackendProcess('agy.exe', agyCmd), true);
  assert.equal(isAntigravityBackendProcess('language_server_windows_x64.exe', legacyCmd), true);
  assert.equal(isAntigravityBackendProcess('chrome.exe', 'chrome.exe --type=renderer'), false);

  assert.equal(matchesWorkspace(agyCmd, 'C:\\Users\\Pichau\\Documents\\antigravity\\quirky-bardeen'), true);
  assert.equal(matchesWorkspace(agyCmd, 'C:\\Users\\Pichau\\Projects\\other'), false);
  assert.equal(matchesWorkspace(legacyCmd, 'C:\\Users\\Pichau\\Documents\\antigravity\\quirky-bardeen'), true);
  assert.equal(
    matchesWorkspace(
      'language_server.exe --csrf_token aaaaaaaa-1111 --workspace_id file_c_3A_Users_Pichau_Projects_cnc_machine',
      'C:\\Users\\Pichau\\Projects\\cnc_machine'
    ),
    true
  );
});

test('rankCandidates prioritizes workspace match over unrelated Antigravity instances', () => {
  const svc = new QuotaService();
  const candidates = [
    {
      pid: 1001,
      ppid: 500,
      commandLine: 'language_server_windows_x64.exe --csrf_token 11111111-1111-1111-1111-111111111111 --workspace_id file_c_3A_other'
    },
    {
      pid: 2002,
      ppid: 600,
      commandLine: 'agy.exe --hub --hub-port=52038 --csrf_token=22222222-2222-2222-2222-222222222222 --add-dir="C:\\Work\\my-app"'
    }
  ];

  const ranked = svc.rankCandidates(candidates, 'C:\\Work\\my-app');
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].pid, 2002);
  assert.equal(ranked[0].csrfToken, '22222222-2222-2222-2222-222222222222');
});

test('buildQuotaFromUserStatus extracts Gemini and Claude/GPT buckets cleanly', () => {
  const futureIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const rawStatus = {
    userStatus: {
      email: 'dev@example.com',
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Argon (High)',
            quotaInfo: { remainingFraction: 0.64, resetTime: futureIso }
          },
          {
            label: 'Gemini Flash',
            quotaInfo: { remainingFraction: 0.95, resetTime: futureIso }
          },
          {
            label: 'Claude Sonnet 4.5',
            quotaInfo: { remainingFraction: 0.8, resetTime: futureIso }
          }
        ]
      }
    }
  };

  const fallback = buildQuotaFromUserStatus(rawStatus);
  assert.ok(fallback);
  assert.equal(fallback.source, 'userStatusFallback');
  assert.equal(fallback.groups.length, 2);
  assert.equal(fallback.groups[0].displayName, 'Gemini Models');
  assert.equal(fallback.groups[0].buckets.length, 2);
  assert.equal(fallback.groups[1].displayName, 'Claude / GPT Models');

  const restrictiveGemini = selectMostRestrictiveBucket(fallback.groups[0].buckets);
  assert.equal(restrictiveGemini.pct, 64);
});

test('fetchQuotaSnapshot falls back to GetUserStatus on HTTP 503 without invalidating cached port', async () => {
  const token = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  let summaryMode = 'ok';
  let summaryCalls = 0;
  let statusCalls = 0;

  const mockServer = await startMockRpcServer((req, res) => {
    if (req.headers['x-codeium-csrf-token'] !== token) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated', message: 'missing CSRF token' }));
      return;
    }

    if (req.url.endsWith('/GetUserStatus')) {
      statusCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        userStatus: {
          email: 'user@antigravity.dev',
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini Pro',
                quotaInfo: { remainingFraction: 0.73, resetTime: '2026-11-04T02:00:00Z' }
              }
            ]
          }
        }
      }));
      return;
    }

    if (req.url.endsWith('/RetrieveUserQuotaSummary')) {
      summaryCalls += 1;
      if (summaryMode === '503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unavailable', message: 'upstream cloudcode 503' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [{ displayName: '5-Hour Limit', window: '5h', remainingFraction: 0.91 }]
          }
        ]
      }));
    }
  });

  try {
    const svc = new QuotaService();
    svc.discoverProcessCandidates = async () => [{
      pid: process.pid,
      csrfToken: token,
      commandLine: `agy.exe --hub --hub-port=${mockServer.port} --csrf_token=${token}`
    }];
    svc.getListeningPorts = async () => [mockServer.port];

    // 1st poll: primary summary succeeds (only 1 status call + 1 summary call!)
    const snap1 = await svc.fetchQuotaSnapshot();
    assert.equal(snap1.quotaData.source, 'summary');
    assert.equal(snap1.userStatus.email, 'user@antigravity.dev');
    assert.equal(statusCalls, 1);
    assert.equal(summaryCalls, 1);
    assert.equal(svc.cachedPort, mockServer.port);

    // 2nd poll: simulate afternoon HTTP 503 on RetrieveUserQuotaSummary
    summaryMode = '503';
    const snap2 = await svc.fetchQuotaSnapshot();
    assert.equal(snap2.quotaData.source, 'userStatusFallback');
    assert.equal(snap2.quotaData.groups[0].buckets[0].remainingFraction, 0.73);
    // Crucial: cachedPort was NOT discarded during upstream 503!
    assert.equal(svc.cachedPort, mockServer.port);
    assert.equal(statusCalls, 2);
    assert.equal(summaryCalls, 2);
  } finally {
    await mockServer.close();
  }
});

test('fetchQuotaSnapshot deduplicates concurrent in-flight requests', async () => {
  const token = '12345678-1234-1234-1234-1234567890ab';
  let summaryCalls = 0;

  const mockServer = await startMockRpcServer((req, res) => {
    if (req.url.endsWith('/GetUserStatus')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ userStatus: { email: 'a@b.com' } }));
      return;
    }
    summaryCalls += 1;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        groups: [{ displayName: 'Gemini Models', buckets: [{ displayName: '5h', window: '5h', remainingFraction: 0.5 }] }]
      }));
    }, 40);
  });

  try {
    const svc = new QuotaService();
    svc.cachedPort = mockServer.port;
    svc.cachedToken = token;
    svc.cachedPid = process.pid;

    const [r1, r2, r3] = await Promise.all([
      svc.fetchQuotaSnapshot(),
      svc.fetchQuotaSnapshot(),
      svc.fetchQuotaSnapshot()
    ]);

    assert.equal(summaryCalls, 1);
    assert.equal(r1.quotaData.groups[0].buckets[0].remainingFraction, 0.5);
    assert.deepEqual(r1, r2);
    assert.deepEqual(r2, r3);
  } finally {
    await mockServer.close();
  }
});

test('QuotaStatusBar preserves stale quota display on transient errors and formats invalid dates safely', () => {
  const { item, api } = createMockVscode();
  const bar = new QuotaStatusBar(api);

  // Zero/invalid timestamps do not produce NaNm or bogus Ready!
  assert.equal(bar.formatTimeRemaining('0001-01-01T00:00:00Z'), '');
  assert.equal(bar.formatTimeRemaining('invalid-date'), '');

  bar.update(
    {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { displayName: '5-Hour', window: '5h', remainingFraction: 0.88 },
            { displayName: 'Weekly', window: 'weekly', remainingFraction: 0.42 }
          ]
        }
      ]
    },
    { email: 'test@example.com' }
  );

  // Picks restrictive 42% weekly bucket
  assert.match(item.text, /Gemini: 42%/);

  // Mark stale on transient error: keeps 42% visible with history icon + tooltip warning
  bar.markStale('Quota service temporarily unavailable (HTTP 503)');
  assert.match(item.text, /^\$\(history\).*Gemini: 42%/);
  assert.match(item.tooltip.value, /Temporary refresh issue/);
  assert.match(item.tooltip.value, /HTTP 503/);

  // Persistent offline error transitions cleanly
  bar.showError('Process not found', 'PROCESS_NOT_FOUND');
  assert.equal(item.text, '$(error) Quota: Offline');
});

test('getCandidateProcesses handles wmic fallback safely even when some entries lack CommandLine', async () => {
  const wmicSample = [
    'CommandLine=',
    'Name=language_server_helper.exe',
    'ParentProcessId=100',
    'ProcessId=111',
    '',
    'CommandLine="C:\\Users\\Pichau\\.gemini\\bin\\agy.exe" --hub --hub-port=61105 --csrf_token=460cae8c-a480-4371-aca0-832447b54f78',
    'Name=agy.exe',
    'ParentProcessId=200',
    'ProcessId=222',
    ''
  ].join('\r\n');

  let callCount = 0;
  const svc = new QuotaService({
    execFn: async (cmd) => {
      callCount += 1;
      if (cmd.startsWith('powershell')) {
        throw new Error('PowerShell restricted');
      }
      return { stdout: wmicSample };
    }
  });

  if (process.platform === 'win32') {
    const found = await svc.getCandidateProcesses();
    assert.equal(callCount, 2);
    assert.equal(found.length, 1);
    assert.equal(found[0].pid, 222);
    assert.equal(extractCsrfToken(found[0].commandLine), '460cae8c-a480-4371-aca0-832447b54f78');
  }
});

test('ensureConnectionAndStatus invalidates dead cached port on ECONNREFUSED and fails over to secondary candidate', async () => {
  const liveToken = 'ffffffff-1111-2222-3333-444444444444';
  const mockServer = await startMockRpcServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      groups: [{ displayName: 'Gemini Models', buckets: [{ displayName: '5h', window: '5h', remainingFraction: 0.99 }] }],
      userStatus: { email: 'failover@example.com' }
    }));
  });

  try {
    const svc = new QuotaService({ probeTimeoutMs: 500, statusTimeoutMs: 500 });
    // Pre-seed a dead cached port
    svc.cachedPort = 1;
    svc.cachedToken = 'dead-token-0000';
    svc.cachedPid = process.pid;

    // Candidate 1 has an unreachable port; Candidate 2 has the live mockServer port
    svc.discoverProcessCandidates = async () => [
      { pid: 999991, csrfToken: 'dead-token-1111', commandLine: 'agy.exe --hub-port=2' },
      { pid: process.pid, csrfToken: liveToken, commandLine: `agy.exe --hub-port=${mockServer.port}` }
    ];
    svc.getListeningPorts = async (pid) => (pid === 999991 ? [2] : [mockServer.port]);

    const snapshot = await svc.fetchQuotaSnapshot();
    assert.equal(svc.cachedPort, mockServer.port);
    assert.equal(svc.cachedToken, liveToken);
    assert.equal(snapshot.userStatus.email, 'failover@example.com');
  } finally {
    await mockServer.close();
  }
});

test('parseDaemonFileData validates hub discovery JSON payloads cleanly', () => {
  const valid = parseDaemonFileData({
    pid: 30468,
    httpsPort: 63591,
    httpPort: 63592,
    lsVersion: '2.36.0',
    csrfToken: '11111111-2222-3333-4444-555555555555'
  }, 1700000000000);

  assert.ok(valid);
  assert.equal(valid.pid, 30468);
  assert.equal(valid.httpPort, 63592);
  assert.equal(valid.httpsPort, 63591);
  assert.deepEqual(valid.ports, [63592, 63591]);
  assert.equal(valid.csrfToken, '11111111-2222-3333-4444-555555555555');
  assert.equal(valid.source, 'daemon');

  assert.equal(parseDaemonFileData({ pid: 0, csrfToken: '11111111-2222' }), null);
  assert.equal(parseDaemonFileData({ pid: 123, csrfToken: 'short' }), null);
  assert.equal(parseDaemonFileData(null), null);
});

test('fetchQuotaSnapshot discovers modern standalone language_server via daemon JSON without spawning subprocesses', async () => {
  const token = 'aaaaaaaa-1111-2222-3333-444444444444';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-daemon-test-'));
  let execCalls = 0;

  const mockServer = await startMockRpcServer((req, res) => {
    if (req.headers['x-codeium-csrf-token'] !== token) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }

    if (req.url.endsWith('/GetUserStatus')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ userStatus: { email: 'daemon@example.com' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [{ displayName: '5-Hour Limit', window: '5h', remainingFraction: 0.85 }]
        }
      ]
    }));
  });

  try {
    // Stale dead-PID file
    fs.writeFileSync(path.join(tempDir, 'hub_11111.json'), JSON.stringify({
      pid: 99999999,
      httpPort: 11111,
      httpsPort: 11110,
      csrfToken: 'deaddead-0000-0000-0000-000000000000'
    }));

    // Malformed JSON file
    fs.writeFileSync(path.join(tempDir, 'hub_broken.json'), '{not-valid-json');

    // Live daemon file pointing to mockServer
    fs.writeFileSync(path.join(tempDir, `hub_${mockServer.port}.json`), JSON.stringify({
      pid: process.pid,
      httpPort: mockServer.port,
      httpsPort: 0,
      lsVersion: '2.36.0',
      csrfToken: token
    }));

    const svc = new QuotaService({
      daemonDir: tempDir,
      execFn: async () => {
        execCalls += 1;
        throw new Error('Should not spawn shell subprocess when daemon JSON succeeds');
      }
    });

    const snapshot = await svc.fetchQuotaSnapshot();
    assert.equal(execCalls, 0);
    assert.equal(svc.cachedPort, mockServer.port);
    assert.equal(svc.cachedPid, process.pid);
    assert.equal(snapshot.userStatus.email, 'daemon@example.com');
    assert.equal(snapshot.quotaData.groups[0].buckets[0].remainingFraction, 0.85);
  } finally {
    await mockServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('ensureConnectionAndStatus falls back to CLI process scan if daemon JSON ports are unreachable', async () => {
  const cliToken = 'bbbbbbbb-1111-2222-3333-444444444444';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-daemon-fallback-'));

  const mockServer = await startMockRpcServer((req, res) => {
    if (req.headers['x-codeium-csrf-token'] !== cliToken) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      groups: [{ displayName: 'Gemini Models', buckets: [{ displayName: '5h', window: '5h', remainingFraction: 0.77 }] }],
      userStatus: { email: 'cli-fallback@example.com' }
    }));
  });

  try {
    // Recycled-PID daemon file pointing to an unreachable port
    fs.writeFileSync(path.join(tempDir, 'hub_1.json'), JSON.stringify({
      pid: process.pid,
      httpPort: 1,
      httpsPort: 2,
      csrfToken: 'stale000-0000-0000-0000-000000000000'
    }));

    const svc = new QuotaService({
      daemonDir: tempDir,
      probeTimeoutMs: 500,
      statusTimeoutMs: 500
    });
    svc.getCandidateProcesses = async () => [{
      pid: process.pid,
      ppid: null,
      name: 'agy.exe',
      commandLine: `agy.exe --hub --hub-port=${mockServer.port} --csrf_token=${cliToken}`
    }];
    svc.getListeningPorts = async () => [mockServer.port];

    const snapshot = await svc.fetchQuotaSnapshot();
    assert.equal(svc.cachedPort, mockServer.port);
    assert.equal(snapshot.userStatus.email, 'cli-fallback@example.com');
    assert.equal(snapshot.quotaData.groups[0].buckets[0].remainingFraction, 0.77);
  } finally {
    await mockServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
