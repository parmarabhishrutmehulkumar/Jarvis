import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';
import {
  MemoryConfidence,
  MemoryEntry,
  MemoryType,
} from '../types/assistant';

const CATEGORY_OPTIONS: Array<{ id: MemoryEntry['category']; label: string }> = [
  { id: 'context', label: 'Context' },
  { id: 'preference', label: 'Preference' },
  { id: 'fact', label: 'Fact' },
  { id: 'project', label: 'Project' },
  { id: 'decision', label: 'Decision' },
  { id: 'procedure', label: 'Procedure' },
];

const TYPE_OPTIONS: Array<{ id: MemoryType; label: string }> = [
  { id: 'semantic', label: 'Semantic (Facts & Prefs)' },
  { id: 'episodic', label: 'Episodic (Events & Decisions)' },
  { id: 'procedural', label: 'Procedural (Workflows)' },
];

export function MemoryView() {
  const {
    memories,
    memoryMetrics,
    addMemory,
    editMemory,
    searchMemories,
    exportMemories,
    importMemoriesBundle,
    runMemoryMaintenance,
    removeMemory,
  } = useAssistant();

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState<MemoryEntry['category']>('context');
  const [memoryType, setMemoryType] = useState<MemoryType>('semantic');
  const [sensitivity, setSensitivity] =
    useState<NonNullable<MemoryEntry['sensitivity']>>('standard');
  const [importance, setImportance] = useState<number>(3);
  const [projectName, setProjectName] = useState('');
  const [expiresInDays, setExpiresInDays] = useState<number>(0);

  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | MemoryType>('all');
  const [rankedResults, setRankedResults] = useState<MemoryEntry[] | null>(null);
  const [searchMeta, setSearchMeta] = useState<{
    latencyMs: number;
    tokenEstimate: number;
    usedSemantic: boolean;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editCategory, setEditCategory] =
    useState<MemoryEntry['category']>('context');
  const [editType, setEditType] = useState<MemoryType>('semantic');
  const [editImportance, setEditImportance] = useState<number>(3);
  const [editSensitivity, setEditSensitivity] =
    useState<'standard' | 'private'>('standard');
  const [editConfidence, setEditConfidence] =
    useState<MemoryConfidence>('confirmed');

  const importInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const cleanQuery = query.trim();
    if (!cleanQuery) {
      setRankedResults(null);
      setSearchMeta(null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchMemories(cleanQuery, {
        memoryType: typeFilter === 'all' ? undefined : typeFilter,
      })
        .then((res) => {
          if (cancelled) return;
          setRankedResults(res.items);
          setSearchMeta({
            latencyMs: res.retrievalLatencyMs,
            tokenEstimate: res.tokenEstimate,
            usedSemantic: res.usedSemanticEmbeddings,
          });
        })
        .catch(() => undefined);
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, typeFilter, memories, searchMemories]);

  const displayedMemories = useMemo(() => {
    const base = rankedResults ?? memories;
    if (typeFilter === 'all') return base;
    return base.filter((m) => (m.memoryType ?? 'semantic') === typeFilter);
  }, [memories, rankedResults, typeFilter]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !content.trim() || saving) return;
    setSaving(true);
    try {
      await addMemory({
        title: title.trim(),
        content: content.trim(),
        category,
        memoryType,
        sensitivity,
        importance,
        projectName: projectName.trim() || undefined,
        expiresInDays: expiresInDays > 0 ? expiresInDays : undefined,
      });
      setTitle('');
      setContent('');
      setProjectName('');
      setSensitivity('standard');
      setImportance(3);
      setExpiresInDays(0);
      setStatusNotice('Memory saved to durable local store.');
    } finally {
      setSaving(false);
    }
  };

  const beginEdit = (item: MemoryEntry) => {
    setEditingId(item.id);
    setEditTitle(item.title);
    setEditContent(item.content);
    setEditCategory(item.category);
    setEditType(item.memoryType ?? 'semantic');
    setEditImportance(item.importance ?? 3);
    setEditSensitivity(item.sensitivity ?? 'standard');
    setEditConfidence(item.confidence ?? 'confirmed');
  };

  const saveEdit = async (id: string) => {
    if (!editTitle.trim() || !editContent.trim()) return;
    await editMemory(id, {
      title: editTitle.trim(),
      content: editContent.trim(),
      category: editCategory,
      memoryType: editType,
      importance: editImportance,
      sensitivity: editSensitivity,
      confidence: editConfidence,
    });
    setEditingId(null);
    setStatusNotice('Memory updated.');
  };

  const handleExport = async (excludePrivate: boolean) => {
    const bundle = await exportMemories(excludePrivate);
    const blob = new Blob([JSON.stringify(bundle, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `project-x-memory-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setStatusNotice(
      excludePrivate
        ? 'Exported standard memories (private entries excluded).'
        : 'Exported full durable memory bundle.',
    );
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const summary = await importMemoriesBundle(parsed);
      setStatusNotice(
        `Imported ${summary.imported} new, updated ${summary.updated}, skipped ${summary.skippedDuplicates} duplicates.`,
      );
    } catch (err) {
      setStatusNotice(
        err instanceof Error ? err.message : 'Failed to import memory bundle.',
      );
    }
  };

  const handleMaintenance = async () => {
    const res = await runMemoryMaintenance();
    setStatusNotice(
      `Maintenance complete: pruned ${res.expiredPruned} expired entries (${res.remainingCount} active remaining).`,
    );
  };

  return (
    <section className="max-w-4xl mx-auto px-6 py-10">
      <header className="pb-6 border-b border-white/10 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-medium tracking-tight text-white">
            Memory Store
          </h1>
          <p className="text-sm text-zinc-400 mt-1">
            Persistent semantic, episodic, and procedural intelligence stored durably on the local server.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleExport(true)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-white/12 text-xs text-zinc-300 hover:border-white/35 cursor-pointer"
            title="Export standard memories as JSON"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export JSON</span>
          </button>
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-white/12 text-xs text-zinc-300 hover:border-white/35 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Import</span>
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(e) => void handleImportFile(e)}
          />
          <button
            type="button"
            onClick={() => void handleMaintenance()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-white/12 text-xs text-zinc-300 hover:border-white/35 cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Prune Expired</span>
          </button>
          <span className="text-xs font-mono text-zinc-400 tabular-nums ml-1">
            {memories.length} active
          </span>
        </div>
      </header>

      {memoryMetrics && (
        <div className="py-3 border-b border-white/10 flex flex-wrap items-center gap-x-5 gap-y-1 text-[11px] font-mono text-zinc-500">
          <span>
            Retrievals:{' '}
            <span className="text-zinc-300 tabular-nums">
              {memoryMetrics.retrievalCount}
            </span>
          </span>
          <span>
            Avg Latency:{' '}
            <span className="text-zinc-300 tabular-nums">
              {memoryMetrics.avgRetrievalLatencyMs} ms
            </span>
          </span>
          <span>
            Last Tokens:{' '}
            <span className="text-zinc-300 tabular-nums">
              {memoryMetrics.lastMemoryTokensUsed}
            </span>
          </span>
          <span>
            Auto-Extracted:{' '}
            <span className="text-zinc-300 tabular-nums">
              {memoryMetrics.autoExtractedCount}
            </span>
          </span>
          <span>
            Conflicts Resolved:{' '}
            <span className="text-zinc-300 tabular-nums">
              {memoryMetrics.conflictsResolvedCount}
            </span>
          </span>
          <span>
            Deduped:{' '}
            <span className="text-zinc-300 tabular-nums">
              {memoryMetrics.deduplicatedCount}
            </span>
          </span>
        </div>
      )}

      {statusNotice && (
        <div className="mt-4 px-3.5 py-2 rounded-lg bg-zinc-950 border border-white/15 flex items-center justify-between text-xs text-zinc-300">
          <span>{statusNotice}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            className="text-zinc-500 hover:text-white cursor-pointer"
            aria-label="Dismiss notice"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Add entry form */}
      <form
        onSubmit={handleAdd}
        className="mt-6 pb-8 border-b border-white/10 space-y-4"
      >
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div className="md:col-span-2">
            <label
              htmlFor="memory-title"
              className="block text-xs text-zinc-400 mb-1.5"
            >
              Label
            </label>
            <input
              id="memory-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Project Alpha Architecture or Preferred Language"
              className="w-full h-10 px-3.5 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
            />
          </div>
          <div>
            <label
              htmlFor="memory-category"
              className="block text-xs text-zinc-400 mb-1.5"
            >
              Category
            </label>
            <select
              id="memory-category"
              value={category}
              onChange={(e) =>
                setCategory(e.target.value as MemoryEntry['category'])
              }
              className="w-full h-10 px-3 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white focus:outline-none focus:border-white/40"
            >
              {CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="memory-type"
              className="block text-xs text-zinc-400 mb-1.5"
            >
              Memory Tier
            </label>
            <select
              id="memory-type"
              value={memoryType}
              onChange={(e) => setMemoryType(e.target.value as MemoryType)}
              className="w-full h-10 px-3 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white focus:outline-none focus:border-white/40"
            >
              {TYPE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label
            htmlFor="memory-content"
            className="block text-xs text-zinc-400 mb-1.5"
          >
            Content
          </label>
          <textarea
            id="memory-content"
            rows={2}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Store confirmed facts, preferences, decisions, or workflow steps."
            className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40 resize-y"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <select
              aria-label="Cloud privacy level"
              value={sensitivity}
              onChange={(e) =>
                setSensitivity(e.target.value as 'standard' | 'private')
              }
              className="h-8 px-2.5 rounded-lg bg-zinc-950 border border-white/14 text-xs text-white focus:outline-none focus:border-white/40"
            >
              <option value="standard">Standard (Context Eligible)</option>
              <option value="private">Private (Local-Only)</option>
            </select>

            <select
              aria-label="Importance"
              value={importance}
              onChange={(e) => setImportance(Number(e.target.value))}
              className="h-8 px-2.5 rounded-lg bg-zinc-950 border border-white/14 text-xs text-white focus:outline-none focus:border-white/40"
            >
              <option value={5}>Importance 5 (Critical)</option>
              <option value={4}>Importance 4 (High)</option>
              <option value={3}>Importance 3 (Normal)</option>
              <option value={2}>Importance 2 (Low)</option>
              <option value={1}>Importance 1 (Minimal)</option>
            </select>

            <select
              aria-label="Expiration window"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(Number(e.target.value))}
              className="h-8 px-2.5 rounded-lg bg-zinc-950 border border-white/14 text-xs text-white focus:outline-none focus:border-white/40"
            >
              <option value={0}>No Expiration</option>
              <option value={7}>Expires in 7 days</option>
              <option value={30}>Expires in 30 days</option>
              <option value={90}>Expires in 90 days</option>
            </select>

            <input
              type="text"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder="Project (optional)"
              aria-label="Project name"
              className="h-8 w-36 px-2.5 rounded-lg bg-zinc-950 border border-white/14 text-xs text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
            />
          </div>

          <button
            type="submit"
            disabled={!title.trim() || !content.trim() || saving}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-white text-black text-xs font-medium hover:bg-zinc-200 disabled:bg-zinc-800 disabled:text-zinc-500 transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Save Memory</span>
          </button>
        </div>
      </form>

      {/* Search + type filter + list */}
      <div className="mt-6">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
          <div className="relative flex-1 min-w-60 max-w-md">
            <Search
              className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Semantic & keyword memory search..."
              aria-label="Search saved memory"
              className="w-full h-9 pl-9 pr-3 rounded-lg bg-zinc-950 border border-white/12 text-xs text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/35"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(['all', 'semantic', 'episodic', 'procedural'] as const).map(
              (tier) => (
                <button
                  key={tier}
                  type="button"
                  onClick={() => setTypeFilter(tier)}
                  className={`px-3 py-1.5 rounded-lg text-xs capitalize border transition-colors cursor-pointer ${
                    typeFilter === tier
                      ? 'bg-white text-black border-white'
                      : 'bg-zinc-950 text-zinc-400 border-white/12 hover:text-white'
                  }`}
                >
                  {tier}
                </button>
              ),
            )}
          </div>
        </div>

        {searchMeta && (
          <div className="mb-4 text-[11px] font-mono text-zinc-500">
            Ranked search · {searchMeta.latencyMs} ms · ~{searchMeta.tokenEstimate} tok ·{' '}
            {searchMeta.usedSemantic ? 'vector + local semantic' : 'local semantic + lexical + recency + importance'}
          </div>
        )}

        {displayedMemories.length === 0 ? (
          <div className="py-12 text-center border border-dashed border-white/10 rounded-xl">
            <p className="text-sm text-zinc-400">
              {memories.length === 0
                ? 'No memory entries recorded yet. Try typing "Remember ..." or add one above.'
                : 'No memory entries match your current search or filter.'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-white/10">
            {displayedMemories.map((item) => {
              const isEditing = editingId === item.id;
              return (
                <li key={item.id} className="py-4">
                  {isEditing ? (
                    <div className="space-y-3 bg-zinc-950/80 border border-white/15 rounded-xl p-4">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <input
                          type="text"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          className="h-9 px-3 rounded-lg bg-black border border-white/15 text-xs text-white"
                        />
                        <select
                          value={editCategory}
                          onChange={(e) =>
                            setEditCategory(e.target.value as MemoryEntry['category'])
                          }
                          className="h-9 px-2.5 rounded-lg bg-black border border-white/15 text-xs text-white"
                        >
                          {CATEGORY_OPTIONS.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <select
                          value={editType}
                          onChange={(e) => setEditType(e.target.value as MemoryType)}
                          className="h-9 px-2.5 rounded-lg bg-black border border-white/15 text-xs text-white"
                        >
                          {TYPE_OPTIONS.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.id}
                            </option>
                          ))}
                        </select>
                      </div>
                      <textarea
                        rows={2}
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg bg-black border border-white/15 text-xs text-white"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <select
                            value={editConfidence}
                            onChange={(e) =>
                              setEditConfidence(e.target.value as MemoryConfidence)
                            }
                            className="h-8 px-2 rounded bg-black border border-white/15 text-xs text-white"
                          >
                            <option value="confirmed">Confirmed</option>
                            <option value="inferred">Inferred</option>
                          </select>
                          <select
                            value={editSensitivity}
                            onChange={(e) =>
                              setEditSensitivity(
                                e.target.value as 'standard' | 'private',
                              )
                            }
                            className="h-8 px-2 rounded bg-black border border-white/15 text-xs text-white"
                          >
                            <option value="standard">Standard</option>
                            <option value="private">Private</option>
                          </select>
                          <select
                            value={editImportance}
                            onChange={(e) => setEditImportance(Number(e.target.value))}
                            className="h-8 px-2 rounded bg-black border border-white/15 text-xs text-white"
                          >
                            {[5, 4, 3, 2, 1].map((n) => (
                              <option key={n} value={n}>
                                Imp {n}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            className="px-3 py-1.5 rounded-lg border border-white/15 text-xs text-zinc-300 cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void saveEdit(item.id)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white text-black text-xs font-medium cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>Save</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 mb-1">
                          <span className="capitalize">{item.category}</span>
                          <span aria-hidden="true">·</span>
                          <span className="capitalize font-mono">
                            {item.memoryType ?? 'semantic'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              item.confidence === 'inferred'
                                ? 'font-mono text-zinc-400'
                                : 'font-mono text-zinc-200'
                            }
                          >
                            {item.confidence === 'inferred'
                              ? `INFERRED (${Math.round((item.certaintyScore ?? 0.72) * 100)}%)`
                              : 'CONFIRMED'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            imp:{item.importance ?? 3}/5
                          </span>
                          {item.projectName && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono text-zinc-300">
                                project:{item.projectName}
                              </span>
                            </>
                          )}
                          {item.sensitivity === 'private' && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-zinc-200 font-mono">
                                Private · Local Only
                              </span>
                            </>
                          )}
                          {item.version && item.version > 1 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono">v{item.version}</span>
                            </>
                          )}
                          {item.expiresAt && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">
                                exp:{new Date(item.expiresAt).toLocaleDateString()}
                              </span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {new Date(item.updatedAt || item.createdAt).toLocaleDateString()}
                          </span>
                        </div>
                        <h3 className="text-sm font-medium text-white">
                          {item.title}
                        </h3>
                        <p className="text-sm text-zinc-400 mt-1 leading-relaxed">
                          {item.content}
                        </p>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => beginEdit(item)}
                          aria-label={`Edit ${item.title}`}
                          className="p-2 rounded-lg text-zinc-500 hover:text-white hover:bg-white/8 transition-colors cursor-pointer"
                        >
                          <Pencil className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeMemory(item.id)}
                          aria-label={`Delete ${item.title}`}
                          className="p-2 rounded-lg text-zinc-500 hover:text-white hover:bg-white/8 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
