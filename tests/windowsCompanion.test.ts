import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createDefaultCapabilityRegistry } from '../server/agent/registry.ts';
import { classifyObjectiveIntent, runAgenticObjective } from '../server/agent/orchestrator.ts';
import { WindowsCompanionClient } from '../server/companion/client.ts';
import { executeLiveVoiceToolCalls } from '../server/gemini.ts';
import { deleteAgentRun } from '../server/storage.ts';

interface MockCompanionControl {
  url: string;
  secret: string;
  auditEntries: Array<Record<string, unknown>>;
  permissions: Record<string, { enabled: boolean; requireConfirmation: boolean }>;
  emergencyStopActive: boolean;
  cancelledIds: string[];
  close: () => Promise<void>;
}

async function startMockCompanionServer(): Promise<MockCompanionControl> {
  const secret = 'test-companion-secret-9876543210';
  const issuedToken = `tok_${crypto.randomBytes(16).toString('hex')}`;
  let emergencyStopActive = false;
  const cancelledIds: string[] = [];
  const auditEntries: Array<Record<string, unknown>> = [];
  const permissions: Record<string, { enabled: boolean; requireConfirmation: boolean }> = {
    win_discover_apps: { enabled: true, requireConfirmation: false },
    win_launch_app: { enabled: true, requireConfirmation: false },
    win_list_running_apps: { enabled: true, requireConfirmation: false },
    win_is_app_running: { enabled: true, requireConfirmation: false },
    win_open_website: { enabled: true, requireConfirmation: false },
    win_list_folder: { enabled: true, requireConfirmation: false },
    win_create_folder: { enabled: true, requireConfirmation: false },
    win_open_path: { enabled: true, requireConfirmation: false },
    win_system_metrics: { enabled: true, requireConfirmation: false },
    win_active_window: { enabled: true, requireConfirmation: false },
    win_list_windows: { enabled: true, requireConfirmation: false },
  };

  const capabilitiesMeta = [
    {
      name: 'win_discover_apps',
      description: 'Discover installed Windows apps',
      category: 'windows',
      permission: 'win_apps',
      riskLevel: 'low',
      readOnly: true,
      timeoutMs: 10000,
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: [] },
    },
    {
      name: 'win_launch_app',
      description: 'Launch approved Windows app',
      category: 'windows',
      permission: 'win_apps',
      riskLevel: 'medium',
      readOnly: false,
      timeoutMs: 12000,
      inputSchema: { type: 'object', properties: { appName: { type: 'string', minLength: 1 } }, required: ['appName'] },
    },
    {
      name: 'win_list_running_apps',
      description: 'List running processes',
      category: 'windows',
      permission: 'win_apps',
      riskLevel: 'low',
      readOnly: true,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { limit: { type: 'number' } }, required: [] },
    },
    {
      name: 'win_is_app_running',
      description: 'Check if app is running',
      category: 'windows',
      permission: 'win_apps',
      riskLevel: 'low',
      readOnly: true,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { appName: { type: 'string', minLength: 1 } }, required: ['appName'] },
    },
    {
      name: 'win_open_website',
      description: 'Open approved HTTPS website',
      category: 'windows',
      permission: 'win_browser',
      riskLevel: 'medium',
      readOnly: false,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { url: { type: 'string', minLength: 4 } }, required: ['url'] },
    },
    {
      name: 'win_list_folder',
      description: 'List files in authorized folder',
      category: 'windows',
      permission: 'win_files_read',
      riskLevel: 'low',
      readOnly: true,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: [] },
    },
    {
      name: 'win_create_folder',
      description: 'Create folder in authorized directory',
      category: 'windows',
      permission: 'win_files_write',
      riskLevel: 'medium',
      readOnly: false,
      timeoutMs: 8000,
      inputSchema: {
        type: 'object',
        properties: {
          folderName: { type: 'string', minLength: 1 },
          parentPath: { type: 'string' },
        },
        required: ['folderName'],
      },
    },
    {
      name: 'win_open_path',
      description: 'Open authorized file or folder in Explorer',
      category: 'windows',
      permission: 'win_files_read',
      riskLevel: 'medium',
      readOnly: false,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 1 } }, required: ['path'] },
    },
    {
      name: 'win_system_metrics',
      description: 'Get CPU, RAM, battery, storage metrics',
      category: 'windows',
      permission: 'win_system_metrics',
      riskLevel: 'low',
      readOnly: true,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'win_active_window',
      description: 'Get active foreground window',
      category: 'windows',
      permission: 'win_windows_ui',
      riskLevel: 'low',
      readOnly: true,
      timeoutMs: 6000,
      inputSchema: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'win_list_windows',
      description: 'List visible open windows',
      category: 'windows',
      permission: 'win_windows_ui',
      riskLevel: 'low',
      readOnly: true,
      timeoutMs: 8000,
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: [] },
    },
  ];

  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<import('ws').WebSocket>();

  const broadcast = (payload: Record<string, unknown>) => {
    const raw = JSON.stringify(payload);
    for (const s of sockets) {
      if (s.readyState === s.OPEN) s.send(raw);
    }
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const send = (status: number, json: Record<string, unknown>) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(json));
      };

      if (req.method === 'GET' && url.pathname === '/v1/health') {
        send(200, {
          ok: true,
          protocolVersion: '1.0.0',
          platform: 'win32',
          windowsHost: true,
          machine: 'WIN11-TEST-HOST',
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
          protocolVersion: '1.0.0',
          platform: 'win32',
          windowsHost: true,
          authorizedFolders: {
            desktop: 'C:\\Users\\Test\\Desktop',
            documents: 'C:\\Users\\Test\\Documents',
            downloads: 'C:\\Users\\Test\\Downloads',
          },
        });
        return;
      }

      const auth = req.headers.authorization;
      if (auth !== `Bearer ${issuedToken}`) {
        send(401, { ok: false, errorCode: 'UNAUTHORIZED', error: 'Unauthorized' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/capabilities') {
        send(200, {
          ok: true,
          protocolVersion: '1.0.0',
          platform: 'win32',
          windowsHost: true,
          authorizedFolders: {
            desktop: 'C:\\Users\\Test\\Desktop',
            documents: 'C:\\Users\\Test\\Documents',
            downloads: 'C:\\Users\\Test\\Downloads',
          },
          emergencyStop: { active: emergencyStopActive, reason: null, triggeredAt: null },
          capabilities: capabilitiesMeta.map((c) => ({
            ...c,
            ...permissions[c.name],
          })),
        });
        return;
      }

      if (req.method === 'PATCH' && url.pathname.startsWith('/v1/permissions/')) {
        const toolName = decodeURIComponent(url.pathname.slice('/v1/permissions/'.length));
        if (!permissions[toolName]) {
          send(404, { ok: false, errorCode: 'UNKNOWN_TOOL', error: 'Unknown tool' });
          return;
        }
        if (typeof body.enabled === 'boolean') permissions[toolName].enabled = body.enabled;
        if (typeof body.requireConfirmation === 'boolean') {
          permissions[toolName].requireConfirmation = body.requireConfirmation;
        }
        const perm = { toolName, ...permissions[toolName], updatedAt: Date.now() };
        broadcast({ type: 'permission_updated', ...perm });
        send(200, { ok: true, permission: perm });
        return;
      }

      if (req.method === 'POST' && url.pathname.startsWith('/v1/cancel/')) {
        const reqId = decodeURIComponent(url.pathname.slice('/v1/cancel/'.length));
        cancelledIds.push(reqId);
        send(200, { ok: true, requestId: reqId, cancelled: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/emergency-stop') {
        emergencyStopActive = true;
        const estop = { active: true, reason: String(body.reason || 'Test halt'), triggeredAt: Date.now() };
        broadcast({ type: 'emergency_stop', ...estop });
        send(200, { ok: true, cancelledCount: 0, emergencyStop: estop });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/emergency-stop/reset') {
        emergencyStopActive = false;
        const estop = { active: false, reason: null, triggeredAt: null };
        broadcast({ type: 'emergency_stop_reset', ...estop });
        send(200, { ok: true, emergencyStop: estop });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/audit') {
        send(200, { ok: true, entries: auditEntries });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/execute') {
        const toolName = String(body.toolName || '');
        const args = (body.args || {}) as Record<string, unknown>;
        const requestId = String(body.requestId || `mock_${Date.now()}`);
        const approvalGranted = Boolean(body.approvalGranted);

        if (emergencyStopActive) {
          send(403, {
            ok: false,
            requestId,
            toolName,
            verified: false,
            errorCode: 'EMERGENCY_STOP_ACTIVE',
            error: 'Emergency stop is active.',
            summary: 'Blocked by emergency stop.',
          });
          return;
        }

        const perm = permissions[toolName];
        if (!perm || !perm.enabled) {
          send(403, {
            ok: false,
            requestId,
            toolName,
            verified: false,
            errorCode: 'TOOL_DISABLED',
            error: 'Tool disabled.',
            summary: 'Tool disabled.',
          });
          return;
        }

        if (perm.requireConfirmation && !approvalGranted) {
          send(202, {
            ok: false,
            requestId,
            toolName,
            requiresApproval: true,
            approvalId: `wappr_${Date.now()}`,
            verified: false,
            errorCode: 'APPROVAL_REQUIRED',
            error: 'Confirmation gate active.',
            summary: 'Confirmation required.',
          });
          return;
        }

        if (toolName === 'win_create_folder') {
          const folderName = String(args.folderName || '');
          const resolvedPath = `C:\\Users\\Test\\Desktop\\${folderName}`;
          const entry = {
            id: `aud_${auditEntries.length + 1}`,
            requestId,
            toolName,
            status: 'verified',
            summary: `Created and verified folder at ${resolvedPath}.`,
            verified: true,
            durationMs: 9,
            createdAt: Date.now(),
          };
          auditEntries.unshift(entry);
          broadcast({ type: 'tool_verified', requestId, toolName, summary: entry.summary });
          send(200, {
            ok: true,
            requestId,
            toolName,
            verified: true,
            summary: entry.summary,
            auditId: entry.id,
            data: {
              created: true,
              alreadyExisted: false,
              verified: true,
              folderName,
              path: resolvedPath,
              rootKey: 'desktop',
            },
          });
          return;
        }

        if (toolName === 'win_open_path') {
          const targetPath = String(args.path || '');
          if (targetPath.includes('..') || targetPath.endsWith('.ps1')) {
            send(403, {
              ok: false,
              requestId,
              toolName,
              verified: false,
              errorCode: 'PATH_OUTSIDE_SANDBOX',
              error: 'Blocked unsafe path.',
              summary: 'Blocked unsafe path.',
            });
            return;
          }
          const entry = {
            id: `aud_${auditEntries.length + 1}`,
            requestId,
            toolName,
            status: 'verified',
            summary: `Opened folder at ${targetPath} in Explorer.`,
            verified: true,
            durationMs: 14,
            createdAt: Date.now(),
          };
          auditEntries.unshift(entry);
          send(200, {
            ok: true,
            requestId,
            toolName,
            verified: true,
            summary: entry.summary,
            auditId: entry.id,
            data: {
              opened: true,
              verified: true,
              kind: 'folder',
              path: targetPath,
              rootKey: 'desktop',
              pid: 4120,
            },
          });
          return;
        }

        if (toolName === 'win_system_metrics') {
          send(200, {
            ok: true,
            requestId,
            toolName,
            verified: true,
            summary: 'System telemetry: CPU 18.5%, RAM 44.2% used.',
            data: {
              verified: true,
              cpu: { percent: 18.5, logicalCores: 16 },
              memory: { percent: 44.2, totalGb: 32 },
            },
          });
          return;
        }

        send(200, {
          ok: true,
          requestId,
          toolName,
          verified: true,
          summary: `Executed ${toolName}`,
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
        ws.send(JSON.stringify({ type: 'connected', protocolVersion: '1.0.0' }));
        ws.on('close', () => sockets.delete(ws));
      });
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as { port: number };

  return {
    url: `http://127.0.0.1:${addr.port}`,
    secret,
    auditEntries,
    permissions,
    get emergencyStopActive() {
      return emergencyStopActive;
    },
    cancelledIds,
    close: async () => {
      for (const s of sockets) s.close();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Phase 6: Windows Companion Bridge & Protocol Verification', () => {
  const createdRunIds = new Set<string>();
  let activeMock: MockCompanionControl | null = null;

  afterEach(async () => {
    for (const id of createdRunIds) await deleteAgentRun(id);
    createdRunIds.clear();
    if (activeMock) {
      await activeMock.close();
      activeMock = null;
    }
  });

  it('1. reports honest disconnected status in hosted mode and refuses to simulate local Windows actions', async () => {
    const registry = createDefaultCapabilityRegistry();
    const client = new WindowsCompanionClient({
      baseUrl: 'http://127.0.0.1:59991',
      sharedSecret: '',
      registry,
    });

    const status = await client.reconnect();
    assert.equal(status.connected, false);
    assert.equal(status.capabilityCount, 0);
    assert.equal(
      registry.listCallableCapabilities().some((c) => c.name.startsWith('win_')),
      false,
    );

    const outcome = await runAgenticObjective({
      sessionId: 'hosted-win-test',
      objective: 'Create a folder called Research on my Desktop and open it',
      history: [],
      memories: [],
      tasks: [],
      includeMemoryContext: false,
      autoExtractMemory: false,
      semanticSearchEnabled: false,
      memoryRetentionDays: 0,
      primaryProvider: 'gemini',
      geminiModel: 'gemini-4-hydrogen',
      groqModel: 'llama-3.3-70b-versatile',
      enableFallback: false,
      clientSignal: new AbortController().signal,
      registry,
    });

    assert.equal(outcome.handledAsAgent, true);
    assert.ok(outcome.run);
    createdRunIds.add(outcome.run!.id);
    assert.equal(outcome.run!.state, 'FAILED');
    assert.match(outcome.run!.finalSummary || '', /disconnected|not connected|no local os operation/i);
  });

  it('2. authenticates with mock Windows companion, discovers 11 capabilities, executes verified Desktop Research workflow, and propagates permissions/emergency stop', async () => {
    activeMock = await startMockCompanionServer();
    const registry = createDefaultCapabilityRegistry();
    const client = new WindowsCompanionClient({
      baseUrl: activeMock.url,
      sharedSecret: activeMock.secret,
      registry,
    });

    // Intent router recognizes multi-step Desktop folder creation and telemetry prompts
    const desktopIntent = classifyObjectiveIntent({
      prompt: 'Jarvis, create a folder called Research on my Desktop and open it',
      hasActiveOrRecentAgentRun: false,
      hasOpenTasks: false,
    });
    assert.equal(desktopIntent.actionable, true);
    assert.equal(desktopIntent.involvesWindowsCompanion, true);

    const metricsIntent = classifyObjectiveIntent({
      prompt: 'Check CPU and RAM usage on my computer',
      hasActiveOrRecentAgentRun: false,
      hasOpenTasks: false,
    });
    assert.equal(metricsIntent.actionable, true);
    assert.equal(metricsIntent.involvesWindowsCompanion, true);

    const status = await client.reconnect();
    assert.equal(status.connected, true);
    assert.equal(status.protocolVersion, '1.0.0');
    assert.equal(status.capabilityCount, 11);

    // Verify all 11 win_* tools dynamically entered registry & model declarations
    const callableNames = registry.listCallableCapabilities().map((c) => c.name);
    for (const expectedTool of [
      'win_discover_apps',
      'win_launch_app',
      'win_list_running_apps',
      'win_is_app_running',
      'win_open_website',
      'win_list_folder',
      'win_create_folder',
      'win_open_path',
      'win_system_metrics',
      'win_active_window',
      'win_list_windows',
    ]) {
      assert.ok(callableNames.includes(expectedTool), `Expected ${expectedTool} in registry`);
    }

    // Argument validation check
    const badArgs = await registry.executeWithGovernance(
      'win_create_folder',
      {},
      { sessionId: 'mock-win-test', initiator: 'agent_orchestrator' },
    );
    assert.equal(badArgs.outcome.ok, false);
    assert.equal(badArgs.outcome.errorCode, 'INVALID_ARGUMENTS');

    // Multi-step Desktop\Research create -> verify -> open flow via CapabilityRegistry
    const stepCreate = await registry.executeWithGovernance(
      'win_create_folder',
      { folderName: 'Research', parentPath: 'Desktop' },
      { sessionId: 'mock-win-test', initiator: 'agent_orchestrator' },
    );
    assert.equal(stepCreate.outcome.ok, true);
    assert.equal(stepCreate.outcome.mutatedStore, 'windows');
    assert.equal(stepCreate.verification.verified, true);
    const createdPath = String(stepCreate.outcome.data.path);
    assert.equal(createdPath, 'C:\\Users\\Test\\Desktop\\Research');

    const stepOpen = await registry.executeWithGovernance(
      'win_open_path',
      { path: createdPath },
      { sessionId: 'mock-win-test', initiator: 'agent_orchestrator' },
    );
    assert.equal(stepOpen.outcome.ok, true);
    assert.equal(stepOpen.verification.verified, true);

    // Unsafe traversal error propagates cleanly
    const unsafeOpen = await registry.executeWithGovernance(
      'win_open_path',
      { path: 'Desktop/../Windows/System32' },
      { sessionId: 'mock-win-test', initiator: 'agent_orchestrator' },
    );
    assert.equal(unsafeOpen.outcome.ok, false);
    assert.equal(unsafeOpen.outcome.errorCode, 'PATH_OUTSIDE_SANDBOX');

    // Audit log check
    const logs = await client.getAuditLogs(20);
    assert.ok(logs.length >= 2);
    assert.equal(logs[0].toolName, 'win_open_path');

    // Permission confirmation toggle check
    await client.updatePermission('win_create_folder', {
      enabled: true,
      requireConfirmation: true,
    });
    const gated = await registry.executeWithGovernance(
      'win_create_folder',
      { folderName: 'GatedFolder', parentPath: 'Desktop' },
      { sessionId: 'mock-win-test', initiator: 'agent_orchestrator' },
    );
    assert.equal(gated.requiresApproval, true);
    assert.equal(gated.outcome.errorCode, 'APPROVAL_REQUIRED');

    // Emergency stop & reset check
    const halted = await client.triggerEmergencyStop('Integration test emergency stop');
    assert.equal(halted.emergencyStop.active, true);
    const blocked = await registry.executeWithGovernance(
      'win_system_metrics',
      {},
      { sessionId: 'mock-win-test', initiator: 'agent_orchestrator' },
    );
    assert.equal(blocked.outcome.ok, false);
    assert.equal(blocked.outcome.errorCode, 'CAPABILITY_UNAVAILABLE');

    const resumed = await client.resetEmergencyStop();
    assert.equal(resumed.emergencyStop.active, false);
    const resumedExec = await registry.executeWithGovernance(
      'win_system_metrics',
      {},
      { sessionId: 'mock-win-test', initiator: 'agent_orchestrator' },
    );
    assert.equal(resumedExec.outcome.ok, true);
    assert.equal(resumedExec.verification.verified, true);

    // Clean disconnect removes win_* tools
    client.stopMonitor();
    assert.equal(
      registry.listCallableCapabilities().some((c) => c.name.startsWith('win_')),
      false,
    );
  });

  it('3. verifies live voice tool response envelope includes ok, verified, and errorCode metadata', async () => {
    const sentPayloads: Array<unknown> = [];
    await executeLiveVoiceToolCalls({
      functionCalls: [
        {
          id: 'vc_err_test',
          name: 'windows_companion_action',
          args: { action: 'launch_application', target: 'notepad' },
        },
      ],
      sessionId: 'voice-envelope-test',
      sendToolResponse: (p) => sentPayloads.push(p),
      notifyClient: () => undefined,
    });

    assert.equal(sentPayloads.length, 1);
    const fnResps = (
      sentPayloads[0] as {
        functionResponses: Array<{ name: string; response: Record<string, unknown> }>;
      }
    ).functionResponses;
    assert.equal(fnResps[0].name, 'windows_companion_action');
    assert.equal(fnResps[0].response.ok, false);
    assert.equal(fnResps[0].response.verified, false);
    assert.equal(fnResps[0].response.errorCode, 'CAPABILITY_UNAVAILABLE');
  });
});
