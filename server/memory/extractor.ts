import {
  isExplicitlyPrivateText,
  sanitizeForCloudProvider,
} from '../context/privacy.ts';
import {
  forgetMemoriesByQuery,
  incrementAutoExtractedCount,
  upsertMemoryIntelligently,
  type UpsertMemoryCandidate,
} from './engine.ts';

export type ExplicitMemoryCommand =
  | {
      kind: 'remember';
      title: string;
      content: string;
      sensitivity: 'standard' | 'private';
      category: UpsertMemoryCandidate['category'];
      memoryType: UpsertMemoryCandidate['memoryType'];
      projectName?: string;
      conflictKey?: string;
    }
  | {
      kind: 'forget';
      query: string;
    };

const REMEMBER_CMD_RE =
  /^(?:please\s+)?(?:remember\s+(?:that\s+)?|save\s+to\s+memory\s*:\s*|yaad\s+rakho\s+(?:ke\s+)?|yaad\s+rakhje\s+(?:ke\s+)?|યાદ\s+રાખજો\s*(?:કે\s*)?|याद\s+रखो\s*(?:कि\s*)?)(.+)$/is;

const FORGET_CMD_RE =
  /^(?:please\s+)?(?:forget\s+(?:about\s+|that\s+)?|delete\s+memory\s+(?:about\s+)?|bhool\s+jao\s+|bhuli\s+ja\s+|ભૂલી\s+જાઓ\s+|भूल\s+जाओ\s+)(.+)$/is;

function deriveSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
}

function classifyCandidateMeta(text: string): {
  category: UpsertMemoryCandidate['category'];
  memoryType: UpsertMemoryCandidate['memoryType'];
  projectName?: string;
  conflictKey?: string;
} {
  const lower = text.toLowerCase();

  // Preferred language
  if (/\b(prefer|preferred|language|respond in|speak in)\b/i.test(lower) && /\b(english|hindi|gujarati|hinglish|gujlish)\b/i.test(lower)) {
    return {
      category: 'preference',
      memoryType: 'semantic',
      conflictKey: 'pref:language',
    };
  }

  // Preferred style / tone
  if (/\b(prefer|always keep|briefing style|format|concise|bullet)\b/i.test(lower)) {
    return {
      category: 'preference',
      memoryType: 'semantic',
      conflictKey: `pref:${deriveSlug(text.slice(0, 36))}`,
    };
  }

  // Project knowledge
  const projMatch = text.match(
    /\b[Pp]roject\s+([A-Z][A-Za-z0-9_-]*(?:\s+[A-Z][A-Za-z0-9_-]*)?)/,
  );
  if (projMatch?.[1]) {
    const projectName = projMatch[1].trim();
    const topicPart = lower.includes('port')
      ? 'port'
      : lower.includes('branch')
        ? 'branch'
        : lower.includes('stack') || lower.includes('database')
          ? 'stack'
          : deriveSlug(text.slice(0, 32));
    return {
      category: 'project',
      memoryType: 'semantic',
      projectName,
      conflictKey: `project:${deriveSlug(projectName)}:${topicPart}`,
    };
  }

  // Decisions
  if (/\b(we decided|i decided|decision|chose|settled on|finalized|taraf thi nakki)\b/i.test(lower)) {
    return {
      category: 'decision',
      memoryType: 'episodic',
      conflictKey: `decision:${deriveSlug(text.slice(0, 40))}`,
    };
  }

  // Procedures / workflows
  if (/\b(always\s+\w+\s+before|workflow|procedure|whenever i|steps to|checklist|rule:)\b/i.test(lower)) {
    return {
      category: 'procedure',
      memoryType: 'procedural',
      conflictKey: `procedure:${deriveSlug(text.slice(0, 40))}`,
    };
  }

  return {
    category: 'fact',
    memoryType: 'semantic',
    conflictKey: `fact:${deriveSlug(text.slice(0, 36))}`,
  };
}

