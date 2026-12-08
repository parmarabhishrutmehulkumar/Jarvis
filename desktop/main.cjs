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
const children = [];
let orb;
let tray;
let quitting = false;
let saveTimer;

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

function startChild(executable, args, cwd, env, ipc = false) {
  const log = fs.openSync(path.join(app.getPath('logs'), ipc ? 'server.log' : 'companion.log'), 'w');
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
  child.on('exit', () => {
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
  }, true);
  server.on('message', (message) => {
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
    frame: false, transparent: true, backgroundColor: '#00000000', alwaysOnTop: true,
    skipTaskbar: true, focusable: false, resizable: false, hasShadow: false,
    webPreferences: { session: isolated, preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  function saveOrbBounds() {
    if (orb.isDestroyed()) return;
    const { x, y, width } = orb.getBounds();
    fs.writeFileSync(path.join(app.getPath('userData'), 'orb-position.json'), JSON.stringify({ version: orbPositionVersion, x, y, size: width }));
  }
  saveOrbBounds();
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveOrbBounds, 180);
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
  ipcMain.on('orb:visibility', (event, visible) => {
    if (!trusted(event)) return;
    if (visible === true) orb.showInactive();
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
  tray.setToolTip('OPHION');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Activate OPHION', click: () => trayCommand('activate') },
    { label: 'Disable OPHION', click: () => trayCommand('pause') },
    { label: 'Enable OPHION', click: () => trayCommand('resume') },
    { label: 'Return to standby', click: () => trayCommand('standby') },
    { label: 'Mute microphone', click: () => trayCommand('mute') },
    { label: 'Unmute microphone', click: () => trayCommand('unmute') },
    { label: 'Reset Orb Position', click: () => {
      orb.setBounds(centeredOrb(activeDisplay(), orb.getBounds().width));
      saveOrbBounds();
    } },
    { label: 'Open dashboard', click: () => shell.openExternal(`${origin}/#settings`) },
    { label: 'Open logs', click: () => shell.openPath(app.getPath('logs')) },
    { type: 'separator' }, { label: 'Quit OPHION', click: () => app.quit() },
  ]));
  startChild(python, ['-m', 'app.main'], companionRoot, {
    PROJECT_X_DESKTOP_PARENT_PID: String(process.pid), COMPANION_TRAY_ENABLED: 'false', PYTHONUNBUFFERED: '1',
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('before-quit', () => {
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
