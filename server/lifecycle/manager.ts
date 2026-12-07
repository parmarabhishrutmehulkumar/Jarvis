import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type LifecycleMode =
  | 'STANDBY'
  | 'LISTENING_ACTIVE'
  | 'CONVERSING'
  | 'SPEAKING'
  | 'PAUSED'
  | 'MUTED'
  | 'RECOVERING'
  | 'SHUTTING_DOWN';

export type MicOwner =
  | 'none'
  | 'companion_wake_word'
  | 'browser_live_audio'
  | 'releasing';

export type MicDeviceStatus =
  | 'ready'
  | 'disconnected'
  | 'recovering'
  | 'unavailable';

export interface LifecycleConfig {
  wakeWordEnabled: boolean;
  wakePhrase: string;
  wakeWordSensitivity: number;
  inactivityTimeoutSeconds: number;
  continuousFollowUp: boolean;
  activationChimeEnabled: boolean;
  autoStartOnWindowsLogin: boolean;
  minimizedTrayStartup: boolean;
  lifecycleNotifications: boolean;
  micMuted: boolean;
  micDevicePreferred: string;
  postSpeechCooldownMs: number;
}

export type LifecycleEventType =
  | 'snapshot'
  | 'lifecycle_state_changed'
  | 'wake_word_detected'
  | 'wake_word_rejected'
  | 'mic_ownership_changed'
  | 'inactivity_timeout'
  | 'sleep_command'
  | 'power_suspend'
  | 'power_resume'
  | 'mic_device_lost'
  | 'mic_device_restored'
  | 'network_offline'
  | 'network_restored'
  | 'tray_action'
  | 'companion_lifecycle_sync'
  | 'graceful_shutdown';

export interface LifecycleEventItem {
  id: string;
  type: LifecycleEventType;
  timestamp: number;
  mode: LifecycleMode;
  micOwner: MicOwner;
  detail: string;
  metadata?: Record<string, unknown>;
}

export interface LifecycleSnapshot {
  mode: LifecycleMode;
  micOwner: MicOwner;
  micLeaseId: string | null;
  micDeviceStatus: MicDeviceStatus;
  assistantSpeaking: boolean;
  wakeWordSuppressedUntil: number;
  wakeWordSuppressed: boolean;
  paused: boolean;
  muted: boolean;
  companionLifecycleConnected: boolean;
  wakeWordEngineReady: boolean;
  wakeWordBackend: string;
  singleInstanceLockActive: boolean;
  networkOnline: boolean;
  lastWakeAt: number | null;
  lastSleepAt: number | null;
  lastPowerResumeAt: number | null;
  lastError: string | null;
  recentEvents: LifecycleEventItem[];
  config: LifecycleConfig;
  securityBoundaryNotice: string;
}

export const DEFAULT_LIFECYCLE_CONFIG: LifecycleConfig = {
  wakeWordEnabled: true,
  wakePhrase: 'hey jarvis',
  wakeWordSensitivity: 0.5,
  inactivityTimeoutSeconds: 45,
  continuousFollowUp: true,
  activationChimeEnabled: true,
  autoStartOnWindowsLogin: false,
  minimizedTrayStartup: true,
  lifecycleNotifications: true,
  micMuted: false,
  micDevicePreferred: 'default',
  postSpeechCooldownMs: 1200,
};

const SLEEP_COMMAND_PATTERNS: RegExp[] = [
  /^(?:hey\s+|ok(?:ay)?\s+|please\s+)?(?:ophion|jarvis|project\s*x)[,\s]+(?:go to sleep|sleep now|go standby|enter standby|stand\s*by|stop listening|you can sleep(?: now)?|good\s*night|mute yourself|so\s*jao|so\s*ja|sui\s*jao?|sui\s*ja)[.!?]*$/i,
  /^(?:go to sleep|sleep now|enter standby|go into standby|standby mode|stop listening now|so\s*jao\s*(?:ophion|jarvis)?|sui\s*ja\s*(?:ophion|jarvis)?)[,.\s!]*(?:ophion|jarvis|project\s*x)?[.!?]*$/i,
  /^(?:ophion|jarvis|project\s*x)[,\s]+(?:please\s+)?(?:sleep|standby)[.!?]*$/i,
];

