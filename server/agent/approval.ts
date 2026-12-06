import { createHash } from 'node:crypto';

export const APPROVAL_TTL_MS = 120_000;

export function approvalKey(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
    }
    return item;
  });
  return createHash('sha256').update(canonical ?? 'null').digest('hex');
}

export function approvalExpiresAt(requestedAt: string | number): number {
  const time = typeof requestedAt === 'string' ? Date.parse(requestedAt) : requestedAt;
  return Number.isFinite(time) ? time + APPROVAL_TTL_MS : 0;
}

export class ApprovalConflict extends Error {}
