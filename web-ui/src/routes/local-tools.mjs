// /api/local-tools: the local tools center (status, settings, summaries) and the
// token-protected bridge used by the MCP server that Claude/Codex call.
import { timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { fail, json, readBody } from '../http/respond.mjs';
import { voiceStatus } from '../voice/transcription.mjs';

export const LOCAL_BRIDGE_PREFIX = '/api/local-bridge/';

export function registerLocalToolRoutes(router, { localTools }) {
  if (!localTools) return;
  router.get('/api/local-tools', async ({ res }) => json(res, 200, await localTools.status(await voiceStatus())));
  router.post('/api/local-tools/settings', async ({ req, res }) => json(res, 200, { settings: await localTools.updateSettings(await readBody(req)) }));
  router.post('/api/local-tools/unload', async ({ res }) => { localTools.llm.unload(); localTools.tts.unload(); return json(res, 200, { ok: true }); });
  router.get('/api/local-tools/search', async ({ res, url }) => {
    if (!localTools.enabled('search')) return fail(res, 409, 'A busca por significado está desligada na central de ferramentas.');
    return json(res, 200, { results: await localTools.search.search(url.searchParams.get('q') || '', { limit: Math.min(Number(url.searchParams.get('limit')) || 8, 20) }) });
  });
  router.post('/api/local-tools/image', async ({ req, res }) => {
    if (!localTools.enabled('image')) return fail(res, 409, 'O kit de imagem está desligado na central de ferramentas.');
    const body = await readBody(req);
    return json(res, 202, await localTools.image.start(String(body.op || ''), { data: body.data, name: String(body.name || 'imagem.png'), quality: body.quality === 'fine' ? 'fine' : 'fast' }));
  });
  router.post('/api/local-tools/generate', async ({ req, res }) => {
    if (!localTools.enabled('image')) return fail(res, 409, 'O kit de imagem está desligado na central de ferramentas.');
    const body = await readBody(req, 16 * 1024);
    return json(res, 202, await localTools.image.generate(String(body.prompt || ''), { size: body.size }));
  });
  router.get(/^\/api\/local-tools\/image\/([a-f0-9-]{36})$/, ({ res, params: [id] }) => json(res, 200, localTools.image.view(id)));
  router.post('/api/local-tools/minutes', async ({ req, res }) => {
    if (!localTools.enabled('assistant')) return fail(res, 409, 'O assistente local está desligado na central de ferramentas.');
    const body = await readBody(req, 16 * 1024);
    if (!/^[a-f0-9-]{36}$/u.test(String(body.sessionId || ''))) return fail(res, 400, 'Gravação inválida.');
    return json(res, 202, localTools.minutes.start(body.sessionId, { title: body.title || '' }));
  });
  router.get('/api/local-tools/minutes', async ({ res }) => json(res, 200, { items: await localTools.minutes.list() }));
  router.get(/^\/api\/local-tools\/minutes\/jobs\/([a-f0-9-]{36})$/, ({ res, params: [id] }) => json(res, 200, localTools.minutes.view(id)));
  router.get(/^\/api\/local-tools\/minutes\/([a-f0-9-]{36})$/, async ({ res, params: [id] }) => json(res, 200, await localTools.minutes.get(id)));
  router.post('/api/local-tools/refine-text', async ({ req, res }) => {
    const body = await readBody(req, 64 * 1024);
    return json(res, 200, await localTools.refineText(body?.text));
  });
  router.post('/api/local-tools/reindex', async ({ res }) => { localTools.search.backfill().catch(() => {}); return json(res, 202, { started: true }); });
  // Natural voice: GET so the phone can stream chunk after chunk; returns Ogg/Opus.
  router.get('/api/tts', async ({ res, url }) => {
    if (!localTools.enabled('tts')) return fail(res, 409, 'A voz natural está desligada na central de ferramentas.');
    const settings = localTools.settings.get().tts;
    const audio = await localTools.tts.speak(url.searchParams.get('text') || '', {
      voice: url.searchParams.get('voice') || settings.voice,
      speed: Number(url.searchParams.get('speed')) || settings.speed,
    });
    res.writeHead(200, { 'Content-Type': 'audio/ogg', 'Content-Length': audio.length, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    res.end(audio);
  });
  // Detailed summary: saved per conversation, generated in the background (incremental).
  router.get(/^\/api\/local-tools\/summaries\/jobs\/([a-f0-9-]{36})$/, ({ res, params: [id] }) => json(res, 200, localTools.digest.jobView(id)));
  router.get(/^\/api\/local-tools\/summaries\/([a-zA-Z0-9_-]{1,100})$/, async ({ res, params: [id] }) => json(res, 200, { summary: localTools.summaryOf(id), digest: await localTools.digest.view(id) }));
  router.post(/^\/api\/local-tools\/summaries\/([a-zA-Z0-9_-]{1,100})$/, async ({ req, res, params: [id] }) => {
    if (!localTools.enabled('assistant')) return fail(res, 409, 'O assistente local está desligado na central de ferramentas.');
    const body = await readBody(req, 4096).catch(() => ({}));
    return json(res, 202, { job: localTools.digest.start(id, { force: body?.force === true }) });
  });
}

function tokenMatches(expected, given) {
  const a = Buffer.from(String(expected || '')); const b = Buffer.from(String(given || ''));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function hostAddresses() {
  return new Set(Object.values(networkInterfaces()).flat().filter(Boolean).map((a) => a.address.replace(/^::ffff:/u, '')));
}

/** Same machine (loopback or the server's own address, never through the proxy) and the bridge token. */
export function bridgeAllowed(localTools, req) {
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/u, '');
  const local = String(req.socket?.localAddress || '').replace(/^::ffff:/u, '');
  // A process on this host reaching the listen address may leave from another of the host's own
  // addresses (e.g. the primary IP), so any local interface address counts as "this machine".
  if ((!['127.0.0.1', '::1'].includes(remote) && remote !== local && !hostAddresses().has(remote)) || req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) return { status: 403, message: 'Acesso restrito ao próprio servidor.' };
  if (!tokenMatches(localTools.token, String(req.headers.authorization || '').replace(/^Bearer\s+/iu, ''))) return { status: 401, message: 'Token inválido.' };
  return null;
}

/** Loopback-only, bearer-token bridge for the MCP server process (no browser session). */
export async function handleLocalBridge(localTools, req, res, pathName) {
  // Same machine only: loopback, or a connection from the server's own listen address (no proxy).
  const denied = bridgeAllowed(localTools, req);
  if (denied) return fail(res, denied.status, denied.message);
  if (!localTools.enabled('mcp')) return fail(res, 409, 'As ferramentas locais estão desligadas para os agentes na central.');
  try {
    if (req.method === 'GET' && pathName === `${LOCAL_BRIDGE_PREFIX}status`) {
      const status = await localTools.status(await voiceStatus());
      return json(res, 200, { mode: status.settings.mode, tools: status.tools.map(({ id, label, description, available, state, model }) => ({ id, label, description, available, state, model })) });
    }
    if (req.method === 'POST' && pathName === `${LOCAL_BRIDGE_PREFIX}search`) {
      const body = await readBody(req, 16 * 1024);
      if (!localTools.enabled('search')) return fail(res, 409, 'A busca por significado está desligada na central.');
      const results = await localTools.search.search(String(body.query || ''), { limit: Math.min(Number(body.limit) || 6, 12) });
      return json(res, 200, { results: results.map((r) => ({ ...r, summary: localTools.summaryOf(r.threadId)?.summary || '' })) });
    }
    if (req.method === 'POST' && pathName === `${LOCAL_BRIDGE_PREFIX}image`) {
      const body = await readBody(req, 16 * 1024);
      if (!localTools.enabled('image')) return fail(res, 409, 'O kit de imagem está desligado na central.');
      const started = body.op === 'generate'
        ? await localTools.image.generate(String(body.prompt || ''), { size: body.size })
        : await localTools.image.start(String(body.op || ''), { path: String(body.path || ''), quality: body.quality === 'fine' ? 'fine' : 'fast' });
      const job = await localTools.image.wait(started.id);
      if (job.status === 'failed') return fail(res, 422, job.error);
      return json(res, 200, { path: job.result.path || '', text: job.result.text ?? null, width: job.result.width, height: job.result.height, prompt: job.result.prompt || '' });
    }
    if (req.method === 'GET' && pathName === `${LOCAL_BRIDGE_PREFIX}skills`) {
      return json(res, 200, { skills: (await localTools.skills.list()).filter((s) => s.status === 'approved').map(({ name, description }) => ({ name, description })) });
    }
    if (req.method === 'POST' && pathName === `${LOCAL_BRIDGE_PREFIX}skill`) {
      const body = await readBody(req, 4096);
      return json(res, 200, await localTools.skills.load(String(body.name || '')));
    }
    if (req.method === 'POST' && pathName === `${LOCAL_BRIDGE_PREFIX}ask`) {
      const body = await readBody(req, 256 * 1024);
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) return fail(res, 400, 'Informe o pedido.');
      const text = await localTools.ask(body.prompt, { system: typeof body.system === 'string' ? body.system : '', maxTokens: Math.min(Number(body.maxTokens) || 600, 1500), task: String(body.task || 'pedido do agente').slice(0, 60) });
      return json(res, 200, { text });
    }
    return fail(res, 404, 'Rota não encontrada.');
  } catch (error) { return fail(res, error.statusCode || 500, error.message || 'Falha no assistente local.'); }
}