/**
 * Deterministic detection of explicit natural sleep/standby commands across
 * English, Hindi/Hinglish, and Gujarati/Gujlish without false-triggering
 * topical questions like "Why is sleep important?" or "Tell me about sleep apnea".
 */
export function isSleepCommand(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > 96) return false;
  if (trimmed.includes('?')) return false;
  return SLEEP_COMMAND_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function normalizeLifecycleConfig(
  patch: Partial<LifecycleConfig>,
  base: LifecycleConfig = DEFAULT_LIFECYCLE_CONFIG,
): LifecycleConfig {
  const sensitivity =
    typeof patch.wakeWordSensitivity === 'number' &&
    Number.isFinite(patch.wakeWordSensitivity)
      ? Math.max(0.1, Math.min(0.95, Number(patch.wakeWordSensitivity.toFixed(2))))
      : base.wakeWordSensitivity;

  const inactivityTimeoutSeconds =
    typeof patch.inactivityTimeoutSeconds === 'number' &&
    Number.isFinite(patch.inactivityTimeoutSeconds)
      ? Math.max(0, Math.min(600, Math.round(patch.inactivityTimeoutSeconds)))
      : base.inactivityTimeoutSeconds;

  const postSpeechCooldownMs =
    typeof patch.postSpeechCooldownMs === 'number' &&
    Number.isFinite(patch.postSpeechCooldownMs)
      ? Math.max(250, Math.min(5000, Math.round(patch.postSpeechCooldownMs)))
      : base.postSpeechCooldownMs;

  const wakePhrase =
    typeof patch.wakePhrase === 'string' && patch.wakePhrase.trim()
      ? patch.wakePhrase.trim().toLowerCase().slice(0, 48)
      : base.wakePhrase;

  const micDevicePreferred =
    typeof patch.micDevicePreferred === 'string' && patch.micDevicePreferred.trim()
      ? patch.micDevicePreferred.trim().slice(0, 120)
      : base.micDevicePreferred;

  return {
    wakeWordEnabled:
      typeof patch.wakeWordEnabled === 'boolean'
        ? patch.wakeWordEnabled
        : base.wakeWordEnabled,
    wakePhrase,
    wakeWordSensitivity: sensitivity,
    inactivityTimeoutSeconds,
    continuousFollowUp:
      typeof patch.continuousFollowUp === 'boolean'
        ? patch.continuousFollowUp
        : base.continuousFollowUp,
    activationChimeEnabled:
      typeof patch.activationChimeEnabled === 'boolean'
        ? patch.activationChimeEnabled
        : base.activationChimeEnabled,
    autoStartOnWindowsLogin:
      typeof patch.autoStartOnWindowsLogin === 'boolean'
        ? patch.autoStartOnWindowsLogin
        : base.autoStartOnWindowsLogin,
    minimizedTrayStartup:
      typeof patch.minimizedTrayStartup === 'boolean'
        ? patch.minimizedTrayStartup
        : base.minimizedTrayStartup,
    lifecycleNotifications:
      typeof patch.lifecycleNotifications === 'boolean'
        ? patch.lifecycleNotifications
        : base.lifecycleNotifications,
    micMuted:
      typeof patch.micMuted === 'boolean' ? patch.micMuted : base.micMuted,
    micDevicePreferred,
    postSpeechCooldownMs,
  };
}

type LifecycleSubscriber = (event: LifecycleEventItem) => void;

export class LifecycleCoordinator {
  private mode: LifecycleMode = 'STANDBY';
  private micOwner: MicOwner = 'none';
  private micLeaseId: string | null = null;
  private micDeviceStatus: MicDeviceStatus = 'ready';
  private assistantSpeaking = false;
  private wakeWordSuppressedUntil = 0;
  private paused = false;
  private muted = false;
  private companionLifecycleConnected = false;
  private wakeWordEngineReady = false;
  private wakeWordBackend = 'standby_companion_required';
  private singleInstanceLockActive = false;
  private networkOnline = true;
  private lastWakeAt: number | null = null;
  private lastSleepAt: number | null = null;
  private lastPowerResumeAt: number | null = null;
  private lastError: string | null = null;
  private config: LifecycleConfig;
  private readonly recentEvents: LifecycleEventItem[] = [];
  private readonly subscribers = new Set<LifecycleSubscriber>();

