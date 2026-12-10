const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, screen, session, shell, Tray } = require('electron');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { startApprovalWindow } = require('./approvalWindow.cjs');

const root = path.resolve(__dirname, '..');
const origin = 'http://127.0.0.1:3000';
const orbUrl = `${origin}/orb`;
const minOrbSize = 150;
const maxOrbSize = 500;
const defaultOrbSize = 480;
const orbPositionVersion = 4;
const desktopToken = randomBytes(32).toString('hex');
const approvalDelegationKey = randomBytes(32).toString('hex');
const children = [];
let orb;
let dashboard;
let tray;
let quitting = false;
let shutdownFinished = false;
let saveTimer;
let interfaceHidden = false;
let companionConnected = false;

app.setName('OPHION');
// Keep the existing profile so the renamed app opens the same local data.
const userData = path.join(app.getPath('appData'), 'Project X');
fs.mkdirSync(userData, { recursive: true });
app.setPath('userData', userData);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function trayIcon() {
  const size = 24;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const radius = Math.hypot(x - 11.5, y - 11.5);
      const offset = (y * size + x) * 4;
      pixels.fill(255, offset, offset + 3);
      pixels[offset + 3] = radius < 4 || (radius > 8 && radius < 10) ? 255 : 0;
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

function centeredOrb(display, preferredSize = defaultOrbSize) {
  const { bounds, workArea } = display;
  const size = Math.min(preferredSize, maxOrbSize, workArea.width, workArea.height);
  return { x: bounds.x + Math.round((bounds.width - size) / 2),
    y: bounds.y + Math.round((bounds.height - size) / 2), width: size, height: size };
}

function activeDisplay() {
  // Electron display points and window bounds are both device-independent pixels.
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function fitOrb(bounds) {
  const visible = screen.getAllDisplays().some(({ workArea: area }) =>
    bounds.x < area.x + area.width && bounds.y < area.y + area.height &&
    bounds.x + bounds.width > area.x && bounds.y + bounds.height > area.y);
  if (!visible) return centeredOrb(activeDisplay(), bounds.width);
  const area = screen.getDisplayMatching(bounds).workArea;
  const size = Math.min(bounds.width, area.width, area.height);
  return { x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - size)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - size)), width: size, height: size };
}

function getOrbBounds() {
  let size = defaultOrbSize;
  try {
    const bounds = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'orb-position.json'), 'utf8'));
    if (bounds.version === orbPositionVersion && Number.isInteger(bounds.size)) {
      size = Math.max(minOrbSize, Math.min(bounds.size, maxOrbSize));
      if (Number.isSafeInteger(bounds.x) && Number.isSafeInteger(bounds.y)) {
        return fitOrb({ x: bounds.x, y: bounds.y, width: size, height: size });
      }
    }
    if (bounds.version === 3 && Number.isInteger(bounds.size)) {
      size = Math.max(defaultOrbSize, Math.min(bounds.size, maxOrbSize));
    }
  } catch { /* The first run has no saved position. */ }
  return centeredOrb(activeDisplay(), size);
}

function getOrbAlwaysOnTop() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'orb-position.json'), 'utf8')).alwaysOnTop !== false;
  } catch {
    return true;
  }
}

function startChild(executable, args, cwd, env, ipc = false) {
  const log = fs.openSync(path.join(app.getPath('logs'), ipc ? 'server.log' : 'companion.log'), 'a');
  const childEnv = { ...process.env, ...env };
  if (!ipc) {
    delete childEnv.GEMINI_API_KEY;
    delete childEnv.GROQ_API_KEY;
    delete childEnv.PROJECT_X_SANDBOX_ATTESTATION_SECRET;
  }
  let child;
  try {
    child = spawn(executable, args, {
      cwd, env: childEnv, windowsHide: true,
      stdio: ipc ? ['ignore', log, log, 'ipc'] : ['ignore', log, log],
    });
  } finally {
    fs.closeSync(log);
  }
  children.push(child);
  child.on('error', (error) => {
    if (!quitting) dialog.showErrorBox('OPHION startup', error.message);
  });
  child.on('exit', (code, signal) => {
    fs.appendFileSync(path.join(app.getPath('logs'), ipc ? 'server.log' : 'companion.log'),
      `[${new Date().toISOString()}] Process exited (code=${code}, signal=${signal}).\n`);
    if (!quitting) tray?.setToolTip('OPHION · Service offline. See logs.');
  });
  return child;
}

async function command(action) {
  const response = await fetch(`${origin}/api/lifecycle/command`, {
    method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', 'X-Project-X-Desktop': desktopToken },
    body: JSON.stringify({ action, source: 'tray' }),
  });
  if (!response.ok) throw new Error(`Lifecycle request failed (${response.status}).`);
}

