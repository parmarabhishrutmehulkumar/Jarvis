import { randomUUID } from 'node:crypto';
import { defaultCapabilityRegistry } from './registry.ts';

export function registerDesktopInterface(): void {
  if (!process.connected || !process.send || !process.env.PROJECT_X_DESKTOP_TOKEN) return;
  defaultCapabilityRegistry.register({
    name: 'desktop_interface',
    description: 'Inspect or manage the native OPHION orb. Move to a monitor or screen region, show or hide the orb, yield the overlay, set always-on-top or open OPHION settings.',
    category: 'windows_companion',
    requiredPermissions: ['win_gui_automation'],
    riskLevel: 'low',
    availability: () => process.connected ? 'available' : 'unavailable',
    timeoutMs: 2500,
    mutating: true,
    cloudExposureSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'OPHION interface operation',
          enum: ['inspect', 'move', 'show', 'hide', 'yield', 'always_on_top', 'settings', 'minimize_dashboard', 'restore_dashboard'],
        },
        x: { type: 'number', description: 'Horizontal coordinate in Electron screen units' },
        y: { type: 'number', description: 'Vertical coordinate in Electron screen units' },
        monitor: { type: 'number', minimum: 1, description: 'Monitor number returned by inspect' },
        region: {
          type: 'string', description: 'Region within the selected monitor',
          enum: ['center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'],
        },
        enabled: { type: 'boolean', description: 'New always-on-top preference' },
      },
      required: ['action'],
    },
    outputDescription: 'Current orb bounds, display work areas and verified visibility or always-on-top state.',
    verifyResult: async (_args, result) => ({ verified: result.data.verified === true, evidence: result.summary }),
    handler: (args, context) => new Promise((resolve) => {
      const id = randomUUID();
      const finish = (result?: Record<string, unknown>, reason?: string) => {
        clearTimeout(timer);
        process.off('message', receive);
        context.signal?.removeEventListener('abort', cancel);
        resolve(result
          ? { ok: true, data: result, summary: result.verified ? 'Verified the native OPHION interface state.' : 'The native interface state could not be verified.' }
          : { ok: false, data: {}, errorCode: 'DESKTOP_INTERFACE_FAILED', summary: reason ?? 'No reply from the OPHION desktop process.' });
      };
      const cancel = () => finish(undefined, 'The OPHION interface request was cancelled.');
      const receive = (message: unknown) => {
        const reply = message as { type?: string; id?: string; result?: Record<string, unknown>; error?: string };
        if (reply?.type === 'desktop-interface-result' && reply.id === id) finish(reply.result, reply.error);
      };
      const timer = setTimeout(() => finish(), 2000);
      process.on('message', receive);
      context.signal?.addEventListener('abort', cancel, { once: true });
      if (context.signal?.aborted) return cancel();
      process.send?.({ type: 'desktop-interface', id, args }, (error) => {
        if (error) finish(undefined, 'The OPHION desktop process is unavailable.');
      });
    }),
  });
}
