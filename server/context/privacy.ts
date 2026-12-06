import type { StoredMemory } from '../storage.ts';
import type { EnvironmentObservation } from './interfaces.ts';

export interface CloudSanitizationResult {
  sanitizedText: string;
  redactionsCount: number;
  redactedCategories: string[];
}

const PRIVATE_MARKER_RE =
  /\[(private|local-only|confidential|secret)\]|#(private|localonly|confidential)\b|\b(do not share with cloud|do not send to cloud|keep this private|local only memory)\b/i;

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const KNOWN_API_KEY_RE =
  /\b(?:AIza[0-9A-Za-z\-_]{16,}|gsk_[0-9A-Za-z]{16,}|sk-(?:proj-|live-|test-)?[0-9A-Za-z\-_]{16,}|gh[pousr]_[0-9A-Za-z]{16,}|xox[baprs]-[0-9A-Za-z\-]{10,}|AKIA[0-9A-Z]{16})\b/g;

const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9\-._~+/]{12,}=*/gi;

const CREDENTIAL_ASSIGN_RE =
  /\b(password|passcode|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|pin)\b(\s*(?:is|=|:)\s*)(["']?)([^\s"',;]{3,})\3/gi;

const CONNECTION_URI_RE =
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp):\/\/[^\s:@/]+:[^\s@/]+@[^\s]+/gi;

const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;

const CARD_RE = /\b(?:\d[ -]*?){13,19}\b/g;

const INDIAN_PAN_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/g;

const AADHAAR_RE = /\b\d{4}[ -]\d{4}[ -]\d{4}\b/g;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const PHONE_RE =
  /(?<![\w-])(?:\+?\d{1,3}[\s.-])?(?:\(\d{2,4}\)|\d{2,5})[\s.-]\d{3,5}[\s.-]\d{3,5}(?![\w-])/g;

function getRuntimeEnvSecrets(): string[] {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GROQ_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.DATABASE_URL,
    process.env.SESSION_SECRET,
  ];
  return candidates
    .map((v) => v?.trim() ?? '')
    .filter((v) => v.length >= 8);
}

export function isExplicitlyPrivateText(text: string): boolean {
  return PRIVATE_MARKER_RE.test(text);
}

export function sanitizeForCloudProvider(
  text: string,
  extraEnvSecrets: string[] = [],
): CloudSanitizationResult {
  if (!text) {
    return { sanitizedText: '', redactionsCount: 0, redactedCategories: [] };
  }

  let out = text;
  let redactionsCount = 0;
  const categories = new Set<string>();

  const applyReplace = (
    re: RegExp,
    category: string,
    replacer: string | ((...args: string[]) => string),
  ) => {
    out = out.replace(re, (...args) => {
      redactionsCount += 1;
      categories.add(category);
      return typeof replacer === 'function' ? replacer(...args) : replacer;
    });
  };

  // Exact runtime secret values never leave the server boundary
  const envSecrets = [...getRuntimeEnvSecrets(), ...extraEnvSecrets];
  for (const secret of envSecrets) {
    if (secret && out.includes(secret)) {
      const parts = out.split(secret);
      redactionsCount += parts.length - 1;
      categories.add('server_secret');
      out = parts.join('[REDACTED_SECRET]');
    }
  }

  applyReplace(PRIVATE_KEY_BLOCK_RE, 'private_key', '[REDACTED_PRIVATE_KEY]');
  applyReplace(CONNECTION_URI_RE, 'connection_uri', '[REDACTED_CONNECTION_URI]');
  applyReplace(KNOWN_API_KEY_RE, 'api_key', '[REDACTED_KEY]');
  applyReplace(BEARER_TOKEN_RE, 'bearer_token', (_m, prefix) => `${prefix}[REDACTED_TOKEN]`);
  applyReplace(
    CREDENTIAL_ASSIGN_RE,
    'credential',
    (_m, label, sep) => `${label}${sep}[REDACTED_CREDENTIAL]`,
  );
  applyReplace(SSN_RE, 'government_id', '[REDACTED_ID]');
  applyReplace(AADHAAR_RE, 'government_id', '[REDACTED_ID]');
  applyReplace(INDIAN_PAN_RE, 'government_id', '[REDACTED_ID]');
  applyReplace(CARD_RE, 'payment_card', (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) {
      redactionsCount -= 1;
      return match;
    }
    return '[REDACTED_CARD]';
  });
  applyReplace(EMAIL_RE, 'email', '[REDACTED_EMAIL]');
  applyReplace(PHONE_RE, 'phone', (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      redactionsCount -= 1;
      return match;
    }
    return '[REDACTED_PHONE]';
  });

  if (redactionsCount < 0) redactionsCount = 0;

  return {
    sanitizedText: out,
    redactionsCount,
    redactedCategories: Array.from(categories),
  };
}

