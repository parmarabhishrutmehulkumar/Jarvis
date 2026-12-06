import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  isSleepCommand,
  LifecycleCoordinator,
  ProcessLockGuard,
} from '../server/lifecycle/manager.ts';
import { evaluatePermissionPolicy } from '../server/agent/permissions.ts';
import type { CapabilityDefinition } from '../server/agent/types.ts';

test('Phase 10: wake-word detection, self-speech suppression, and sensitivity gating', () => {
  const manager = new LifecycleCoordinator({
    wakeWordEnabled: true,
    wakePhrase: 'hey jarvis',
    wakeWordSensitivity: 0.55,
    postSpeechCooldownMs: 1200,
  });
  manager.syncCompanionState({
    connected: true,
    wakeWordEngineReady: true,
    wakeWordBackend: 'openwakeword',
    nowMs: 1000,
  });

  // Low confidence false trigger must be rejected
  const lowConf = manager.handleWakeWordDetection({
    phrase: 'hey jarvis',
    confidence: 0.35,
    nowMs: 2000,
  });
  assert.equal(lowConf.accepted, false);
  assert.equal(lowConf.snapshot.mode, 'STANDBY');
  assert.equal(lowConf.snapshot.micOwner, 'companion_wake_word');

  // Self-trigger protection during assistant speaking
  manager.setSpeechState(true, 3000);
  const duringSpeech = manager.handleWakeWordDetection({
    phrase: 'hey jarvis',
    confidence: 0.95,
    nowMs: 3100,
  });
  assert.equal(duringSpeech.accepted, false);
  assert.match(duringSpeech.reason, /playback is active/i);

  // Post-speech cooldown window must continue suppressing residual echo
  manager.setSpeechState(false, 4000);
  const duringCooldown = manager.handleWakeWordDetection({
    phrase: 'hey jarvis',
    confidence: 0.94,
    nowMs: 4500,
  });
  assert.equal(duringCooldown.accepted, false);
  assert.match(duringCooldown.reason, /cooldown/i);

  // After cooldown passes, confident wake-word activates & claims browser_live_audio lease
  const validWake = manager.handleWakeWordDetection({
    phrase: 'hey jarvis',
    confidence: 0.89,
    nowMs: 5500,
  });
  assert.equal(validWake.accepted, true);
  assert.equal(validWake.snapshot.mode, 'LISTENING_ACTIVE');
  assert.equal(validWake.snapshot.micOwner, 'browser_live_audio');
  assert.ok(validWake.snapshot.micLeaseId);

  // Duplicate trigger while live conversation owns mic is blocked
  const dupWake = manager.handleWakeWordDetection({
    phrase: 'hey jarvis',
    confidence: 0.95,
    nowMs: 5800,
  });
  assert.equal(dupWake.accepted, false);
});

test('Phase 10: exclusive microphone ownership prevents companion vs live audio conflict', () => {
  const manager = new LifecycleCoordinator();
  manager.syncCompanionState({ connected: true, wakeWordEngineReady: true, nowMs: 100 });

  assert.equal(manager.getSnapshot(100).micOwner, 'companion_wake_word');

  const claimBrowser = manager.claimMicOwnership('browser_live_audio', {
    force: true,
    nowMs: 200,
  });
  assert.equal(claimBrowser.granted, true);
  assert.equal(claimBrowser.owner, 'browser_live_audio');
  assert.ok(claimBrowser.leaseId);

  // Companion cannot steal mic back without browser releasing first
  const conflictingClaim = manager.claimMicOwnership('companion_wake_word', {
    nowMs: 300,
  });
  assert.equal(conflictingClaim.granted, false);
  assert.equal(manager.getSnapshot(300).micOwner, 'browser_live_audio');

  // Wrong leaseId cannot release browser mic
  manager.releaseMicOwnership('browser_live_audio', {
    leaseId: 'stale-lease-id',
    handBackToWakeWord: true,
    nowMs: 350,
  });
  assert.equal(manager.getSnapshot(350).micOwner, 'browser_live_audio');

  // Matching leaseId cleanly releases browser mic and restores companion_wake_word
  const afterRelease = manager.releaseMicOwnership('browser_live_audio', {
    leaseId: claimBrowser.leaseId!,
    handBackToWakeWord: true,
    nowMs: 400,
  });
  assert.equal(afterRelease.micOwner, 'companion_wake_word');
});

test('Phase 10: multilingual natural sleep command detection avoids topical false positives', () => {
  assert.equal(isSleepCommand('Jarvis, go to sleep'), true);
  assert.equal(isSleepCommand('Hey Jarvis sleep now.'), true);
  assert.equal(isSleepCommand('go to sleep'), true);
  assert.equal(isSleepCommand('so jao jarvis'), true);
  assert.equal(isSleepCommand('jarvis sui ja'), true);

  assert.equal(isSleepCommand('Why is sleep important for cognitive health?'), false);
  assert.equal(isSleepCommand('Explain how OS sleep and wake timers work'), false);
  assert.equal(isSleepCommand('Set an alarm before I sleep at 11pm'), false);
});

