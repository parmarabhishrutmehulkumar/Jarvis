import {
  listMemories,
  listTasks,
  replaceMemories,
} from '../storage.ts';
import { upsertMemoryIntelligently } from './engine.ts';
import type {
  DurableMemoryStorageInterface,
  PersistentMemoryRecord,
  ProjectXMemoryExportBundle,
} from './types.ts';

export class LocalJsonDurableStorageAdapter
  implements DurableMemoryStorageInterface
{
  public readonly backendName =
    'Node.js Atomic JSON Store (data/project-x-store.json)';
  public readonly durableAcrossRestarts = true;
  public readonly requiresWindowsCompanionForOsSync = true;

  async readAllMemories(): Promise<PersistentMemoryRecord[]> {
    return listMemories();
  }

  async writeAllMemories(records: PersistentMemoryRecord[]): Promise<void> {
    await replaceMemories(records);
  }

  async exportBundle(options?: {
    includePrivate?: boolean;
  }): Promise<ProjectXMemoryExportBundle> {
    const includePrivate = options?.includePrivate !== false;
    const [allMemories, allTasks] = await Promise.all([
      listMemories(),
      listTasks(),
    ]);

    const memories = includePrivate
      ? allMemories
      : allMemories.filter((m) => m.sensitivity !== 'private');

    return {
      schemaVersion: '1.0',
      exportedAt: new Date().toISOString(),
      runtimeOrigin: 'project-x-web-server',
      companionTarget: 'windows-companion-pending',
      memories,
      tasks: allTasks,
      storageCapabilities: {
        activeLocalStore: this.backendName,
        durableAcrossRestarts: true,
        windowsCompanionConnected: false,
      },
    };
  }

  async importBundle(bundle: ProjectXMemoryExportBundle): Promise<{
    imported: number;
    skippedDuplicates: number;
    updated: number;
  }> {
    if (!bundle || bundle.schemaVersion !== '1.0' || !Array.isArray(bundle.memories)) {
      throw new Error('Invalid Project X memory export bundle.');
    }

    let imported = 0;
    let skippedDuplicates = 0;
    let updated = 0;

    for (const mem of bundle.memories) {
      if (!mem || typeof mem.title !== 'string' || typeof mem.content !== 'string') {
        continue;
      }
      const outcome = await upsertMemoryIntelligently({
        title: mem.title,
        content: mem.content,
        category: mem.category ?? 'context',
        memoryType: mem.memoryType ?? 'semantic',
        sensitivity: mem.sensitivity === 'private' ? 'private' : 'standard',
        confidence: mem.confidence ?? 'confirmed',
        certaintyScore: mem.certaintyScore ?? 1.0,
        importance: mem.importance ?? 3,
        source: 'imported',
        projectName: mem.projectName,
        tags: Array.isArray(mem.tags) ? mem.tags : [],
        conflictKey: mem.conflictKey,
        expiresAt: mem.expiresAt ?? null,
      });

      if (outcome.action === 'created') imported += 1;
      else if (outcome.action === 'conflict_resolved') updated += 1;
      else skippedDuplicates += 1;
    }

    return { imported, skippedDuplicates, updated };
  }
}

export const durableMemoryStorage = new LocalJsonDurableStorageAdapter();
