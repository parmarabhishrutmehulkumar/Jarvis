import { useEffect, useState } from 'react';

interface ApprovalItem {
  key: string;
  title: string;
  actions: string[];
  permissions: string[];
  parameters: Record<string, unknown>;
  risk: string;
  consequences: string;
  expiresAt: number;
}

interface ApprovalBridge {
  getQueue(): Promise<ApprovalItem[]>;
  onChange(callback: (items: ApprovalItem[]) => void): () => void;
  resolve(key: string, approved: boolean, reason?: string): Promise<{ error?: string }>;
}

declare global {
  interface Window { projectXApproval?: ApprovalBridge }
}

export default function NativeApproval({ bridge }: { bridge: ApprovalBridge }) {
  const [queue, setQueue] = useState<ApprovalItem[]>([]);
  const [last, setLast] = useState<ApprovalItem | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const active = queue[0];
  const item = active ?? last;

  useEffect(() => {
    const update = (items: ApprovalItem[]) => {
      setQueue(items);
      if (items[0]) setLast(items[0]);
    };
    let received = false;
    const off = bridge.onChange((items) => { received = true; update(items); });
    void bridge.getQueue().then((items) => { if (!received) update(items); });
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { received = true; off(); window.clearInterval(timer); };
  }, [bridge]);

  useEffect(() => { setError(''); }, [active?.key]);

  if (!item) return null;
  const seconds = Math.max(0, Math.ceil((item.expiresAt - now) / 1000));
  const resolve = async (approved: boolean, reason?: string) => {
    if (!active || busy === active.key || (approved && Date.now() >= active.expiresAt)) return;
    setBusy(active.key);
    setError('');
    try {
      const result = await bridge.resolve(active.key, approved, reason);
      if (result.error) { setError(result.error); setBusy(''); }
    } catch {
      setError('The approval service could not be reached.');
      setBusy('');
    }
  };

  const disabled = !active || busy === active.key;
  const parameters = Object.entries(item.parameters ?? {});
  return (
    <section key={item.key} className={`desktop-approval${active ? '' : ' desktop-approval-leaving'}`} role="dialog" aria-labelledby="approval-task">
      <header>
        <p>Authorization required</p>
        <button type="button" aria-label="Dismiss and reject" title="Dismiss and reject" disabled={disabled} onClick={() => void resolve(false, 'dismiss')}>×</button>
      </header>
      <div className="desktop-approval-details">
        <h1 id="approval-task">{item.title}</h1>
        <dl>
          <dt>Intended actions</dt><dd><ul>{item.actions.map((action, index) => <li key={index}>{action}</li>)}</ul></dd>
          {parameters.length > 0 && <><dt>Targets and parameters</dt><dd><dl>{parameters.map(([name, value]) => (
            <div key={name}><dt>{name}</dt><dd><code>{typeof value === 'string' ? value : JSON.stringify(value)}</code></dd></div>
          ))}</dl></dd></>}
          <dt>Required permissions</dt><dd>{item.permissions.join(', ') || 'None listed'}</dd>
          <dt>Risk level</dt><dd className="desktop-approval-risk">{item.risk}</dd>
          <dt>Potential consequences</dt><dd>{item.consequences}</dd>
        </dl>
      </div>
      {error && <p role="alert" className="desktop-approval-error">{error}</p>}
      <footer>
        <span>{seconds ? `${seconds}s left` : 'Expired'}{queue.length > 1 ? ` · ${queue.length - 1} queued` : ''}</span>
        <button type="button" disabled={disabled} onClick={() => void resolve(false)}>Reject</button>
        <button type="button" disabled={disabled || seconds === 0} onClick={() => void resolve(true)}>Approve</button>
      </footer>
    </section>
  );
}
