import { Router } from 'express';
import { getSettings, updateCommandCenter } from '../storage.ts';
import { CommandInputError, commandOverview, runInstantCommand, saveRoutine, scheduleReminder } from './center.ts';
import { normalizeSessionId } from '../context/sessionStore.ts';
import { defaultCompanionClient } from '../companion/client.ts';

export function commandCenterRouter(options: {
  trusted: (request: import('express').Request) => boolean;
  enabled: () => boolean;
}) {
  const router = Router();
  router.use((req, res, next) => {
    if (!options.trusted(req) || (req.method !== 'GET' && req.get('Origin') !== `http://${req.get('Host')}`)) {
      res.sendStatus(403);
      return;
    }
    next();
  });
  const route = (method: 'get' | 'post' | 'put' | 'delete', path: string,
    handler: (req: import('express').Request, res: import('express').Response) => Promise<unknown>) => {
    router[method](path, (req, res, next) => { void handler(req, res).catch(next); });
  };
  route('get', '/', async (_req, res) => { res.json(await commandOverview()); });
  route('get', '/doctor', async (_req, res) => {
    const settings = await getSettings();
    const companion = defaultCompanionClient.getStatus();
    res.json({ enabled: options.enabled(), windowsConnected: companion.connected,
      windowsTools: companion.capabilities.filter((tool) => tool.enabled).length,
      localToolsEnabled: settings.enableTools, providerPreference: settings.aiProvider,
      desktopNotifications: Boolean(process.send && process.connected && settings.lifecycleNotifications) });
  });
  route('put', '/budget', async (req, res) => {
    const cap = req.body?.dailyCapUsd;
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0 || cap > 1000) throw new CommandInputError('Use a cap between $0 and $1,000.');
    await updateCommandCenter((state) => { state.dailyCapUsd = Math.round(cap * 100) / 100; });
    res.json(await commandOverview());
  });
  route('post', '/run', async (req, res) => {
    const { text } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim() || text.length > 520) throw new CommandInputError('Enter a short command.');
    if (!options.enabled() || !(await getSettings()).enableTools) return res.status(403).json({ error: 'Enable OPHION and tool use first.' });
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    const result = await runInstantCommand(text, {
      sessionId: normalizeSessionId('command-center'), signal: controller.signal, enabled: options.enabled,
    });
    if (!result) return res.status(400).json({ error: 'No local command matched. Use the assistant for a broader request.' });
    res.json(result);
  });
  route('post', '/routines', async (req, res) => {
    const item = await saveRoutine(req.body?.name, req.body?.steps);
    res.status(201).json({ item });
  });
  route('put', '/routines/:id', async (req, res) => {
    const item = await saveRoutine(req.body?.name, req.body?.steps, req.params.id);
    res.json({ item });
  });
  route('delete', '/routines/:id', async (req, res) => {
    const removed = await updateCommandCenter((state) => {
      const before = state.routines.length;
      state.routines = state.routines.filter((item) => item.id !== req.params.id);
      return state.routines.length !== before;
    });
    res.sendStatus(removed ? 204 : 404);
  });
  route('post', '/reminders', async (req, res) => {
    if (!options.enabled()) return res.sendStatus(403);
    const item = await scheduleReminder(req.body?.text, req.body?.delayMs, req.body?.timer === true);
    res.status(201).json({ item });
  });
  route('delete', '/reminders/:id', async (req, res) => {
    const removed = await updateCommandCenter((state) => {
      const before = state.reminders.length;
      state.reminders = state.reminders.filter((item) => item.id !== req.params.id);
      return state.reminders.length !== before;
    });
    res.sendStatus(removed ? 204 : 404);
  });
  router.use(((error: unknown, _req, res, _next) => {
    if (error instanceof CommandInputError) res.status(400).json({ error: error.message });
    else res.status(500).json({ error: 'Command Center could not complete the request.' });
  }) satisfies import('express').ErrorRequestHandler);
  return router;
}
