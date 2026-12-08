import { sanitizeForCloudProvider } from './privacy.ts';
import { detectPromptInjectionSignals, sanitizeUntrustedExternalText } from '../agent/permissions.ts';

const fileReference = /^files?_[A-Za-z0-9_-]{32}$/;
type Candidate = { reference?: string; name?: string; parentLabel?: string };
type FileSelection = { collection: string; candidates: Candidate[]; partial: boolean; recordedAt: number; activeReference?: string };
const selections = new Map<string, FileSelection>();

export function rememberFileSelection(session: string, data: Record<string, unknown>) {
  const items = data.matches ?? data.entries;
  if (typeof data.collection !== 'string' || !fileReference.test(data.collection) || !Array.isArray(items)) return;
  selections.delete(session);
  selections.set(session, {
    collection: data.collection, candidates: items.slice(0, 12), partial: data.partial === true, recordedAt: Date.now(),
  });
  if (selections.size > 200) selections.delete(selections.keys().next().value!);
}

export function forgetFileSelection(session: string) {
  selections.delete(session);
}

export function clearFileSelections() {
  selections.clear();
}

export function recentFileSelection(session: string): FileSelection | undefined {
  const selection = selections.get(session);
  if (selection && Date.now() - selection.recordedAt < 300_000) return selection;
  if (selection) selections.delete(session);
  return undefined;
}

export function selectFileReference(session: string, reference: unknown): void {
  const selection = recentFileSelection(session);
  if (selection && typeof reference === 'string' && reference.startsWith('file_') && fileReference.test(reference)) {
    selection.activeReference = reference;
  }
}

export function describeFileSelection(session: string, args: Record<string, unknown>): string | undefined {
  const selection = recentFileSelection(session);
  const candidate = args.reference === selection?.collection && typeof args.ordinal === 'number'
    ? selection?.candidates[args.ordinal - 1]
    : selection?.candidates.find((item) => item.reference === args.reference);
  if (!candidate?.name) return undefined;
  return candidate.parentLabel ? `${candidate.name} (${candidate.parentLabel})` : candidate.name;
}

export function summarizeFileDiscovery(data: Record<string, unknown>): string[] {
  const items = data.matches ?? data.entries;
  const lines = Array.isArray(items) ? items.map((item, index) =>
    `${index + 1}. ${String(item.name ?? 'Unnamed item')}${item.parentLabel ? ` (${String(item.parentLabel)})` : ''}${
      item.retrievalEvidence?.location !== undefined ? ` [${item.retrievalEvidence.locationUnit} ${item.retrievalEvidence.location}]` : ''}`) : [];
  if (Array.isArray(data.groups) && data.groups.length) {
    lines.unshift(...data.groups.map((group) => `${group.label || 'No extension'}: ${group.observedCount} observed`));
  }
  if (typeof data.completeMatchCount === 'number') lines.unshift(`${data.completeMatchCount} matching items in the searched scope.`);
  else if (typeof data.observedMatchCount === 'number') lines.unshift(`${data.observedMatchCount} observed matches. Coverage is partial.`);
  const retrieval = data.retrieval as Record<string, unknown> | undefined;
  if (retrieval?.state === 'unavailable') lines.unshift('Content retrieval was unavailable. Any results are filename or metadata matches.');
  else if (retrieval?.reason === 'digup_keyword_fallback') lines.unshift('Meaning search was unavailable. Content matches used keywords.');
  if (retrieval?.projectionLimited === true) lines.unshift('Content search covered a bounded subset of the index. Narrow the folder, date, or file type if needed.');
  return lines;
}

export function safeFileLabel(value: unknown, max = 160): string {
  if (typeof value !== 'string') return '';
  const clean = sanitizeForCloudProvider(value).sanitizedText.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max);
  return detectPromptInjectionSignals(clean).length ? '[filename withheld]' : clean;
}