export function parseExplicitMemoryCommand(
  prompt: string,
): ExplicitMemoryCommand | null {
  const trimmed = prompt.trim();
  if (!trimmed) return null;

  const forgetMatch = trimmed.match(FORGET_CMD_RE);
  if (forgetMatch?.[1]) {
    const query = forgetMatch[1].trim().replace(/[.?!]+$/, '');
    if (query.length >= 2) {
      return { kind: 'forget', query };
    }
  }

  const rememberMatch = trimmed.match(REMEMBER_CMD_RE);
  if (rememberMatch?.[1]) {
    const rawBody = rememberMatch[1].trim();
    if (rawBody.length < 3) return null;

    const sensitivity: 'standard' | 'private' = isExplicitlyPrivateText(trimmed)
      ? 'private'
      : 'standard';

    const cleanBody = rawBody
      .replace(/\[(private|local-only|confidential|secret)\]/gi, '')
      .trim();

    const meta = classifyCandidateMeta(cleanBody);
    const title =
      cleanBody.length > 52
        ? `${cleanBody.slice(0, 49).trim()}...`
        : cleanBody;

    return {
      kind: 'remember',
      title,
      content: cleanBody,
      sensitivity,
      category: meta.category,
      memoryType: meta.memoryType,
      projectName: meta.projectName,
      conflictKey: meta.conflictKey,
    };
  }

  return null;
}

export async function executeExplicitMemoryCommand(
  cmd: ExplicitMemoryCommand,
): Promise<{
  summaryText: string;
  sensitivity: 'standard' | 'private';
  action: string;
}> {
  if (cmd.kind === 'forget') {
    const outcome = await forgetMemoriesByQuery(cmd.query);
    return {
      sensitivity: 'standard',
      action: outcome.forgottenCount > 0 ? 'forgotten' : 'not_found',
      summaryText:
        outcome.forgottenCount > 0
          ? `Forgot ${outcome.forgottenCount} memory ${outcome.forgottenCount === 1 ? 'entry' : 'entries'}: ${outcome.forgottenTitles.join(', ')}.`
          : `No stored memory matched "${cmd.query}".`,
    };
  }

  const res = await upsertMemoryIntelligently({
    title: cmd.title,
    content: cmd.content,
    category: cmd.category,
    memoryType: cmd.memoryType,
    sensitivity: cmd.sensitivity,
    confidence: 'confirmed',
    certaintyScore: 1.0,
    importance: 5,
    source: 'user',
    projectName: cmd.projectName,
    conflictKey: cmd.conflictKey,
    tags: [cmd.category, cmd.memoryType ?? 'semantic'],
  });

  const locationNote =
    cmd.sensitivity === 'private'
      ? 'locally (marked Private · never disclosed to cloud providers)'
      : 'in persistent memory';

  return {
    sensitivity: cmd.sensitivity,
    action: res.action,
    summaryText:
      res.action === 'conflict_resolved'
        ? `Updated ${locationNote}: ${res.record.title} (superseded previous conflicting entry).`
        : res.action === 'deduplicated'
          ? `Confirmed existing memory ${locationNote}: ${res.record.title}.`
          : `Remembered ${locationNote}: ${res.record.title}.`,
  };
}

