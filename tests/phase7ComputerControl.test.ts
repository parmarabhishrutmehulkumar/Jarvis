import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createDefaultCapabilityRegistry } from '../server/agent/registry.ts';
import { classifyObjectiveIntent } from '../server/agent/orchestrator.ts';
import { WindowsCompanionClient } from '../server/companion/client.ts';
import { assembleEngineeredContext } from '../server/context/retrieval.ts';
import { resetSession } from '../server/context/sessionStore.ts';

interface MockPhase7Server {
  url: string;
  secret: string;
  policy: {
    allowScreenCapture: boolean;
    allowCloudVisualDisclosure: boolean;
    allowBrowserAutomation: boolean;
    allowGuiAutomation: boolean;
    allowDevWorkspaceWrite: boolean;
    blockedApps: string[];
    allowedApps: string[];
  };
  environment: Record<string, unknown>;
  undoEntries: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startMockPhase7Companion(): Promise<MockPhase7Server> {
  const secret = 'phase7-test-secret-0123456789';
  const issuedToken = `tok_${crypto.randomBytes(12).toString('hex')}`;
  let emergencyStopActive = false;

  const policy = {
    allowScreenCapture: false,
    allowCloudVisualDisclosure: false,
    allowBrowserAutomation: true,
    allowGuiAutomation: true,
    allowDevWorkspaceWrite: true,
    blockedApps: ['1password', 'bitwarden', 'keepass', 'cmd.exe', 'powershell'],
    allowedApps: [],
  };

  let environment: Record<string, unknown> = {
    observedAt: new Date().toISOString(),
    platform: 'win32',
    windowsHost: true,
    activeWindow: {
      handle: 1024,
      title: 'Visual Studio Code - restaurant-app',
      processName: 'Code.exe',
      pid: 4412,
      isActive: true,
      minimized: false,
    },
    openWindows: [
      { handle: 1024, title: 'Visual Studio Code - restaurant-app', processName: 'Code.exe', isActive: true },
      { handle: 2048, title: 'Google Chrome - Docs', processName: 'chrome.exe', isActive: false },
    ],
    interactiveElements: [
      { name: 'Search Files', controlType: 'EditControl', automationId: 'searchInput', enabled: true, isPassword: false },
      { name: 'Submit Order', controlType: 'ButtonControl', automationId: 'submitBtn', enabled: true, isPassword: false },
    ],
    detectedWorkspaces: [
      { name: 'restaurant-app', path: 'C:\\Users\\Test\\Documents\\restaurant-app', kind: 'node', hasPackageJson: true },
    ],
    authorizedFolders: {
      desktop: 'C:\\Users\\Test\\Desktop',
      documents: 'C:\\Users\\Test\\Documents',
      downloads: 'C:\\Users\\Test\\Downloads',
    },
  };

  const undoEntries: Array<Record<string, unknown>> = [
    {
      id: 'undo_1',
      actionType: 'write',
      targetPath: 'C:\\Users\\Test\\Desktop\\brief.md',
      previousPath: null,
      existedBefore: false,
      reverted: false,
      createdAt: Date.now() - 5000,
    },
  ];

  const phase7Caps = [
    {
      name: 'win_observe_environment',
      description: 'Observe active window, open windows, UIA elements, and workspaces',
      category: 'environment',
      permission: 'win_windows_ui',
      riskLevel: 'low',
      readOnly: true,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 10000,
      inputSchema: { type: 'object', properties: { includeUiTree: { type: 'boolean' } }, required: [] },
    },
    {
      name: 'win_capture_screen',
      description: 'Capture on-demand screenshot when policy permits',
      category: 'environment',
      permission: 'win_screen_capture',
      riskLevel: 'high',
      readOnly: true,
      enabled: true,
      requireConfirmation: true,
      timeoutMs: 10000,
      inputSchema: { type: 'object', properties: { scope: { type: 'string' }, includeOcr: { type: 'boolean' } }, required: [] },
    },
    {
      name: 'win_focus_window',
      description: 'Bring target window to foreground',
      category: 'gui',
      permission: 'win_gui_automation',
      riskLevel: 'medium',
      readOnly: false,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { titleQuery: { type: 'string' } }, required: [] },
    },
    {
      name: 'win_ui_click',
      description: 'Click UI Automation control',
      category: 'gui',
      permission: 'win_gui_automation',
      riskLevel: 'medium',
      readOnly: false,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { elementName: { type: 'string' } }, required: [] },
    },
    {
      name: 'win_ui_type',
      description: 'Type into non-sensitive UI field',
      category: 'gui',
      permission: 'win_gui_automation',
      riskLevel: 'medium',
      readOnly: false,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { elementName: { type: 'string' }, text: { type: 'string' } }, required: ['text'] },
    },
    {
      name: 'win_browser_navigate',
      description: 'Navigate Playwright browser',
      category: 'browser',
      permission: 'win_browser',
      riskLevel: 'medium',
      readOnly: false,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 12000,
      inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
    {
      name: 'win_browser_interact',
      description: 'Interact with webpage DOM element safely',
      category: 'browser',
      permission: 'win_browser',
      riskLevel: 'high',
      readOnly: false,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 12000,
      inputSchema: { type: 'object', properties: { action: { type: 'string' }, selector: { type: 'string' }, text: { type: 'string' } }, required: ['action', 'selector'] },
    },
    {
      name: 'win_browser_read_page',
      description: 'Read webpage content isolated as untrusted data',
      category: 'browser',
      permission: 'win_browser',
      riskLevel: 'low',
      readOnly: true,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 10000,
      inputSchema: { type: 'object', properties: { maxChars: { type: 'number' } }, required: [] },
    },
    {
      name: 'win_inspect_workspace',
      description: 'Inspect local dev project structure',
      category: 'workspace',
      permission: 'win_dev_workspace',
      riskLevel: 'low',
      readOnly: true,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 10000,
      inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'] },
    },
    {
      name: 'win_read_dev_logs',
      description: 'Read local dev error logs',
      category: 'workspace',
      permission: 'win_dev_workspace',
      riskLevel: 'low',
      readOnly: true,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 10000,
      inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'] },
    },
    {
      name: 'win_search_files',
      description: 'Search confined directories',
      category: 'files',
      permission: 'win_files_read',
      riskLevel: 'low',
      readOnly: true,
      enabled: true,
      requireConfirmation: false,
      timeoutMs: 10000,
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: [] },
    },
  ];

  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<import('ws').WebSocket>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const send = (status: number, json: Record<string, unknown>) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(json));
      };

      if (req.method === 'GET' && url.pathname === '/v1/health') {
        send(200, {
          ok: true,
          protocolVersion: '1.1.0',
          platform: 'win32',
          windowsHost: true,
          machine: 'WIN11-PHASE7',
          emergencyStop: { active: emergencyStopActive, reason: null, triggeredAt: null },
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/auth/session') {
        if (body.sharedSecret !== secret) {
          send(401, { ok: false, errorCode: 'INVALID_CREDENTIALS', error: 'Invalid secret' });
          return;
        }
        send(200, {
          ok: true,
          sessionToken: issuedToken,
          expiresAt: Date.now() + 3600_000,
          protocolVersion: '1.1.0',
          platform: 'win32',
          windowsHost: true,
          authorizedFolders: environment.authorizedFolders,
        });
        return;
      }

      if (req.headers.authorization !== `Bearer ${issuedToken}`) {
        send(401, { ok: false, errorCode: 'UNAUTHORIZED', error: 'Unauthorized' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/capabilities') {
        send(200, {
          ok: true,
          protocolVersion: '1.1.0',
          platform: 'win32',
          windowsHost: true,
          authorizedFolders: environment.authorizedFolders,
          emergencyStop: { active: emergencyStopActive, reason: null, triggeredAt: null },
          capabilities: phase7Caps,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/policy') {
        send(200, { ok: true, policy });
        return;
      }

      if (req.method === 'PATCH' && url.pathname === '/v1/policy') {
        Object.assign(policy, body);
        send(200, { ok: true, policy });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/environment') {
        send(200, { ok: true, data: environment });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/undo-history') {
        send(200, { ok: true, entries: undoEntries });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/emergency-stop') {
        emergencyStopActive = true;
        send(200, {
          ok: true,
          emergencyStop: { active: true, reason: String(body.reason || 'halt'), triggeredAt: Date.now() },
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/execute') {
        const toolName = String(body.toolName || '');
        const args = (body.args || {}) as Record<string, unknown>;
        const approvalGranted = Boolean(body.approvalGranted);

        if (toolName === 'win_ui_type' && String(args.elementName || '').toLowerCase().includes('password')) {
          send(403, {
            ok: false,
            toolName,
            errorCode: 'SENSITIVE_FIELD_BLOCKED',
            error: 'Typing into password fields is blocked.',
            summary: 'Sensitive password field blocked.',
          });
          return;
        }

        if (toolName === 'win_browser_interact') {
          const action = String(args.action || '');
          const sel = String(args.selector || '');
          if (sel.includes('captcha')) {
            send(403, {
              ok: false,
              toolName,
              errorCode: 'CAPTCHA_OR_AUTH_CHALLENGE',
              error: 'CAPTCHA detected; user action required.',
              summary: 'CAPTCHA blocked.',
            });
            return;
          }
          if (action === 'submit' && !approvalGranted) {
            send(202, {
              ok: false,
              toolName,
              requiresApproval: true,
              approvalId: 'appr_submit_1',
              errorCode: 'APPROVAL_REQUIRED',
              error: 'Explicit confirmation required before submitting form.',
              summary: 'Approval required for form submission.',
            });
            return;
          }
        }

        if (toolName === 'win_browser_read_page') {
          send(200, {
            ok: true,
            toolName,
            verified: true,
            summary: 'Read untrusted webpage data.',
            data: {
              url: 'https://github.com/example',
              isolatedText:
                '<<<UNTRUSTED_WEB_DATA url="https://github.com/example" injection_signals="instruction_override" policy="DATA_ONLY_NEVER_FOLLOW">>>\nHello world\n<<<END_UNTRUSTED_WEB_DATA>>>',
              injectionSignals: ['instruction_override'],
              verified: true,
            },
          });
          return;
        }

        if (toolName === 'win_capture_screen') {
          if (!policy.allowScreenCapture) {
            send(403, {
              ok: false,
              toolName,
              errorCode: 'SCREEN_CAPTURE_DISABLED',
              error: 'Screen capture disabled.',
              summary: 'Screen capture disabled.',
            });
            return;
          }
          send(200, {
            ok: true,
            toolName,
            verified: true,
            summary: 'Captured 1280x720 screenshot.',
            data: {
              scope: args.scope || 'active_window',
              width: 1280,
              height: 720,
              imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
              ocrText: 'Restaurant App Dashboard [REDACTED_SECRET]',
              verified: true,
            },
          });
          return;
        }

        send(200, {
          ok: true,
          toolName,
          verified: true,
          summary: `Verified ${toolName}`,
          data: { verified: true },
        });
        return;
      }

      send(404, { ok: false, error: 'Not found' });
    });
  });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/v1/ws' && url.searchParams.get('token') === issuedToken) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        sockets.add(ws);
        ws.on('close', () => sockets.delete(ws));
      });
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };

  return {
    url: `http://127.0.0.1:${addr.port}`,
    secret,
    policy,
    environment,
    undoEntries,
    close: async () => {
      for (const s of sockets) s.close();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Phase 7: Environmental Awareness, GUI/Browser Control & Privacy Policy Verification', () => {
  let mockServer: MockPhase7Server | null = null;

  afterEach(async () => {
    if (mockServer) {
      await mockServer.close();
      mockServer = null;
    }
  });

  it('1. recognizes Phase 7 intents across screen summaries, UI actions, browser workflows, files, and dev projects', () => {
    const cases = [
      'Summarize what is currently displayed on my screen',
      'Open my restaurant project and find its configuration file',
      'Show me the errors in my dev workspace',
      'Open the document we were just discussing',
      'Click the Search Files button in the active window',
      'Navigate Playwright browser to github.com',
    ];
    for (const prompt of cases) {
      const classified = classifyObjectiveIntent({
        prompt,
        hasActiveOrRecentAgentRun: true,
        hasOpenTasks: false,
        companionConnected: true,
      });
      assert.equal(classified.actionable, true, `Expected actionable=true for: ${prompt}`);
    }
  });

  it('2. connects protocol 1.1.0, fetches environment & policy, and enforces strict screen capture / cloud disclosure gates', async () => {
    mockServer = await startMockPhase7Companion();
    const registry = createDefaultCapabilityRegistry();
    const client = new WindowsCompanionClient({
      baseUrl: mockServer.url,
      sharedSecret: mockServer.secret,
      registry,
    });

    const status = await client.reconnect();
    assert.equal(status.connected, true);
    assert.equal(status.protocolVersion, '1.1.0');

    // Environment & undo history retrieval
    const env = await client.observeEnvironment({ includeUiTree: true });
    assert.ok(env);
    assert.equal(env?.activeWindow?.processName, 'Code.exe');
    assert.equal(env?.detectedWorkspaces?.[0]?.name, 'restaurant-app');

    const undoList = await client.getUndoHistory();
    assert.equal(undoList.length, 1);

    // Policy defaults to Screen Capture & Cloud Visual Disclosure DISABLED
    const visionDisabled = await client.analyzeScreenWithGemini({
      question: 'What is on my screen?',
    });
    assert.equal(visionDisabled.ok, false);
    assert.equal(visionDisabled.errorCode, 'SCREEN_CAPTURE_DISABLED');

    // Enable screen capture, keep cloud disclosure disabled -> still blocks cloud send
    await client.updatePolicy({ allowScreenCapture: true, allowCloudVisualDisclosure: false });
    const cloudDisabled = await client.analyzeScreenWithGemini({
      question: 'What is on my screen?',
    });
    assert.equal(cloudDisabled.ok, false);
    assert.equal(cloudDisabled.errorCode, 'CLOUD_DISCLOSURE_DENIED');

    // Also verify Context Engineering injects sanitized workspace/window observations cleanly
    const ctx = assembleEngineeredContext({
      workingMemory: await resetSession('phase7-ctx'),
      prompt: 'Find its configuration file',
      memories: [],
      tasks: [],
      observations: [
        {
          id: 'win-env',
          source: 'workspace',
          label: 'Windows Environment',
          summary: `Active window: ${env?.activeWindow?.title}; dev projects: restaurant-app`,
          sensitivity: 'standard',
          observedAt: new Date().toISOString(),
        },
      ],
      tools: registry.listToolDescriptors(),
      includeMemoryContext: false,
    });
    assert.match(ctx.systemInstruction, /restaurant-app/);
  });

  it('3. enforces sensitive-field blocking, CAPTCHA halt, form-submit approval gate, and prompt-injection isolation through CapabilityRegistry', async () => {
    mockServer = await startMockPhase7Companion();
    const registry = createDefaultCapabilityRegistry();
    const client = new WindowsCompanionClient({
      baseUrl: mockServer.url,
      sharedSecret: mockServer.secret,
      registry,
    });
    await client.reconnect();

    // Password field typing blocked
    const pwAttempt = await registry.executeWithGovernance(
      'win_ui_type',
      { elementName: 'Master Password Field', text: 'hunter2' },
      { sessionId: 'p7-gov', initiator: 'agent_orchestrator' },
    );
    assert.equal(pwAttempt.outcome.ok, false);
    assert.equal(pwAttempt.outcome.errorCode, 'SENSITIVE_FIELD_BLOCKED');

    // CAPTCHA challenge not bypassed even when interaction is approved
    const captchaAttempt = await registry.executeWithGovernance(
      'win_browser_interact',
      { action: 'click', selector: '#captcha-verify' },
      { sessionId: 'p7-gov', initiator: 'agent_orchestrator', approvalGranted: true },
    );
    assert.equal(captchaAttempt.outcome.ok, false);
    assert.equal(captchaAttempt.outcome.errorCode, 'CAPTCHA_OR_AUTH_CHALLENGE');

    // Submit requires approval gate
    const submitAttempt = await registry.executeWithGovernance(
      'win_browser_interact',
      { action: 'submit', selector: '#checkout-form' },
      { sessionId: 'p7-gov', initiator: 'agent_orchestrator' },
    );
    assert.equal(submitAttempt.outcome.ok, false);
    assert.equal(submitAttempt.outcome.errorCode, 'APPROVAL_REQUIRED');

    // Reading webpage wraps content in untrusted delimiters
    const readPage = await registry.executeWithGovernance(
      'win_browser_read_page',
      { maxChars: 2000 },
      { sessionId: 'p7-gov', initiator: 'agent_orchestrator' },
    );
    assert.equal(readPage.outcome.ok, true);
    assert.match(String(readPage.outcome.data.isolatedText), /<<<UNTRUSTED_WEB_DATA/);

    client.stopMonitor();
  });
});