export function safeFileDiscovery(tool: string, data: Record<string, unknown>,
  options: { allowPassages?: boolean; knownSecrets?: string[] } = {}): Record<string, unknown> {
  const allowed = [
    'verified', 'outcome', 'extractionStatus', 'kind', 'extension', 'rootKey', 'sizeBytes', 'availability',
    'createdAt', 'modifiedAt', 'identityConfidence', 'observedAt', 'totalEntries', 'totalMatches',
    'observedMatchCount', 'completeMatchCount', 'partial', 'truncated', 'nextOffset', 'catalogLimited',
    'dispatched', 'format', 'charCount', 'strategy', 'charOffset', 'nextCharOffset', 'pageCount', 'startPage', 'endPage', 'nextPage',
  ];
  const projected: Record<string, unknown> = {};
  for (const key of allowed) {
    if (['string', 'number', 'boolean'].includes(typeof data[key]) || data[key] === null) projected[key] = data[key];
  }
  for (const key of ['reference', 'collection', 'parentReference']) {
    if (typeof data[key] === 'string' && fileReference.test(data[key])) projected[key] = data[key];
  }
  if (typeof data.name === 'string') projected.name = safeFileLabel(data.name);
  if (data.retrieval && typeof data.retrieval === 'object') {
    const { provider, state, mode, reason, projectionLimited } = data.retrieval as Record<string, unknown>;
    if (provider === 'digup') projected.retrieval = { provider, state, mode, reason, projectionLimited: projectionLimited === true };
  }
  if (data.provider === 'digup' && data.retrievalEvidence && typeof data.retrievalEvidence === 'object') {
    const raw = data.retrievalEvidence as Record<string, unknown>;
    const evidence: Record<string, unknown> = {
      mediaKind: safeFileLabel(raw.mediaKind, 32),
      segmentKind: safeFileLabel(raw.segmentKind, 32),
    };
    for (const key of ['score', 'semanticZ', 'cosine', 'keywordRank', 'location', 'locationEnd', 'focusLine']) {
      if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) evidence[key] = raw[key];
    }
    if (evidence.location !== undefined) {
      evidence.locationUnit = raw.mediaKind === 'pdf' ? 'page' :
        ['audio', 'video'].includes(String(raw.mediaKind)) ? 'seconds' : raw.focusLine !== undefined ? 'line' : 'segment';
    }
    if (options.allowPassages && typeof raw.passage === 'string') {
      const clean = sanitizeForCloudProvider(raw.passage, options.knownSecrets).sanitizedText;
      evidence.passage = sanitizeUntrustedExternalText(clean, 'digup-passage', 1600).wrappedText;
    }
    projected.retrievalEvidence = evidence;
  }
  if (Array.isArray(data.coverage)) {
    projected.coverage = data.coverage.slice(0, 32).map(({ state, reason }, i) => ({ scopeNumber: i + 1, state, reason }));
  }
  if (Array.isArray(data.groups)) {
    projected.groups = data.groups.slice(0, 20).map(({ label, observedCount }) => ({
      label: safeFileLabel(typeof label === 'string' ? label.split(/[\\/]/).at(-1) : label),
      observedCount,
    }));
  }
  const candidates = tool === 'win_list_folder' ? 'entries' : 'matches';
  if (Array.isArray(data[candidates])) {
    projected[candidates] = (data[candidates] as Array<Record<string, unknown>>).slice(0, 12).map((candidate, i) => ({
      ...safeFileDiscovery('', candidate, options),
      parentLabel: safeFileLabel(typeof candidate.parent === 'string' ? candidate.parent.split(/[\\/]/).at(-1) : ''),
      ordinal: i + 1,
      category: candidate.category,
      provider: candidate.provider,
    }));
    projected.presentedCount = (projected[candidates] as unknown[]).length;
    if ((data[candidates] as unknown[]).length > 12 && candidates === 'matches') {
      projected.nextOffset = (typeof data.resultOffset === 'number' ? data.resultOffset : 0) + 12;
    }
  }
  return projected;
}
