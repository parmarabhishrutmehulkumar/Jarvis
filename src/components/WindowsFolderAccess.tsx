import { useEffect, useState } from 'react';

type Access = 'read' | 'read_write';
type Scope = { id: string; path: string };
type FolderAccess = { configuredRoots: Scope[]; grants: (Scope & { access: Access })[] };
type CatalogStatus = {
  scopes: (Scope & { state: string; updated: number; omitted: number; watching: boolean })[];
  volumes: { mount: string; label: string; driveType: string; available: boolean; authorizedScopes: string[] }[];
  knownFolders: Record<string, string>;
  exclusions: string[];
  catalogBytes: number;
  budgetBytes: number;
  workerError?: string;
};
type SearchPage = {
  matches: { name: string; path: string; kind: string }[];
  coverage: { scopePath: string; state: string; reason?: string }[];
  partial: boolean;
  observedMatchCount: number;
  completeMatchCount: number | null;
  nextOffset: number | null;
};

const endpoint = '/api/companion/folder-access';
const catalogEndpoint = '/api/companion/filesystem';
const presets = [
  { id: 'desktop', name: 'Applications, windows and volume' },
  { id: 'file_read', name: 'Local search and reading' },
  { id: 'file_create', name: 'New files and folders' },
];

async function updateAccess(method: string, id?: string, body?: { path: string; access: Access }): Promise<FolderAccess> {
  const response = await fetch(id ? `${endpoint}/${encodeURIComponent(id)}` : endpoint, {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not update Windows folder access.');
  return data;
}

async function catalogRequest<T>(suffix = '', body?: object): Promise<T> {
  const response = await fetch(catalogEndpoint + suffix, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not load the Windows filesystem catalog.');
  return data;
}

export function WindowsFolderAccess() {
  const [scopes, setScopes] = useState<FolderAccess>();
  const [path, setPath] = useState('');
  const [access, setAccess] = useState<Access>('read');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [catalog, setCatalog] = useState<CatalogStatus>();
  const [exclusion, setExclusion] = useState('');
  const [query, setQuery] = useState('');
  const [searchPage, setSearchPage] = useState<SearchPage>();
  const [lastQuery, setLastQuery] = useState('');
  useEffect(() => {
    let mounted = true;
    void updateAccess('GET').then(
      (result) => { if (mounted) setScopes(result); },
      (failure: Error) => { if (mounted) setError(failure.message); },
    );
    void catalogRequest<CatalogStatus>().then(
      (data) => { if (mounted) setCatalog(data); },
      () => { /* Folder access still works when the catalog is offline. */ },
    );
    return () => { mounted = false; };
  }, []);
  useEffect(() => {
    if (!catalog?.scopes.some((scope) =>
      ['not_started', 'discovering', 'updating', 'reconciliation_required'].includes(scope.state))) return;
    let mounted = true;
    const timer = window.setTimeout(() => {
      void catalogRequest<CatalogStatus>().then((data) => { if (mounted) setCatalog(data); }).catch(() => {});
    }, 4000);
    return () => { mounted = false; window.clearTimeout(timer); };
  }, [catalog]);

  const change = async (id?: string) => {
    setBusy(true);
    setError('');
    try {
      setScopes(await updateAccess(id ? 'DELETE' : 'POST', id, id ? undefined : { path: path.trim(), access }));
      if (!id) setPath('');
      void catalogRequest<CatalogStatus>().then(setCatalog).catch(() => {});
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update Windows folder access.');
    } finally {
      setBusy(false);
    }
  };

  const updateCatalog = async (scope?: string, action?: string, exclusionPath?: string, excluded = true) => {
    setBusy(true);
    setError('');
    try {
      if (exclusionPath) {
        await catalogRequest('/exclusions', { path: exclusionPath, excluded });
        setExclusion('');
      } else if (scope && action) {
        await catalogRequest(`/${encodeURIComponent(scope)}`, { action });
      }
      setCatalog(await catalogRequest<CatalogStatus>());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update the catalog.');
    } finally {
      setBusy(false);
    }
  };

  const setPreset = async (preset: typeof presets[number], enabled: boolean) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(`/api/companion/permission-presets/${preset.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save Windows permissions.');
      setNotice(`${preset.name} ${enabled ? 'allowed' : 'revoked'}.`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save Windows permissions.');
    } finally {
      setBusy(false);
    }
  };

  const search = async (value: string, offset = 0) => {
    setBusy(true);
    setError('');
    try {
      const result = await catalogRequest<SearchPage>('/search', { query: value, offset, limit: 20 });
      setLastQuery(value);
      setSearchPage(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not search authorized locations.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pt-4 border-t border-white/10 space-y-3">
      <h3 className="text-xs font-medium text-zinc-300">Windows folders and drives</h3>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void change(); }}>
        <label className="flex min-w-48 flex-1 flex-col gap-1 text-xs text-zinc-300">
          Folder or drive path
          <input className="rounded border border-white/20 bg-zinc-950 px-2 py-1.5 font-mono text-white"
            value={path} onChange={(event) => setPath(event.target.value)} required maxLength={32760}
            placeholder={'C:\\Work or D:\\'} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-zinc-300">
          Local access
          <select className="rounded border border-white/20 bg-zinc-950 px-2 py-1.5"
            value={access} onChange={(event) => setAccess(event.target.value as Access)}>
            <option value="read">Read only</option>
            <option value="read_write">Read and write</option>
          </select>
        </label>
        <button disabled={busy || !path.trim()} className="rounded border border-white/25 px-3 py-1.5 text-xs disabled:opacity-50">
          Grant access
        </button>
      </form>
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {scopes && (
        <ul className="divide-y divide-white/10 text-xs">
          {scopes.configuredRoots.map((root) => (
            <li key={root.id} className="flex justify-between gap-3 py-2 text-zinc-400">
              <span className="break-all font-mono">{root.path}</span><span>Configured</span>
            </li>
          ))}
          {scopes.grants.map((scope) => (
            <li key={scope.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0 flex-1 break-all font-mono text-zinc-200">{scope.path}</span>
              <span className="text-zinc-400">{scope.access === 'read' ? 'Read only' : 'Read and write'}</span>
              <button type="button" disabled={busy} onClick={() => void change(scope.id)}
                aria-label={`Revoke access to ${scope.path}`} className="rounded border border-white/15 px-2 py-1 disabled:opacity-50">
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="space-y-2 border-t border-white/10 pt-3 text-xs text-zinc-300">
        <div className="flex items-center justify-between gap-2">
          <h3>Local filesystem catalog</h3>
          <button type="button" disabled={busy} className="rounded border border-white/20 px-2 py-1"
            onClick={() => void updateCatalog()}>Refresh status</button>
        </div>
        {catalog && (
          <>
            <p>{(catalog.catalogBytes / 1048576).toFixed(1)} MiB used of {(catalog.budgetBytes / 1048576).toFixed(0)} MiB</p>
            {catalog.workerError && <p role="status" className="text-amber-300">Catalog worker error. Refresh an affected scope to retry.</p>}
            <ul className="divide-y divide-white/10">
              {catalog.volumes.map((volume) => (
                <li key={volume.mount} className="flex justify-between gap-2 py-2">
                  <span>{volume.mount} {volume.label} · {volume.driveType} · {volume.available ? 'Available' : 'Unavailable'}</span>
                  <span>{volume.authorizedScopes.length ? 'Contains authorized locations' : 'No access granted'}</span>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              {Object.entries(catalog.knownFolders).map(([name, location]) => (
                <button key={name} type="button" disabled={busy} className="rounded border border-white/20 px-2 py-1 capitalize"
                  onClick={() => setPath(location)} title={location}>{name}</button>
              ))}
            </div>
            <ul className="divide-y divide-white/10">
              {catalog.scopes.map((scope) => (
                <li key={scope.id} className="space-y-1 py-2">
                  <p className="break-all font-mono">{scope.path}</p>
                  <p className="capitalize">{scope.state.replaceAll('_', ' ')} · {scope.watching ? 'Watching changes' : 'No active watcher'}
                    {scope.omitted > 0 ? ` · ${scope.omitted} inaccessible observations` : ''}
                    {scope.updated > 0 ? ` · ${new Date(scope.updated).toLocaleString()}` : ''}</p>
                  <div className="flex flex-wrap gap-2">
                    {(scope.state === 'paused' || scope.state === 'cancelled' ? ['resume', 'refresh', 'clear']
                      : ['pause', 'cancel', 'refresh', 'clear']).map((action) => (
                      <button key={action} type="button" disabled={busy} aria-label={`${action} index for ${scope.path}`}
                        onClick={() => void updateCatalog(scope.id, action)}
                        className="rounded border border-white/20 px-2 py-1 capitalize">{action}</button>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
              event.preventDefault();
              if (exclusion.trim()) void updateCatalog(undefined, undefined, exclusion.trim());
            }}>
              <label className="flex flex-1 flex-col gap-1">Exclude an authorized folder
                <input value={exclusion} onChange={(event) => setExclusion(event.target.value)} required
                  className="rounded border border-white/20 bg-zinc-950 px-2 py-1 font-mono" />
              </label>
              <button type="submit" disabled={busy || !exclusion.trim()} className="rounded border border-white/20 px-2 py-1">Exclude</button>
            </form>
            {catalog.exclusions.map((item) => (
              <div key={item} className="flex items-center justify-between gap-2">
                <span className="break-all font-mono">{item}</span>
                <button type="button" disabled={busy} className="rounded border border-white/20 px-2 py-1"
                  onClick={() => void updateCatalog(undefined, undefined, item, false)}>Remove exclusion</button>
              </div>
            ))}
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
              event.preventDefault();
              void search(query.trim());
            }}>
              <label className="flex flex-1 flex-col gap-1">Search authorized files and folders
                <input value={query} onChange={(event) => setQuery(event.target.value)} maxLength={120}
                  className="rounded border border-white/20 bg-zinc-950 px-2 py-1" />
              </label>
              <button type="submit" disabled={busy} className="rounded border border-white/20 px-2 py-1">Search</button>
            </form>
            {searchPage && (
              <div className="space-y-1">
                <p role="status">{searchPage.partial
                  ? `${searchPage.observedMatchCount} observed matches. Coverage is partial.`
                  : `${searchPage.completeMatchCount} matching items.`}</p>
                {searchPage.coverage.filter((scope) => scope.state !== 'searched').map((scope) => (
                  <p key={scope.scopePath} className="break-all text-zinc-400">
                    {scope.scopePath} · {scope.state.replaceAll('_', ' ')}
                    {scope.reason ? ` · ${scope.reason.replaceAll('_', ' ')}` : ''}
                  </p>
                ))}
                <ul>{searchPage.matches.map((item) => (
                  <li key={item.path} className="break-all py-1" title={item.kind}>{item.path}</li>
                ))}</ul>
                {searchPage.nextOffset !== null && (
                  <button type="button" disabled={busy} className="rounded border border-white/20 px-2 py-1"
                    onClick={() => void search(lastQuery, searchPage.nextOffset!)}>Next page</button>
                )}
              </div>
            )}
          </>
        )}
      </div>
      <h3 className="text-xs font-medium text-zinc-300">Routine permission presets</h3>
      <ul className="divide-y divide-white/10 text-xs">
        {presets.map((preset) => (
          <li key={preset.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="flex-1">{preset.name}</span>
            <button type="button" disabled={busy} aria-label={`Allow ${preset.name}`}
              onClick={() => void setPreset(preset, true)} className="rounded border border-white/15 px-2 py-1 disabled:opacity-50">
              Allow
            </button>
            <button type="button" disabled={busy} aria-label={`Revoke ${preset.name}`}
              onClick={() => void setPreset(preset, false)} className="rounded border border-white/15 px-2 py-1 disabled:opacity-50">
              Revoke
            </button>
          </li>
        ))}
      </ul>
      {notice && <p role="status" className="text-xs text-zinc-300">{notice}</p>}
    </section>
  );
}