function trayCommand(action) {
  void command(action).catch(() => tray?.setToolTip('OPHION · Service unavailable'));
}

async function start() {
  app.setAppUserModelId('ProjectX.Assistant');
  app.setAppLogsPath();
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) throw new Error('Build OPHION with npm run build first.');
  const companionRoot = path.join(root, 'windows-companion');
  const python = path.join(companionRoot, '.venv', 'Scripts', 'python.exe');
  if (!fs.existsSync(python)) throw new Error('Run windows-companion\\setup.ps1 first.');
  const dataDir = process.env.PROJECT_X_DATA_DIR ?? path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  for (const name of ['project-x-store.json', 'context-sessions.json']) {
    const legacy = path.join(root, 'data', name);
    if (fs.existsSync(legacy)) {
      try {
        fs.copyFileSync(legacy, path.join(dataDir, name), fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }
  const server = startChild(process.execPath, ['--import', 'tsx', 'server.ts'], root, {
    ELECTRON_RUN_AS_NODE: '1', NODE_ENV: 'production', PROJECT_X_BIND_HOST: '127.0.0.1',
    PROJECT_X_DESKTOP_TOKEN: desktopToken, PROJECT_X_DATA_DIR: dataDir,
    PROJECT_X_APPROVAL_DELEGATION_KEY: approvalDelegationKey,
  }, true);
  function spawnCompanion() {
    const child = startChild(python, ['-m', 'app.main'], companionRoot, {
      PROJECT_X_DESKTOP_PARENT_PID: String(process.pid), COMPANION_TRAY_ENABLED: 'false', PYTHONUNBUFFERED: '1',
      PROJECT_X_APPROVAL_DELEGATION_KEY: approvalDelegationKey,
    });
    child.once('exit', (code) => {
      if (code === 75 && !quitting) spawnCompanion();
    });
    return child;
  }
  const companion = spawnCompanion();
  server.on('message', (message) => {
    if (message?.type === 'desktop-companion-status') {
      companionConnected = message.connected === true;
      tray?.setToolTip(companionConnected ? 'OPHION' : 'OPHION companion offline. See logs.');
      return;
    }
    if (message?.type === 'desktop-interface' && typeof message.id === 'string') {
      void manageInterface(message.args).then(
        (result) => { if (server.connected) server.send({ type: 'desktop-interface-result', id: message.id, result }); },
        (error) => { if (server.connected) server.send({ type: 'desktop-interface-result', id: message.id, error: error.message }); },
      );
      return;
    }
    if (message?.type !== 'command-reminders-due' || !Number.isInteger(message.count) || message.count < 1) return;
    const { Notification } = require('electron');
    if (!Notification.isSupported()) return;
    const alert = new Notification({
      title: message.count === 1 ? 'OPHION reminder due' : `${message.count} OPHION reminders due`,
      body: 'Open Commands to view or dismiss your reminders.',
    });
    alert.on('click', () => { void shell.openExternal(`${origin}/#commands`); });
    alert.show();
  });

  for (let attempt = 0; ; attempt++) {
    if (server.exitCode !== null || attempt === 80) throw new Error('The local server failed to start. See server.log.');
    const ready = await fetch(`${origin}/api/desktop/ready`, {
      headers: { 'X-Project-X-Desktop': desktopToken }, signal: AbortSignal.timeout(500),
    }).then((response) => response.status === 204, () => false);
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  const isolated = session.fromPartition('project-x-orb');
  isolated.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    const endpoint = new URL(details.url);
    callback({ cancel: endpoint.origin !== origin && endpoint.origin !== 'ws://127.0.0.1:3000' });
  });
  isolated.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    contents === orb?.webContents && permission === 'media' && requestingOrigin === origin && details.mediaType === 'audio');
  isolated.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(contents === orb?.webContents && permission === 'media' &&
      contents.getURL() === orbUrl && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'));
  isolated.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`, 'ws://127.0.0.1:3000/*'] }, (details, callback) => {
    callback({ requestHeaders: { ...details.requestHeaders, 'X-Project-X-Desktop': desktopToken } });
  });
  orb = new BrowserWindow({
    ...getOrbBounds(), title: 'OPHION', show: false,
    frame: false, transparent: true, backgroundColor: '#00000000', alwaysOnTop: getOrbAlwaysOnTop(),
    skipTaskbar: true, focusable: false, resizable: false, hasShadow: false,
    webPreferences: { session: isolated, preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  function saveOrbBounds() {
    if (orb.isDestroyed()) return;
    const { x, y, width } = orb.getBounds();
    fs.writeFileSync(path.join(app.getPath('userData'), 'orb-position.json'), JSON.stringify({
      version: orbPositionVersion, x, y, size: width, alwaysOnTop: orb.isAlwaysOnTop(),
    }));
  }
  saveOrbBounds();
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveOrbBounds, 180);
  }
  async function openDashboard() {
    if (!dashboard || dashboard.isDestroyed()) {
      dashboard = new BrowserWindow({
        title: 'OPHION dashboard', width: 1160, height: 780, show: false,
        webPreferences: { session: isolated, contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
      dashboard.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      dashboard.webContents.on('will-navigate', (event) => event.preventDefault());
      await dashboard.loadURL(`${origin}/#settings`);
    }
    if (dashboard.isMinimized()) dashboard.restore();
    dashboard.show();
  }
  async function manageInterface(args) {
    if (!orb || orb.isDestroyed() || quitting) throw new Error('The native orb is unavailable.');
    const before = orb.getBounds();
    let verified = true;
    switch (args?.action) {
      case 'inspect': break;
      case 'move': {
        const displays = screen.getAllDisplays().sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
        const display = args.monitor === undefined ? screen.getDisplayMatching(before) : displays[args.monitor - 1];
        if (!display) throw new Error('The requested monitor is unavailable.');
        const area = display.workArea;
        let next;
        if (args.region === 'center' || (args.monitor && args.x === undefined && args.y === undefined && !args.region)) {
          next = centeredOrb(display, before.width);
        } else if (['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(args.region)) {
          next = { ...before, x: args.region.endsWith('right') ? area.x + area.width - before.width : area.x,
            y: args.region.startsWith('bottom') ? area.y + area.height - before.height : area.y };
        } else {
          if (![args.x, args.y].every(Number.isSafeInteger)) throw new Error('Supply both coordinates or choose a screen region.');
          next = { ...before, x: args.x, y: args.y };
          if (args.monitor && (next.x < area.x || next.y < area.y || next.x >= area.x + area.width || next.y >= area.y + area.height)) {
            throw new Error('The coordinates are outside the requested monitor.');
          }
        }
        const expected = fitOrb(next);
        orb.setBounds(expected);
        const actual = orb.getBounds();
        verified = ['x', 'y', 'width', 'height'].every((key) => actual[key] === expected[key]);
        saveOrbBounds();
        break;
      }
      case 'show':
        interfaceHidden = false;
        orb.webContents.send('orb:preview', true);
        orb.showInactive();
        verified = orb.isVisible();
        break;
      case 'hide':
      case 'yield':
        interfaceHidden = args.action === 'hide';
        orb.webContents.send('orb:preview', false);
        orb.hide();
        verified = !orb.isVisible();
        break;
      case 'always_on_top':
        if (typeof args.enabled !== 'boolean') throw new Error('Supply the always-on-top preference.');
        orb.setAlwaysOnTop(args.enabled);
        verified = orb.isAlwaysOnTop() === args.enabled;
        saveOrbBounds();
        break;
      case 'settings':
        await openDashboard();
        if (!dashboard.webContents.getURL().endsWith('#settings')) await dashboard.loadURL(`${origin}/#settings`);
        verified = dashboard.isVisible() && dashboard.webContents.getURL().endsWith('#settings');
        break;
      case 'minimize_dashboard':
        if (!dashboard || dashboard.isDestroyed()) throw new Error('The native dashboard has no open window.');
        dashboard.minimize();
        verified = dashboard.isMinimized();
        break;
      case 'restore_dashboard':
        await openDashboard();
        verified = dashboard.isVisible() && !dashboard.isMinimized();
        break;
      default: throw new Error('Unknown native OPHION interface action.');
    }
    return { verified,
      bounds: orb.getBounds(), visible: orb.isVisible(), alwaysOnTop: orb.isAlwaysOnTop(),
      dashboard: dashboard && !dashboard.isDestroyed() ? { visible: dashboard.isVisible(), minimized: dashboard.isMinimized() } : null,
      displays: screen.getAllDisplays().sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
        .map(({ workArea, scaleFactor }, index) => ({ monitor: index + 1, workArea, scaleFactor })) };
  }
  orb.on('move', scheduleSave);
  orb.on('resize', scheduleSave);
  function recoverDisplayBounds() {
    if (!orb.isDestroyed()) orb.setBounds(fitOrb(orb.getBounds()));
  }
  screen.on('display-removed', recoverDisplayBounds);
  screen.on('display-metrics-changed', recoverDisplayBounds);
  orb.on('close', () => {
    clearTimeout(saveTimer);
    saveOrbBounds();
  });
  orb.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (process.env.OPHION_AUDIO_DIAGNOSTICS === '1') {
    const audioLog = fs.createWriteStream(path.join(app.getPath('logs'), 'audio-renderer.log'), { flags: 'a' });
    audioLog.on('error', () => {});
    orb.webContents.on('console-message', (details, _level, legacyMessage) => {
      const message = details.message ?? legacyMessage;
      if (message?.startsWith('[ophion-audio] ')) audioLog.write(message + '\n');
    });
    app.once('before-quit', () => audioLog.end());
  }
  orb.webContents.on('will-navigate', (event) => event.preventDefault());
  orb.webContents.on('render-process-gone', () => {
    if (!quitting) {
      orb.hide();
      trayCommand('standby');
      void orb.loadURL(orbUrl).catch(() => {});
    }
  });
  function trusted(event) {
    return event.sender === orb.webContents && event.senderFrame === orb.webContents.mainFrame && event.senderFrame.url === orbUrl;
  }
  ipcMain.handle('orb:begin-move', (event) => {
    if (!trusted(event)) return null;
    return { cursor: screen.getCursorScreenPoint(), bounds: orb.getBounds() };
  });
  ipcMain.on('orb:move', (event, start) => {
    if (!trusted(event) || ![start?.cursor?.x, start?.cursor?.y, start?.bounds?.x, start?.bounds?.y].every(Number.isSafeInteger)) return;
    const cursor = screen.getCursorScreenPoint();
    const desired = { ...orb.getBounds(), x: start.bounds.x + cursor.x - start.cursor.x,
      y: start.bounds.y + cursor.y - start.cursor.y };
    orb.setBounds(fitOrb(desired));
  });
  ipcMain.on('orb:visibility', (event, visible) => {
    if (!trusted(event)) return;
    if (visible === true && !interfaceHidden) orb.showInactive();
    else if (visible === false) orb.hide();
  });
  ipcMain.handle('orb:size', (event) => trusted(event) ? orb.getBounds().width : null);
  ipcMain.on('orb:resize', (event, value) => {
    if (!trusted(event) || !Number.isFinite(value)) return;
    const current = orb.getBounds();
    const area = screen.getDisplayMatching(current).workArea;
    const size = Math.max(minOrbSize, Math.min(maxOrbSize, area.width, area.height, Math.round(value)));
    if (size === current.width) return;
    orb.setBounds(fitOrb({ ...current, width: size, height: size }));
  });
  await orb.loadURL(orbUrl);
  startApprovalWindow({ app, orb, origin, desktopToken, session: isolated });
  tray = new Tray(trayIcon());
  tray.setToolTip(companionConnected ? 'OPHION' : 'OPHION connecting to its Windows companion');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Activate OPHION', click: () => trayCommand('activate') },
    { label: 'Disable OPHION', click: () => trayCommand('pause') },
    { label: 'Enable OPHION', click: () => trayCommand('resume') },
    { label: 'Return to standby', click: () => trayCommand('standby') },
    { label: 'Stop current execution', click: () => trayCommand('stop_execution') },
    { label: 'Restart Windows companion', click: () => trayCommand('restart_companion') },
    { label: 'Show orb', click: () => void manageInterface({ action: 'show' }) },
    { label: 'Hide orb', click: () => void manageInterface({ action: 'hide' }) },
    { label: 'Mute microphone', click: () => trayCommand('mute') },
    { label: 'Unmute microphone', click: () => trayCommand('unmute') },
    { label: 'Reset Orb Position', click: () => {
      orb.setBounds(centeredOrb(activeDisplay(), orb.getBounds().width));
      saveOrbBounds();
    } },
    { label: 'Open dashboard', click: () => { void openDashboard().catch((error) => dialog.showErrorBox('OPHION dashboard', error.message)); } },
    { label: 'Open logs', click: () => shell.openPath(app.getPath('logs')) },
    { type: 'separator' }, { label: 'Quit OPHION', click: () => app.quit() },
  ]));
  void (async () => {
    for (let attempt = 0; attempt < 24 && companion.exitCode === null && !quitting; attempt++) {
      const ready = await fetch(`${origin}/api/companion/status`, { signal: AbortSignal.timeout(750) })
        .then((response) => response.json()).then(({ status }) => status?.connected === true, () => false);
      if (ready) {
        companionConnected = true;
        tray?.setToolTip('OPHION');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!quitting) tray?.setToolTip('OPHION companion connection unavailable. See logs.');
  })();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('before-quit', (event) => {
    if (!shutdownFinished && children.length) {
      event.preventDefault();
      if (quitting) return;
      quitting = true;
      void command('shutdown_companion').catch(() => {}).finally(() => {
        shutdownFinished = true;
        app.quit();
      });
      return;
    }
    quitting = true;
    for (const child of children) {
      if (child.connected) child.disconnect();
      child.unref();
    }
  });
  void app.whenReady().then(start).catch((error) => {
    dialog.showErrorBox('OPHION startup', error.message);
    app.quit();
  });
}
