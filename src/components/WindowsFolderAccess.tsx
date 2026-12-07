import { useEffect, useState } from 'react';

type Access = 'read' | 'read_write';
type Scope = { id: string; path: string };
type FolderAccess = { configuredRoots: Scope[]; grants: (Scope & { access: Access })[] };

const endpoint = '/api/companion/folder-access';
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

export function WindowsFolderAccess() {
  const [scopes, setScopes] = useState<FolderAccess>();
  const [path, setPath] = useState('');
  const [access, setAccess] = useState<Access>('read');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let mounted = true;
    void updateAccess('GET').then(
      (result) => { if (mounted) setScopes(result); },
      (failure: Error) => { if (mounted) setError(failure.message); },
    );
    return () => { mounted = false; };
  }, []);

  const change = async (id?: string) => {
    setBusy(true);
    setError('');
    try {
      setScopes(await updateAccess(id ? 'DELETE' : 'POST', id, id ? undefined : { path: path.trim(), access }));
      if (!id) setPath('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update Windows folder access.');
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

  return (
    <section className="pt-4 border-t border-white/10 space-y-3">
      <h3 className="text-xs font-medium text-zinc-300">Windows folders and drives</h3>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void change(); }}>
        <label className="flex min-w-48 flex-1 flex-col gap-1 text-xs text-zinc-300">
          Folder or drive path
          <input className="rounded border border-white/20 bg-zinc-950 px-2 py-1.5 font-mono text-white"
            value={path} onChange={(event) => setPath(event.target.value)} required maxLength={260}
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
