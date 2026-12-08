import { useCallback, useEffect, useState } from 'react';
import type { CommandCenterState, CommandRoutine } from '../../server/commands/types';

type FormStep = { type: string; level: number; app: string };
const newStep = (): FormStep => ({ type: 'volume', level: 40, app: '' });
const input = 'min-w-0 rounded-md border border-white/15 bg-zinc-950 px-3 py-2 text-sm text-zinc-100';
const button = 'rounded-md border border-white/20 px-3 py-2 text-sm hover:bg-white/10 disabled:opacity-40';
const panel = 'space-y-4 rounded-xl border border-white/10 bg-zinc-950/80 p-5';

async function api<T>(suffix = '', method = 'GET', body?: object): Promise<T> {
  const response = await fetch(`/api/command-center${suffix}`, {
    method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const payload = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(payload?.error ?? 'Command Center is unavailable.');
  return payload as T;
}

export function CommandCenterView() {
  const [state, setState] = useState<(CommandCenterState & { today: string })>();
  const [command, setCommand] = useState('');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ id?: string; name: string; steps: FormStep[] }>();
  const [reminder, setReminder] = useState('');
  const [minutes, setMinutes] = useState(20);
  const [timer, setTimer] = useState(false);
  const [cap, setCap] = useState('');
  const [doctor, setDoctor] = useState<Record<string, unknown>>();

  const refresh = useCallback(async () => setState(await api<CommandCenterState & { today: string }>()), []);
  useEffect(() => {
    void refresh().catch((failure: Error) => setError(failure.message));
    const interval = window.setInterval(() => { void refresh().catch(() => {}); }, 5000);
    return () => window.clearInterval(interval);
  }, [refresh]);

  const submit = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The operation could not be completed.');
    } finally {
      setBusy(false);
    }
  };
  const run = (text: string) => submit(async () => {
    const result = await api<{ message: string; run?: { state: string } }>('/run', 'POST', { text });
    setFeedback(result.run?.state === 'AWAITING_APPROVAL'
      ? `${result.message} Review it in Tasks or the native approval window.`
      : result.message);
  });
  const edit = (routine: CommandRoutine) => setEditor({ id: routine.id, name: routine.name, steps: routine.steps.map((step) => ({
    type: step.toolName === 'win_launch_app' ? 'app' : step.toolName === 'win_brightness' ? 'brightness' :
      step.args.action === 'mute' || step.args.action === 'unmute' ? step.args.action : 'volume',
    level: typeof step.args.level === 'number' ? step.args.level : 40,
    app: typeof step.args.appName === 'string' ? step.args.appName : '',
  })) });
  const changeStep = (index: number, update: Partial<FormStep>) =>
    setEditor((current) => current && { ...current, steps: current.steps.map((step, position) => position === index ? { ...step, ...update } : step) });
  const usage = state?.usage.find((row) => row.day === state.today);

  return (
    <section className="mx-auto max-w-6xl space-y-6 px-5 py-8">
      <h1 className="font-display text-2xl font-medium">Command Center</h1>
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      <section className={panel} aria-label="Instant commands">
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => { event.preventDefault(); void run(command); }}>
          <label className="flex min-w-48 flex-1 flex-col gap-1 text-sm">Instant command
            <input className={input} value={command} onChange={(event) => setCommand(event.target.value)}
              maxLength={520} placeholder="Set volume to 40%" required />
          </label>
          <button className={button} disabled={busy || !command.trim()}>Run</button>
        </form>
        {feedback && <p role="status" className="whitespace-pre-wrap text-sm text-zinc-300">{feedback}</p>}
      </section>
      <div className="grid gap-5 lg:grid-cols-2">
        <section className={panel}>
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg">Routines</h2>
            <button className={button} type="button" onClick={() => setEditor({ name: '', steps: [newStep()] })}>New routine</button>
          </div>
          <ul className="divide-y divide-white/10">
            {state?.routines.map((routine) => (
              <li key={routine.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <div><p>{routine.name}</p><p className="text-xs text-zinc-400">{routine.steps.map((step) => step.title).join(' → ')}</p></div>
                <div className="flex gap-2">
                  <button type="button" className={button} disabled={busy} onClick={() => void run(`run routine ${routine.name}`)}>Run</button>
                  {routine.id !== 'focus-mode' && <>
                    <button type="button" className={button} disabled={busy} onClick={() => edit(routine)}>Edit</button>
                    <button type="button" className={button} disabled={busy} aria-label={`Remove ${routine.name}`}
                      onClick={() => void submit(async () => { await api(`/routines/${routine.id}`, 'DELETE'); })}>Remove</button>
                  </>}
                </div>
              </li>
            ))}
          </ul>
          {editor && <form className="space-y-3" onSubmit={(event) => {
            event.preventDefault();
            void submit(async () => {
              await api(editor.id ? `/routines/${editor.id}` : '/routines', editor.id ? 'PUT' : 'POST', editor);
              setEditor(undefined);
            });
          }}>
            <label className="flex flex-col gap-1 text-sm">Routine name
              <input className={input} required value={editor.name} maxLength={64}
                onChange={(event) => setEditor({ ...editor, name: event.target.value })} />
            </label>
            {editor.steps.map((entry, index) => <div className="flex flex-wrap items-center gap-2" key={index}>
              <select aria-label={`Action ${index + 1}`} className={input} value={entry.type}
                onChange={(event) => changeStep(index, { type: event.target.value })}>
                <option value="volume">Set volume</option><option value="brightness">Set brightness</option>
                <option value="mute">Mute</option><option value="unmute">Unmute</option><option value="app">Open app</option>
              </select>
              {entry.type === 'app' && <input aria-label="Installed app name" className={input} value={entry.app} required
                onChange={(event) => changeStep(index, { app: event.target.value })} />}
              {['volume', 'brightness'].includes(entry.type) && <input aria-label="Level in percent" className={`${input} w-24`}
                type="number" min={0} max={100} required value={entry.level}
                onChange={(event) => changeStep(index, { level: Number(event.target.value) })} />}
              <button type="button" className={button} disabled={editor.steps.length === 1}
                onClick={() => setEditor({ ...editor, steps: editor.steps.filter((_, position) => position !== index) })}>Remove step</button>
            </div>)}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={button} disabled={editor.steps.length >= 6}
                onClick={() => setEditor({ ...editor, steps: [...editor.steps, newStep()] })}>Add step</button>
              <button className={button} disabled={busy}>Save routine</button>
              <button type="button" className={button} onClick={() => setEditor(undefined)}>Cancel</button>
            </div>
          </form>}
        </section>
        <section className={panel}>
          <h2 className="text-lg">Reminders and timers</h2>
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault();
            void submit(async () => {
              await api('/reminders', 'POST', { text: reminder, delayMs: minutes * 60_000, timer });
              setReminder('');
            });
          }}>
            <label className="flex min-w-36 flex-1 flex-col gap-1 text-sm">Label
              <input className={input} value={reminder} required maxLength={240} onChange={(event) => setReminder(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-sm">Minutes
              <input className={`${input} w-24`} type="number" min={1} max={10080} value={minutes} required
                onChange={(event) => setMinutes(Number(event.target.value))} />
            </label>
            <label className="flex items-center gap-2 py-2 text-sm">
              <input type="checkbox" checked={timer} onChange={(event) => setTimer(event.target.checked)} /> Timer
            </label>
            <button className={button} disabled={busy}>Schedule</button>
          </form>
          <ul className="divide-y divide-white/10">
            {[...(state?.reminders ?? [])].sort((a, b) => a.dueAt - b.dueAt).map((item) => {
              const due = item.dueAt <= Date.now();
              return <li key={item.id} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0 break-words"><p>{item.text}</p><p className={due ? 'text-xs text-amber-300' : 'text-xs text-zinc-400'}>
                  {due ? 'Due · ' : ''}{new Date(item.dueAt).toLocaleString()}
                </p></div>
                <button type="button" className={button} disabled={busy}
                  onClick={() => void submit(async () => { await api(`/reminders/${item.id}`, 'DELETE'); })}>{due ? 'Dismiss' : 'Cancel'}</button>
              </li>;
            })}
          </ul>
        </section>
        <section className={panel}>
          <h2 className="text-lg">Estimated text usage</h2>
          <p className="text-sm text-zinc-300">${(usage?.estimatedUsd ?? 0).toFixed(4)} today · {usage?.tokens ?? 0} tokens
            {usage?.unpriced ? ` · ${usage.unpriced} unpriced requests` : ''}</p>
          <p className="text-xs text-zinc-400">Estimates use configured model prices and completed text streams. Voice, other endpoints and unreported usage are outside this estimate.</p>
          <form className="flex items-end gap-3" onSubmit={(event) => {
            event.preventDefault();
            void submit(async () => {
              await api('/budget', 'PUT', { dailyCapUsd: Number(cap || 0) });
              setCap('');
            });
          }}>
            <label className="flex flex-col gap-1 text-sm">Daily text cap in USD <span className="text-xs text-zinc-400">0 disables the cap</span>
              <input className={input} type="number" min={0} max={1000} step={0.01} placeholder={String(state?.dailyCapUsd ?? 0)}
                value={cap} onChange={(event) => setCap(event.target.value)} required />
            </label>
            <button className={button} disabled={busy}>Save cap</button>
          </form>
        </section>
        <section className={panel}>
          <h2 className="text-lg">System check</h2>
          <button type="button" className={button} disabled={busy}
            onClick={() => void submit(async () => setDoctor(await api('/doctor')))}>Run local check</button>
          {doctor && <dl className="grid grid-cols-2 gap-2 text-sm text-zinc-300">
            <dt>Assistant</dt><dd>{doctor.enabled ? 'Enabled' : 'Disabled'}</dd>
            <dt>Windows companion</dt><dd>{doctor.windowsConnected ? 'Connected' : 'Disconnected'}</dd>
            <dt>Enabled Windows tools</dt><dd>{String(doctor.windowsTools)}</dd>
            <dt>Desktop alerts</dt><dd>{doctor.desktopNotifications ? 'Configured' : 'Unavailable'}</dd>
          </dl>}
        </section>
      </div>
    </section>
  );
}
