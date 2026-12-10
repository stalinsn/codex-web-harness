// Harness Desktop: paired computers, the two control switches and the command channel.
//  /api/devices/*      browser session (Web Harness page, also inside the desktop app)
//  /api/device-link/*  the desktop app itself, with its device token (no browser session)
//  /api/local-bridge/pc/*  MCP bridge (loopback + token), checked by the caller
import { fail, json, readBody } from '../http/respond.mjs';

export const DEVICE_LINK_PREFIX = '/api/device-link/';
const ID = '([0-9a-f-]{36})';

export function registerDeviceRoutes(router, { devices }) {
  if (!devices) return;
  router.get('/api/devices', async ({ res }) => json(res, 200, { devices: devices.list() }));
  router.get('/api/devices/audit', async ({ res, url }) => json(res, 200, { entries: devices.audit(Math.min(Number(url.searchParams.get('limit')) || 100, 300)) }));
  router.get('/api/devices/feed', async ({ res, url }) => json(res, 200, devices.feed(Number(url.searchParams.get('since')) || 0)));
  router.get('/api/devices/frame', async ({ res }) => {
    const frame = devices.frame();
    if (!frame) return json(res, 404, { error: 'Nenhuma captura ainda.' });
    const body = Buffer.from(frame.data, 'base64');
    res.writeHead(200, { 'Content-Type': frame.mimeType, 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(body);
  });
  router.post('/api/devices/register', async ({ req, res }) => json(res, 200, await devices.register(await readBody(req, 4096))));
  router.post(new RegExp(`^/api/devices/${ID}/control$`, 'u'), async ({ req, res, params }) => {
    const body = await readBody(req, 4096);
    return json(res, 200, { device: await devices.setSwitch(params[0], 'web', body.enabled === true, body.password, { origin: 'web' }) });
  });
  router.post(new RegExp(`^/api/devices/${ID}/rename$`, 'u'), async ({ req, res, params }) => json(res, 200, { device: await devices.rename(params[0], (await readBody(req, 4096)).name) }));
  router.delete(new RegExp(`^/api/devices/${ID}$`, 'u'), async ({ res, params }) => { await devices.revoke(params[0]); return json(res, 200, { ok: true }); });
}

export async function handleDeviceLink(devices, req, res, pathName) {
  // The reverse proxy strips Authorization, so the app sends its token in X-Harness-Device.
  const device = devices.authenticate(req.headers['x-harness-device'] || req.headers.authorization);
  if (!device) return fail(res, 401, 'Computador não pareado ou revogado.');
  const route = pathName.slice(DEVICE_LINK_PREFIX.length);
  try {
    if (req.method === 'GET' && route === 'poll') {
      const url = new URL(req.url, 'http://localhost');
      return json(res, 200, await devices.poll(device, { version: url.searchParams.get('v') || '' }));
    }
    if (req.method === 'POST' && route === 'result') {
      const body = await readBody(req, 24 * 1024 * 1024);
      return json(res, 200, { accepted: devices.result(device, body) });
    }
    if (req.method === 'POST' && route === 'control') {
      const body = await readBody(req, 4096);
      const panic = body.panic === true;
      return json(res, 200, { device: await devices.setSwitch(device.id, 'desktop', panic ? false : body.enabled === true, body.password, { panic, origin: 'desktop', reason: ['app iniciado', 'app fechado', 'pareamento desfeito'].includes(body.reason) ? body.reason : '' }) });
    }
    return fail(res, 404, 'Rota não encontrada.');
  } catch (error) { return fail(res, error.statusCode || 500, error.message || 'Falha no canal do computador.'); }
}

export async function handleDeviceBridge(devices, req, res, route) {
  try {
    if (req.method === 'GET' && route === 'status') return json(res, 200, { devices: devices.list() });
    if (req.method === 'POST' && route === 'invoke') {
      const body = await readBody(req, 8 * 1024 * 1024);
      if (typeof body.tool !== 'string' || !body.tool) return fail(res, 400, 'Informe a ferramenta.');
      return json(res, 200, await devices.invoke(body));
    }
    return fail(res, 404, 'Rota não encontrada.');
  } catch (error) { return fail(res, error.statusCode || 500, error.message || 'Falha no computador.'); }
}