  constructor(initialConfig?: Partial<LifecycleConfig>) {
    this.config = normalizeLifecycleConfig(initialConfig ?? {});
    this.muted = this.config.micMuted;
    if (this.muted) {
      this.mode = 'MUTED';
      this.micOwner = 'none';
    }
  }

  subscribe(fn: LifecycleSubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private emit(
    type: LifecycleEventType,
    detail: string,
    metadata?: Record<string, unknown>,
    nowMs = Date.now(),
  ): LifecycleEventItem {
    const event: LifecycleEventItem = {
      id: `lce_${crypto.randomUUID().slice(0, 10)}`,
      type,
      timestamp: nowMs,
      mode: this.mode,
      micOwner: this.micOwner,
      detail,
      metadata,
    };
    this.recentEvents.unshift(event);
    if (this.recentEvents.length > 60) {
      this.recentEvents.length = 60;
    }
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // Ignore subscriber failure
      }
    }
    return event;
  }

  shouldSuppressWakeWord(nowMs = Date.now()): boolean {
    if (!this.config.wakeWordEnabled) return true;
    if (this.paused || this.muted) return true;
    if (this.mode === 'SHUTTING_DOWN' || this.mode === 'RECOVERING') return true;
    if (this.assistantSpeaking) return true;
    if (nowMs < this.wakeWordSuppressedUntil) return true;
    if (this.micOwner === 'browser_live_audio' || this.micOwner === 'releasing') {
      return true;
    }
    return false;
  }

  canCompanionHoldWakeStream(): boolean {
    if (!this.config.wakeWordEnabled) return false;
    if (this.paused || this.muted) return false;
    if (this.mode === 'SHUTTING_DOWN') return false;
    if (this.micDeviceStatus === 'disconnected' || this.micDeviceStatus === 'unavailable') {
      return false;
    }
    return (
      this.micOwner === 'companion_wake_word' ||
      (this.micOwner === 'none' && this.mode === 'STANDBY')
    );
  }

  getSnapshot(nowMs = Date.now()): LifecycleSnapshot {
    return {
      mode: this.mode,
      micOwner: this.micOwner,
      micLeaseId: this.micLeaseId,
      micDeviceStatus: this.micDeviceStatus,
      assistantSpeaking: this.assistantSpeaking,
      wakeWordSuppressedUntil: this.wakeWordSuppressedUntil,
      wakeWordSuppressed: this.shouldSuppressWakeWord(nowMs),
      paused: this.paused,
      muted: this.muted,
      companionLifecycleConnected: this.companionLifecycleConnected,
      wakeWordEngineReady: this.wakeWordEngineReady,
      wakeWordBackend: this.wakeWordBackend,
      singleInstanceLockActive: this.singleInstanceLockActive,
      networkOnline: this.networkOnline,
      lastWakeAt: this.lastWakeAt,
      lastSleepAt: this.lastSleepAt,
      lastPowerResumeAt: this.lastPowerResumeAt,
      lastError: this.lastError,
      recentEvents: this.recentEvents.slice(0, 30),
      config: { ...this.config },
      securityBoundaryNotice:
        'Wake-word activation initiates listening only and NEVER grants tool approval, elevated privileges, or user authentication.',
    };
  }

  setSingleInstanceLockActive(active: boolean): void {
    this.singleInstanceLockActive = active;
  }

  updateConfig(
    patch: Partial<LifecycleConfig>,
    nowMs = Date.now(),
  ): LifecycleSnapshot {
    const prevMuted = this.config.micMuted;
    this.config = normalizeLifecycleConfig(patch, this.config);

    if (typeof patch.micMuted === 'boolean' && patch.micMuted !== prevMuted) {
      this.setMuted(patch.micMuted, 'Settings mute toggle', nowMs);
    } else if (!this.config.wakeWordEnabled && this.micOwner === 'companion_wake_word') {
      this.micOwner = 'none';
      this.micLeaseId = null;
      this.emit(
        'mic_ownership_changed',
        'Released companion wake-word mic stream (wake-word disabled).',
        undefined,
        nowMs,
      );
    } else if (
      this.config.wakeWordEnabled &&
      this.mode === 'STANDBY' &&
      !this.paused &&
      !this.muted &&
      this.micOwner === 'none' &&
      this.companionLifecycleConnected &&
      this.micDeviceStatus === 'ready'
    ) {
      this.claimMicOwnership('companion_wake_word', { force: true, nowMs });
    }
    return this.getSnapshot(nowMs);
  }

  syncCompanionState(params: {
    connected: boolean;
    wakeWordEngineReady?: boolean;
    wakeWordBackend?: string;
    companionMicOwner?: MicOwner;
    nowMs?: number;
  }): LifecycleSnapshot {
    const nowMs = params.nowMs ?? Date.now();
    const prevConnected = this.companionLifecycleConnected;
    this.companionLifecycleConnected = params.connected;
    if (typeof params.wakeWordEngineReady === 'boolean') {
      this.wakeWordEngineReady = params.wakeWordEngineReady;
    } else if (!params.connected) {
      this.wakeWordEngineReady = false;
    }
    if (params.wakeWordBackend) {
      this.wakeWordBackend = params.wakeWordBackend;
    } else if (!params.connected) {
      this.wakeWordBackend = 'standby_companion_required';
    }

    if (!params.connected && this.micOwner === 'companion_wake_word') {
      this.micOwner = 'none';
      this.micLeaseId = null;
    } else if (
      params.connected &&
      this.mode === 'STANDBY' &&
      !this.paused &&
      !this.muted &&
      this.config.wakeWordEnabled &&
      this.micOwner === 'none' &&
      this.micDeviceStatus === 'ready'
    ) {
      this.micOwner = 'companion_wake_word';
      this.micLeaseId = `lease_${crypto.randomUUID().slice(0, 8)}`;
    }

    if (prevConnected !== params.connected) {
      this.emit(
        'companion_lifecycle_sync',
        params.connected
          ? 'Windows Companion lifecycle bridge connected.'
          : 'Windows Companion lifecycle bridge disconnected.',
        {
          connected: params.connected,
          wakeWordEngineReady: this.wakeWordEngineReady,
        },
        nowMs,
      );
    }
    return this.getSnapshot(nowMs);
  }

  claimMicOwnership(
    requester: 'companion_wake_word' | 'browser_live_audio',
    options?: { force?: boolean; reason?: string; nowMs?: number },
  ): { granted: boolean; owner: MicOwner; leaseId: string | null; reason: string } {
    const nowMs = options?.nowMs ?? Date.now();
    if (this.paused || this.mode === 'SHUTTING_DOWN') {
      return {
        granted: false,
        owner: this.micOwner,
        leaseId: this.micLeaseId,
        reason: this.paused ? 'OPHION is disabled.' : 'Lifecycle manager is shutting down.',
      };
    }

    if (this.muted && requester !== 'browser_live_audio') {
      return {
        granted: false,
        owner: this.micOwner,
        leaseId: this.micLeaseId,
        reason: 'Microphone is muted.',
      };
    }

    if (this.micOwner === requester && this.micLeaseId) {
      return {
        granted: true,
        owner: this.micOwner,
        leaseId: this.micLeaseId,
        reason: `Microphone ownership already held by ${requester}.`,
      };
    }

    if (
      requester === 'companion_wake_word' &&
      this.micOwner === 'browser_live_audio' &&
      !options?.force
    ) {
      return {
        granted: false,
        owner: this.micOwner,
        leaseId: this.micLeaseId,
        reason:
          'Denied companion_wake_word claim while browser_live_audio holds active microphone lease.',
      };
    }

    // Orderly handoff barrier when stealing from companion -> browser
    const previousOwner = this.micOwner;
    if (
      previousOwner !== 'none' &&
      previousOwner !== requester &&
      (requester === 'browser_live_audio' || options?.force)
    ) {
      this.micOwner = 'releasing';
      this.emit(
        'mic_ownership_changed',
        `Releasing microphone from ${previousOwner} before granting ${requester}.`,
        { fromOwner: previousOwner, toOwner: requester },
        nowMs,
      );
    }

    this.micOwner = requester;
    this.micLeaseId = `lease_${crypto.randomUUID().slice(0, 8)}`;
    this.emit(
      'mic_ownership_changed',
      options?.reason || `Microphone ownership granted to ${requester}.`,
      { owner: requester, leaseId: this.micLeaseId, previousOwner },
      nowMs,
    );

    return {
      granted: true,
      owner: this.micOwner,
      leaseId: this.micLeaseId,
      reason: `Microphone ownership granted to ${requester}.`,
    };
  }

  releaseMicOwnership(
    owner: 'companion_wake_word' | 'browser_live_audio',
    options?: {
      leaseId?: string;
      handBackToWakeWord?: boolean;
      nowMs?: number;
    },
  ): LifecycleSnapshot {
    const nowMs = options?.nowMs ?? Date.now();
    if (
      options?.leaseId &&
      this.micLeaseId &&
      options.leaseId !== this.micLeaseId
    ) {
      return this.getSnapshot(nowMs);
    }

    if (this.micOwner === owner || this.micOwner === 'releasing') {
      this.micOwner = 'none';
      this.micLeaseId = null;
      this.emit(
        'mic_ownership_changed',
        `Released microphone lease from ${owner}.`,
        { releasedOwner: owner },
        nowMs,
      );
    }

    if (
      options?.handBackToWakeWord &&
      this.config.wakeWordEnabled &&
      !this.paused &&
      !this.muted &&
      this.mode === 'STANDBY' &&
      this.companionLifecycleConnected &&
      this.micDeviceStatus === 'ready'
    ) {
      this.claimMicOwnership('companion_wake_word', {
        force: true,
        reason: 'Handed microphone back to standby wake-word engine.',
        nowMs,
      });
    }

    return this.getSnapshot(nowMs);
  }

  handleWakeWordDetection(params: {
    phrase?: string;
    confidence: number;
    source?: string;
    nowMs?: number;
  }): {
    accepted: boolean;
    reason: string;
    snapshot: LifecycleSnapshot;
  } {
    const nowMs = params.nowMs ?? Date.now();
    const phrase = (params.phrase || this.config.wakePhrase).trim().toLowerCase();

    if (this.shouldSuppressWakeWord(nowMs)) {
      const reason = this.assistantSpeaking
        ? 'Suppressed wake-word trigger while assistant audio playback is active.'
        : nowMs < this.wakeWordSuppressedUntil
          ? 'Suppressed wake-word trigger inside post-speech echo cooldown window.'
          : 'Wake-word detection is currently paused, muted, or live audio is already active.';
      this.emit(
        'wake_word_rejected',
        reason,
        { phrase, confidence: params.confidence, source: params.source ?? 'companion' },
        nowMs,
      );
      return { accepted: false, reason, snapshot: this.getSnapshot(nowMs) };
    }

    if (
      typeof params.confidence !== 'number' ||
      !Number.isFinite(params.confidence) ||
      params.confidence < this.config.wakeWordSensitivity
    ) {
      const reason = `Wake-word confidence ${Number(params.confidence || 0).toFixed(2)} below configured threshold ${this.config.wakeWordSensitivity.toFixed(2)}.`;
      this.emit(
        'wake_word_rejected',
        reason,
        { phrase, confidence: params.confidence },
        nowMs,
      );
      return { accepted: false, reason, snapshot: this.getSnapshot(nowMs) };
    }

    if (this.lastWakeAt !== null && nowMs - this.lastWakeAt < 1500) {
      const reason = 'Debounced duplicate wake-word trigger within 1500ms cooldown.';
      this.emit('wake_word_rejected', reason, { phrase }, nowMs);
      return { accepted: false, reason, snapshot: this.getSnapshot(nowMs) };
    }

    this.lastWakeAt = nowMs;
    this.lastError = null;
    this.mode = 'LISTENING_ACTIVE';
    this.claimMicOwnership('browser_live_audio', {
      force: true,
      reason: `Wake word "${phrase}" detected — transferring mic ownership to live conversation pipeline.`,
      nowMs,
    });

    this.emit(
      'wake_word_detected',
      `Wake phrase "${phrase}" detected (${(params.confidence * 100).toFixed(0)}% confidence).`,
      {
        phrase,
        confidence: params.confidence,
        source: params.source ?? 'companion',
        leaseId: this.micLeaseId,
      },
      nowMs,
    );
    this.emit(
      'lifecycle_state_changed',
      'Assistant awakened into active listening mode.',
      { from: 'STANDBY', to: this.mode },
      nowMs,
    );

    return {
      accepted: true,
      reason: `Activated by "${phrase}".`,
      snapshot: this.getSnapshot(nowMs),
    };
  }

  activateManual(source = 'ui', nowMs = Date.now()): LifecycleSnapshot {
    if (this.paused) return this.getSnapshot(nowMs);
    if (this.muted) {
      this.muted = false;
      this.config.micMuted = false;
    }
    this.lastWakeAt = nowMs;
    this.lastError = null;
    const prevMode = this.mode;
    this.mode = 'LISTENING_ACTIVE';
    this.claimMicOwnership('browser_live_audio', {
      force: true,
      reason: `Activated manually via ${source}.`,
      nowMs,
    });
    if (source === 'tray') {
      this.emit('tray_action', 'Activated assistant from system tray.', { action: 'activate' }, nowMs);
    }
    this.emit(
      'lifecycle_state_changed',
      `Activated from ${prevMode} via ${source}.`,
      { from: prevMode, to: this.mode, source },
      nowMs,
    );
    return this.getSnapshot(nowMs);
  }

  setSpeechState(speaking: boolean, nowMs = Date.now()): LifecycleSnapshot {
    if (this.paused) return this.getSnapshot(nowMs);
    const wasSpeaking = this.assistantSpeaking;
    this.assistantSpeaking = speaking;

    if (speaking) {
      // Suppress wake word immediately while assistant audio plays
      this.wakeWordSuppressedUntil = nowMs + this.config.postSpeechCooldownMs;
      if (this.mode === 'LISTENING_ACTIVE' || this.mode === 'CONVERSING') {
        const prev = this.mode;
        this.mode = 'SPEAKING';
        this.emit(
          'lifecycle_state_changed',
          'Assistant audio playback started; wake-word self-trigger suppression active.',
          { from: prev, to: this.mode },
          nowMs,
        );
      }
    } else if (wasSpeaking) {
      this.wakeWordSuppressedUntil = nowMs + this.config.postSpeechCooldownMs;
      if (this.mode === 'SPEAKING') {
        this.mode = this.micOwner === 'browser_live_audio' ? 'CONVERSING' : 'STANDBY';
        this.emit(
          'lifecycle_state_changed',
          `Assistant playback finished (post-speech echo guard active for ${this.config.postSpeechCooldownMs}ms).`,
          { from: 'SPEAKING', to: this.mode },
          nowMs,
        );
      }
    }
    return this.getSnapshot(nowMs);
  }

  enterStandby(
    reason: 'inactivity_timeout' | 'sleep_command' | 'manual' | 'mic_lost' | 'shutdown',
    detail?: string,
    nowMs = Date.now(),
  ): LifecycleSnapshot {
    const prevMode = this.mode;
    this.assistantSpeaking = false;
    this.lastSleepAt = nowMs;
    this.wakeWordSuppressedUntil = nowMs + this.config.postSpeechCooldownMs;

    if (this.micOwner === 'browser_live_audio') {
      this.releaseMicOwnership('browser_live_audio', {
        handBackToWakeWord: false,
        nowMs,
      });
    }

    if (reason === 'shutdown') {
      this.mode = 'SHUTTING_DOWN';
      this.micOwner = 'none';
      this.micLeaseId = null;
      this.emit('graceful_shutdown', detail || 'Graceful lifecycle shutdown completed.', undefined, nowMs);
      return this.getSnapshot(nowMs);
    }

    this.mode = this.muted ? 'MUTED' : this.paused ? 'PAUSED' : 'STANDBY';

    if (
      this.mode === 'STANDBY' &&
      this.config.wakeWordEnabled &&
      this.companionLifecycleConnected &&
      this.micDeviceStatus === 'ready'
    ) {
      this.claimMicOwnership('companion_wake_word', {
        force: true,
        reason: 'Returned microphone ownership to local wake-word standby.',
        nowMs,
      });
    }

    const eventType: LifecycleEventType =
      reason === 'inactivity_timeout'
        ? 'inactivity_timeout'
        : reason === 'sleep_command'
          ? 'sleep_command'
          : 'lifecycle_state_changed';

    this.emit(
      eventType,
      detail || `Transitioned ${prevMode} -> ${this.mode} (${reason}).`,
      { from: prevMode, to: this.mode, reason },
      nowMs,
    );

    if (eventType !== 'lifecycle_state_changed') {
      this.emit(
        'lifecycle_state_changed',
        `Mode changed ${prevMode} -> ${this.mode}.`,
        { from: prevMode, to: this.mode, reason },
        nowMs,
      );
    }

    return this.getSnapshot(nowMs);
  }

  setMuted(muted: boolean, source = 'ui', nowMs = Date.now()): LifecycleSnapshot {
    this.muted = muted;
    this.config.micMuted = muted;
    const prev = this.mode;

    if (muted) {
      this.assistantSpeaking = false;
      this.micOwner = 'none';
      this.micLeaseId = null;
      this.mode = 'MUTED';
      this.emit(
        source === 'tray' ? 'tray_action' : 'lifecycle_state_changed',
        `Microphone muted (${source}); wake-word and live capture stopped.`,
        { action: 'mute', from: prev, to: this.mode },
        nowMs,
      );
    } else {
      this.mode = this.paused ? 'PAUSED' : 'STANDBY';
      if (
        this.mode === 'STANDBY' &&
        this.config.wakeWordEnabled &&
        this.companionLifecycleConnected &&
        this.micDeviceStatus === 'ready'
      ) {
        this.claimMicOwnership('companion_wake_word', { force: true, nowMs });
      }
      this.emit(
        source === 'tray' ? 'tray_action' : 'lifecycle_state_changed',
        `Microphone unmuted (${source}).`,
        { action: 'unmute', from: prev, to: this.mode },
        nowMs,
      );
    }
    return this.getSnapshot(nowMs);
  }

  setPaused(paused: boolean, source = 'ui', nowMs = Date.now()): LifecycleSnapshot {
    this.paused = paused;
    const prev = this.mode;
    if (paused) {
      this.assistantSpeaking = false;
      if (this.micOwner !== 'none') {
        this.micOwner = 'none';
        this.micLeaseId = null;
      }
      this.mode = 'PAUSED';
      this.emit(
        source === 'tray' ? 'tray_action' : 'lifecycle_state_changed',
        `OPHION disabled (${source}).`,
        { action: 'pause', from: prev, to: this.mode },
        nowMs,
      );
    } else {
      this.mode = this.muted ? 'MUTED' : 'STANDBY';
      if (
        this.mode === 'STANDBY' &&
        this.config.wakeWordEnabled &&
        this.companionLifecycleConnected &&
        this.micDeviceStatus === 'ready'
      ) {
        this.claimMicOwnership('companion_wake_word', { force: true, nowMs });
      }
      this.emit(
        source === 'tray' ? 'tray_action' : 'lifecycle_state_changed',
        `OPHION enabled (${source}).`,
        { action: 'resume', from: prev, to: this.mode },
        nowMs,
      );
    }
    return this.getSnapshot(nowMs);
  }

  handlePowerEvent(
    kind: 'suspend' | 'resume',
    detail?: string,
    nowMs = Date.now(),
  ): LifecycleSnapshot {
    if (kind === 'suspend') {
      this.assistantSpeaking = false;
      this.micOwner = 'none';
      this.micLeaseId = null;
      this.mode = 'RECOVERING';
      this.emit(
        'power_suspend',
        detail || 'System sleep/suspend detected; pausing audio streams cleanly.',
        undefined,
        nowMs,
      );
    } else {
      this.lastPowerResumeAt = nowMs;
      this.wakeWordSuppressedUntil = nowMs + this.config.postSpeechCooldownMs;
      this.mode = this.muted ? 'MUTED' : this.paused ? 'PAUSED' : 'STANDBY';
      if (
        this.mode === 'STANDBY' &&
        this.config.wakeWordEnabled &&
        this.companionLifecycleConnected &&
        this.micDeviceStatus === 'ready'
      ) {
        this.claimMicOwnership('companion_wake_word', {
          force: true,
          reason: 'Re-acquired standby wake-word stream after Windows wake/resume.',
          nowMs,
        });
      }
      this.emit(
        'power_resume',
        detail || 'System resumed from sleep; audio and service health recovered to standby.',
        undefined,
        nowMs,
      );
    }
    return this.getSnapshot(nowMs);
  }

  handleMicDeviceEvent(
    status: 'lost' | 'restored',
    detail?: string,
    nowMs = Date.now(),
  ): LifecycleSnapshot {
    if (status === 'lost') {
      this.micDeviceStatus = 'disconnected';
      this.lastError = detail || 'Microphone input device disconnected.';
      this.assistantSpeaking = false;
      if (this.micOwner !== 'none') {
        this.micOwner = 'none';
        this.micLeaseId = null;
      }
      if (
        this.mode === 'LISTENING_ACTIVE' ||
        this.mode === 'CONVERSING' ||
        this.mode === 'SPEAKING'
      ) {
        this.mode = 'RECOVERING';
      }
      this.emit('mic_device_lost', this.lastError, undefined, nowMs);
    } else {
      this.micDeviceStatus = 'ready';
      this.lastError = null;
      if (this.mode === 'RECOVERING') {
        this.mode = this.muted ? 'MUTED' : this.paused ? 'PAUSED' : 'STANDBY';
      }
      if (
        this.mode === 'STANDBY' &&
        this.config.wakeWordEnabled &&
        this.companionLifecycleConnected
      ) {
        this.claimMicOwnership('companion_wake_word', {
          force: true,
          reason: 'Restored wake-word standby after microphone reconnection.',
          nowMs,
        });
      }
      this.emit(
        'mic_device_restored',
        detail || 'Microphone device restored and ready.',
        undefined,
        nowMs,
      );
    }
    return this.getSnapshot(nowMs);
  }

  handleNetworkEvent(
    online: boolean,
    detail?: string,
    nowMs = Date.now(),
  ): LifecycleSnapshot {
    this.networkOnline = online;
    if (!online) {
      this.lastError =
        detail || 'Network connection interrupted; local wake-word standby remains offline-safe.';
      this.emit('network_offline', this.lastError, undefined, nowMs);
    } else {
      if (this.lastError?.includes('Network')) {
        this.lastError = null;
      }
      this.emit(
        'network_restored',
        detail || 'Network connectivity restored.',
        undefined,
        nowMs,
      );
    }
    return this.getSnapshot(nowMs);
  }

  dispose(): LifecycleSnapshot {
    return this.enterStandby('shutdown', 'Server shutting down lifecycle manager.');
  }
}