test('Phase 10: inactivity timeout, mute/pause, power sleep/resume, mic loss recovery & clean shutdown', () => {
  const manager = new LifecycleCoordinator();
  manager.syncCompanionState({ connected: true, wakeWordEngineReady: true, nowMs: 100 });

  manager.activateManual('ui', 200);
  assert.equal(manager.getSnapshot(200).mode, 'LISTENING_ACTIVE');
  assert.equal(manager.getSnapshot(200).micOwner, 'browser_live_audio');

  // Assistant speaks -> playback ends -> transitions to continuous CONVERSING
  manager.setSpeechState(true, 300);
  assert.equal(manager.getSnapshot(300).mode, 'SPEAKING');
  manager.setSpeechState(false, 500);
  assert.equal(manager.getSnapshot(500).mode, 'CONVERSING');

  // Inactivity timeout cleanly closes live session & hands mic back to wake-word standby
  const afterIdle = manager.enterStandby('inactivity_timeout', '45s idle elapsed', 50_000);
  assert.equal(afterIdle.mode, 'STANDBY');
  assert.equal(afterIdle.micOwner, 'companion_wake_word');

  // Mute stops all capture cleanly
  const muted = manager.setMuted(true, 'tray', 51_000);
  assert.equal(muted.mode, 'MUTED');
  assert.equal(muted.micOwner, 'none');
  assert.equal(manager.shouldSuppressWakeWord(51_000), true);

  const unmuted = manager.setMuted(false, 'tray', 52_000);
  assert.equal(unmuted.mode, 'STANDBY');
  assert.equal(unmuted.micOwner, 'companion_wake_word');

  // Power suspend/resume cycle recovers wake stream
  const suspended = manager.handlePowerEvent('suspend', 'Windows sleep', 60_000);
  assert.equal(suspended.mode, 'RECOVERING');
  assert.equal(suspended.micOwner, 'none');
  const resumed = manager.handlePowerEvent('resume', 'Windows wake', 90_000);
  assert.equal(resumed.mode, 'STANDBY');
  assert.equal(resumed.micOwner, 'companion_wake_word');
  assert.equal(resumed.lastPowerResumeAt, 90_000);

  // Mic hardware disconnect / reconnect + network offline / online recovery
  manager.activateManual('ui', 95_000);
  const micLost = manager.handleMicDeviceEvent('lost', 'USB mic unplugged', 96_000);
  assert.equal(micLost.micDeviceStatus, 'disconnected');
  assert.equal(micLost.mode, 'RECOVERING');
  assert.equal(micLost.micOwner, 'none');

  const micRestored = manager.handleMicDeviceEvent('restored', 'USB mic plugged back in', 97_000);
  assert.equal(micRestored.micDeviceStatus, 'ready');
  assert.equal(micRestored.mode, 'STANDBY');
  assert.equal(micRestored.micOwner, 'companion_wake_word');

  const netOff = manager.handleNetworkEvent(false, 'Wi-Fi dropped', 98_000);
  assert.equal(netOff.networkOnline, false);
  const netOn = manager.handleNetworkEvent(true, 'Wi-Fi reconnected', 99_000);
  assert.equal(netOn.networkOnline, true);

  const disposed = manager.dispose();
  assert.equal(disposed.mode, 'SHUTTING_DOWN');
  assert.equal(disposed.micOwner, 'none');
});

test('Phase 10: ProcessLockGuard enforces single-instance lock against live process', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'px-lock-test-'));
  const lockFile = path.join(tmpDir, 'instance.lock');
  try {
    // Write a lock owned by a different live pid (parent pid 1 or ppid)
    const liveOtherPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
    await fs.writeFile(
      lockFile,
      JSON.stringify({ pid: liveOtherPid, startedAt: new Date().toISOString() }),
      'utf-8',
    );
    const blockedGuard = new ProcessLockGuard(lockFile);
    const res1 = await blockedGuard.acquire();
    assert.equal(res1.acquired, false);
    assert.equal(res1.existingPid, liveOtherPid);

    // Dead PID lock is cleanly reclaimed
    await fs.writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }),
      'utf-8',
    );
    const guard = new ProcessLockGuard(lockFile);
    const res2 = await guard.acquire();
    assert.equal(res2.acquired, true);
    await guard.release();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 10 Security Boundary: wake-word activation NEVER bypasses confirmation or permission gates', () => {
  const manager = new LifecycleCoordinator();
  manager.syncCompanionState({ connected: true, wakeWordEngineReady: true, nowMs: 100 });
  const wake = manager.handleWakeWordDetection({
    phrase: 'hey jarvis',
    confidence: 0.95,
    nowMs: 200,
  });
  assert.equal(wake.accepted, true);

  const highRiskCap: CapabilityDefinition = {
    name: 'delete_task',
    description: 'Delete a persistent task',
    category: 'tasks',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string', description: 'ID' } }, required: ['taskId'] },
    outputDescription: 'Deleted',
    requiredPermissions: ['delete_task'],
    riskLevel: 'high',
    availability: 'available',
    timeoutMs: 5000,
    mutating: true,
    cloudExposureSafe: true,
    handler: async () => ({ ok: true, summary: 'ok', data: {} }),
  };

  // Voice-initiated turns come through LLM/agent initiator, not direct UI click approval
  const decision = evaluatePermissionPolicy(highRiskCap, { taskId: 't1' }, {
    sessionId: 'voice-wake-session',
    initiator: 'live_voice',
    approvalGranted: false,
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.requiresApproval, true);
  assert.equal(decision.errorCode, 'APPROVAL_REQUIRED');

  // Legacy placeholder permission stays permanently blocked
  const forbiddenCap: CapabilityDefinition = {
    ...highRiskCap,
    name: 'unsafe_raw_os',
    requiredPermissions: ['windows_os_control'],
  };
  const denied = evaluatePermissionPolicy(forbiddenCap, {}, {
    sessionId: 'voice-wake-session',
    initiator: 'live_voice',
    approvalGranted: true,
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.errorCode, 'PERMISSION_DENIED');
});