const EXTRACTION_PATTERNS: Array<{
  regex: RegExp;
  category: UpsertMemoryCandidate['category'];
  memoryType: UpsertMemoryCandidate['memoryType'];
  importance: number;
  titlePrefix: string;
  conflictKeyFn: (match: RegExpMatchArray) => string;
}> = [
  {
    regex: /\b(?:my|our)\s+(?:preferred|favorite)\s+language\s+is\s+([A-Za-z0-9\s,+-]{3,40})/i,
    category: 'preference',
    memoryType: 'semantic',
    importance: 4,
    titlePrefix: 'Preferred Language',
    conflictKeyFn: () => 'pref:language',
  },
  {
    regex: /\b(?:i prefer|always keep|please respond)\s+([^.!?]{8,100})/i,
    category: 'preference',
    memoryType: 'semantic',
    importance: 4,
    titlePrefix: 'User Preference',
    conflictKeyFn: (m) => `pref:${deriveSlug(m[1])}`,
  },
  {
    regex: /\b(?:my|our)\s+project\s+(?:codename\s+is\s+|name\s+is\s+)?([A-Z][A-Za-z0-9_-]*(?:\s+[A-Z][A-Za-z0-9_-]*)*)\b([^.!?]{0,110})/i,
    category: 'project',
    memoryType: 'semantic',
    importance: 4,
    titlePrefix: 'Project Knowledge',
    conflictKeyFn: (m) => `project:${deriveSlug(m[1])}:overview`,
  },
  {
    regex: /\b(?:we|i)\s+(?:decided|chose|agreed|finalized|settled)\s+(?:to\s+|on\s+)?([^.!?]{8,120})/i,
    category: 'decision',
    memoryType: 'episodic',
    importance: 4,
    titlePrefix: 'Past Decision',
    conflictKeyFn: (m) => `decision:${deriveSlug(m[1])}`,
  },
  {
    regex: /\b(?:always|make sure to|procedure is to)\s+([^.!?]{10,120})\s+(?:before|after|when)\s+([^.!?]{4,60})/i,
    category: 'procedure',
    memoryType: 'procedural',
    importance: 4,
    titlePrefix: 'Workflow Procedure',
    conflictKeyFn: (m) => `procedure:${deriveSlug(m[1])}`,
  },
];

const TRIVIAL_SMALL_TALK_RE =
  /^(hi|hello|hey|ok|okay|thanks|thank you|bye|kem cho|majama|namaste|shukriya|aabhar|good|cool|great)[!.\s]*$/i;

export async function extractLongTermMemoriesFromTurn(params: {
  userPrompt: string;
  assistantResponse: string;
  autoExtractEnabled: boolean;
  retentionDays?: number;
}): Promise<number> {
  if (!params.autoExtractEnabled) return 0;
  const trimmed = params.userPrompt.trim();
  if (trimmed.length < 16 || TRIVIAL_SMALL_TALK_RE.test(trimmed)) return 0;

  // Never auto-extract explicit private messages or explicit forget commands
  if (
    isExplicitlyPrivateText(trimmed) ||
    FORGET_CMD_RE.test(trimmed) ||
    REMEMBER_CMD_RE.test(trimmed)
  ) {
    return 0;
  }

  // Scrub secrets/PII before considering anything for cloud-eligible extraction
  const sanitized = sanitizeForCloudProvider(trimmed);
  const text = sanitized.sanitizedText;
  if (text.includes('[REDACTED_CREDENTIAL]') || text.includes('[REDACTED_KEY]') || text.includes('[REDACTED_SECRET]')) {
    return 0;
  }

  let extractedCount = 0;
  const seenKeys = new Set<string>();

  for (const rule of EXTRACTION_PATTERNS) {
    const match = text.match(rule.regex);
    if (!match) continue;
    const conflictKey = rule.conflictKeyFn(match);
    if (seenKeys.has(conflictKey)) continue;
    seenKeys.add(conflictKey);

    const fullPhrase = match[0].trim();
    if (fullPhrase.length < 10) continue;

    let expiresAt: string | null = null;
    if (
      rule.memoryType === 'episodic' &&
      params.retentionDays &&
      params.retentionDays > 0
    ) {
      expiresAt = new Date(
        Date.now() + params.retentionDays * 24 * 60 * 60 * 1000,
      ).toISOString();
    }

    const projectName =
      rule.category === 'project' && match[1] ? match[1].trim() : undefined;

    const outcome = await upsertMemoryIntelligently({
      title: `${rule.titlePrefix}: ${fullPhrase.slice(0, 44)}${fullPhrase.length > 44 ? '...' : ''}`,
      content: fullPhrase,
      category: rule.category,
      memoryType: rule.memoryType,
      sensitivity: 'standard',
      confidence: 'inferred',
      certaintyScore: 0.72,
      importance: rule.importance,
      source: 'auto_extracted',
      projectName,
      conflictKey,
      tags: ['auto', rule.category, rule.memoryType ?? 'semantic'],
      expiresAt,
    });

    if (outcome.action === 'created' || outcome.action === 'conflict_resolved') {
      extractedCount += 1;
      incrementAutoExtractedCount(1);
    }
  }

  return extractedCount;
}
