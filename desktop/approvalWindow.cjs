const { BrowserWindow, ipcMain, screen } = require('electron');
const path = require('node:path');

function startApprovalWindow({ app, orb, origin, desktopToken, session }) {
  const url = `${origin}/approval`;
  const headers = { 'Content-Type': 'application/json', 'X-Project-X-Desktop': desktopToken };
  let window;
  let queue = [];
  let lastQueue = '';
  let refreshTimer;
  let hideTimer;
  let expiryTimer;
  let stopped = false;
  let updating = false;
  const resolving = new Set();

  function position() {
    if (!window || window.isDestroyed() || orb.isDestroyed()) return;
    const anchor = orb.getBounds();
    const area = screen.getDisplayMatching(anchor).workArea;
    const width = Math.min(400, area.width);
    const height = Math.min(452, area.height);
    const right = anchor.x + anchor.width + 16;
    const left = anchor.x - width - 16;
    const x = right + width <= area.x + area.width ? right : left;
    window.setBounds({ width, height,
      x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(anchor.y, area.y + area.height - height)),
    });
  }

  function trusted(event) {
    return window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
      event.senderFrame.url === url;
  }

  async function decide(item, approved, reason) {
    if (!item || resolving.has(item.key)) return { error: 'This request is already being resolved.' };
    resolving.add(item.key);
    try {
      const response = await fetch(`${origin}/api/desktop/approvals/${item.kind}/${encodeURIComponent(item.id)}`, {
        method: 'POST', headers, signal: AbortSignal.timeout(120000),
        body: JSON.stringify({ key: item.key, approved: approved && Date.now() < item.expiresAt, reason }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        return { error: body.error || 'The request could not be resolved.' };
      }
      return { ok: true };
    } catch {
      return { error: 'Approval service unavailable.' };
    } finally {
      resolving.delete(item.key);
      void refresh();
    }
  }

  function publish(items) {
    const serialized = JSON.stringify(items);
    if (serialized === lastQueue) return;
    lastQueue = serialized;
    queue = items;
    clearTimeout(expiryTimer);
    if (items.length) expiryTimer = setTimeout(() => {
      const now = Date.now();
      const expired = queue.filter((item) => item.expiresAt <= now);
      publish(queue.filter((item) => item.expiresAt > now));
      for (const item of expired) void decide(item, false, 'Approval expired.');
    }, Math.max(1, items[0].expiresAt - Date.now()));
    if (items.length && !window) {
      window = new BrowserWindow({
        width: 400, height: 452, show: false, frame: false, transparent: true,
        backgroundColor: '#00000000', alwaysOnTop: true, skipTaskbar: true,
        focusable: false, resizable: false, hasShadow: false,
        webPreferences: { session, preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event) => event.preventDefault());
      window.on('close', (event) => {
        if (stopped || !queue.length) return;
        event.preventDefault();
        void decide(queue[0], false, 'Approval dialog dismissed.');
      });
      const current = window;
      void current.loadURL(url).then(() => {
        if (window === current && queue.length) current.showInactive();
      }).catch(() => {
        if (window === current) { window = undefined; current.destroy(); lastQueue = ''; }
      });
    }
    if (!window) return;
    clearTimeout(hideTimer);
    position();
    window.webContents.send('approval:queue', queue);
    if (queue.length) {
      if (!window.webContents.isLoadingMainFrame()) window.showInactive();
    } else {
      hideTimer = setTimeout(() => {
        if (window && !queue.length) { window.destroy(); window = undefined; }
      }, 175);
    }
  }

  async function refresh() {
    if (stopped || updating) return;
    updating = true;
    try {
      const response = await fetch(`${origin}/api/desktop/approvals`, { headers, signal: AbortSignal.timeout(5000) });
      if (response.ok && !stopped) {
        const { items } = await response.json();
        const held = queue.filter((item) => resolving.has(item.key));
        publish([...held, ...items.filter((item) => !resolving.has(item.key))]);
      }
    } catch {
      // Retain the current request until the service recovers or its deadline expires.
    } finally {
      updating = false;
      if (!stopped) { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 1250); }
    }
  }

  ipcMain.handle('approval:queue', (event) => trusted(event) ? queue : []);
  ipcMain.handle('approval:resolve', (event, key, approved, reason) => {
    if (!trusted(event) || typeof approved !== 'boolean' || queue[0]?.key !== key) {
      return { error: 'This approval is no longer displayed.' };
    }
    return decide(queue[0], approved, approved ? undefined : reason === 'dismiss' ? 'Approval dialog dismissed.' : 'Approval declined.');
  });
  orb.on('move', position);
  orb.on('resize', position);
  app.on('before-quit', () => {
    stopped = true;
    clearTimeout(refreshTimer);
    clearTimeout(hideTimer);
    clearTimeout(expiryTimer);
  });
  void refresh();
}

module.exports = { startApprovalWindow };