export function filterCloudSafeMemories(memories: StoredMemory[]): {
  safeMemories: StoredMemory[];
  blockedCount: number;
  redactionsCount: number;
  redactedCategories: string[];
} {
  const safeMemories: StoredMemory[] = [];
  let blockedCount = 0;
  let redactionsCount = 0;
  const categories = new Set<string>();

  for (const item of memories) {
    if (
      item.sensitivity === 'private' ||
      isExplicitlyPrivateText(item.title) ||
      isExplicitlyPrivateText(item.content)
    ) {
      blockedCount += 1;
      continue;
    }

    const cleanTitle = sanitizeForCloudProvider(item.title);
    const cleanContent = sanitizeForCloudProvider(item.content);
    redactionsCount += cleanTitle.redactionsCount + cleanContent.redactionsCount;
    for (const c of cleanTitle.redactedCategories) categories.add(c);
    for (const c of cleanContent.redactedCategories) categories.add(c);

    safeMemories.push({
      ...item,
      title: cleanTitle.sanitizedText,
      content: cleanContent.sanitizedText,
    });
  }

  return {
    safeMemories,
    blockedCount,
    redactionsCount,
    redactedCategories: Array.from(categories),
  };
}

export function filterCloudSafeObservations(
  observations: EnvironmentObservation[],
): {
  safeObservations: EnvironmentObservation[];
  blockedCount: number;
  redactionsCount: number;
  redactedCategories: string[];
} {
  const safeObservations: EnvironmentObservation[] = [];
  let blockedCount = 0;
  let redactionsCount = 0;
  const categories = new Set<string>();

  for (const obs of observations) {
    if (obs.sensitivity === 'private' || isExplicitlyPrivateText(obs.summary)) {
      blockedCount += 1;
      continue;
    }
    const cleanLabel = sanitizeForCloudProvider(obs.label);
    const cleanSummary = sanitizeForCloudProvider(obs.summary);
    redactionsCount += cleanLabel.redactionsCount + cleanSummary.redactionsCount;
    for (const c of cleanLabel.redactedCategories) categories.add(c);
    for (const c of cleanSummary.redactedCategories) categories.add(c);

    safeObservations.push({
      ...obs,
      label: cleanLabel.sanitizedText,
      summary: cleanSummary.sanitizedText,
    });
  }

  return {
    safeObservations,
    blockedCount,
    redactionsCount,
    redactedCategories: Array.from(categories),
  };
}

export function sanitizeHistoryForCloud(
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
): {
  safeHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  blockedCount: number;
  redactionsCount: number;
  redactedCategories: string[];
} {
  const safeHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  let blockedCount = 0;
  let redactionsCount = 0;
  const categories = new Set<string>();

  for (const turn of history) {
    if (isExplicitlyPrivateText(turn.content)) {
      blockedCount += 1;
      safeHistory.push({
        role: turn.role,
        content: '[Private turn withheld from cloud provider context]',
      });
      continue;
    }
    const clean = sanitizeForCloudProvider(turn.content);
    redactionsCount += clean.redactionsCount;
    for (const c of clean.redactedCategories) categories.add(c);
    safeHistory.push({
      role: turn.role,
      content: clean.sanitizedText,
    });
  }

  return {
    safeHistory,
    blockedCount,
    redactionsCount,
    redactedCategories: Array.from(categories),
  };
}
