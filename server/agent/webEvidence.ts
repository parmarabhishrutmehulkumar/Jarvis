import type { GroundingMetadata } from '@google/genai';

export function groundedWebEvidence(metadata: GroundingMetadata | undefined) {
  const sources = new Map<string, { title: string; url: string; snippets: string[] }>();
  const supportedClaims: string[] = [];
  for (const support of metadata?.groundingSupports ?? []) {
    const claim = support.segment?.text?.trim();
    if (!claim) continue;
    const references: number[] = [];
    for (const index of support.groundingChunkIndices ?? []) {
      const source = metadata?.groundingChunks?.[index]?.web;
      if (!source?.uri) continue;
      let url: URL;
      try { url = new URL(source.uri); } catch { continue; }
      if (url.protocol !== 'https:' || url.username || url.password) continue;
      let evidence = sources.get(url.href);
      if (!evidence) {
        if (sources.size >= 8) continue;
        evidence = { title: (source.title || url.hostname).slice(0, 180), url: url.href, snippets: [] };
        sources.set(url.href, evidence);
      }
      const snippet = claim.slice(0, 500);
      if (evidence.snippets.length < 3 && !evidence.snippets.includes(snippet)) evidence.snippets.push(snippet);
      references.push([...sources.keys()].indexOf(url.href) + 1);
    }
    if (references.length) supportedClaims.push(`${claim.slice(0, 1000)} [${Array.from(new Set(references)).join(', ')}]`);
  }
  return { sources: [...sources.values()], findings: [...new Set(supportedClaims)].join('\n') };
}