export class ProcessLockGuard {
  private readonly lockPath: string;
  private acquired = false;

  constructor(lockPath?: string) {
    this.lockPath =
      lockPath ?? path.join(os.tmpdir(), 'project-x-server-instance.lock');
  }

  private static isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'EPERM';
    }
  }

  async acquire(): Promise<{ acquired: boolean; existingPid?: number; lockPath: string }> {
    await fs.mkdir(path.dirname(this.lockPath), { recursive: true });
    try {
      const existingRaw = await fs.readFile(this.lockPath, 'utf-8');
      const parsed = JSON.parse(existingRaw) as { pid?: number };
      if (
        typeof parsed.pid === 'number' &&
        parsed.pid !== process.pid &&
        ProcessLockGuard.isPidAlive(parsed.pid)
      ) {
        return {
          acquired: false,
          existingPid: parsed.pid,
          lockPath: this.lockPath,
        };
      }
    } catch {
      // No valid existing lock
    }

    await fs.writeFile(
      this.lockPath,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf-8',
    );
    this.acquired = true;
    return { acquired: true, lockPath: this.lockPath };
  }

  async release(): Promise<void> {
    if (!this.acquired) return;
    this.acquired = false;
    try {
      const raw = await fs.readFile(this.lockPath, 'utf-8');
      const parsed = JSON.parse(raw) as { pid?: number };
      if (parsed.pid === process.pid) {
        await fs.unlink(this.lockPath);
      }
    } catch {
      // Ignore cleanup race
    }
  }
}

export const defaultLifecycleCoordinator = new LifecycleCoordinator();
