// Voice transcription, VPS health and bootstrap data.
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { config, limits } from '../config.mjs';
import { getVpsHealth } from '../health/index.mjs';
import { json, readBody } from '../http/respond.mjs';
import { getProjectGroups, getProjects } from '../projects.mjs';
import { mergeThreads } from './threads.mjs';
import { subagentThreadIds } from '../threads/codex-sessions.mjs';
import { addVoiceChunk, cancelTranscription, closeVoiceSession, createVoiceSession, finishVoiceSession, getTranscription, getVoiceSession, startTranscription, voiceEngines, voiceStatus, warmVoice } from '../voice/transcription.mjs';

const JOB_ID = /^\/api\/voice\/transcriptions\/([a-f0-9-]{36})$/;
const SESSION = (suffix = '') => new RegExp(`^/api/voice/sessions/([a-f0-9-]{36})${suffix}$`);

export function registerSystemRoutes(router, { codex, localThreads }) {
  router.get('/api/voice', async ({ res }) => json(res, 200, await voiceStatus()));
  router.get('/api/voice/engines', ({ res }) => json(res, 200, voiceEngines()));
  router.post('/api/voice/warm', ({ res }) => { warmVoice(); return json(res, 202, voiceEngines()); });
  router.post('/api/voice/transcriptions', async ({ req, res }) => json(res, 202, await startTranscription(await readBody(req, limits.maxVoiceBody))));
  router.get(JOB_ID, ({ res, params: [id] }) => json(res, 200, getTranscription(id)));
  router.delete(JOB_ID, ({ res, params: [id] }) => json(res, 200, cancelTranscription(id)));
  // Streaming dictation: the phone uploads short chunks while the user is still talking.
  router.post('/api/voice/sessions', async ({ res }) => json(res, 201, await createVoiceSession()));
  router.post(SESSION('/chunks'), async ({ req, res, params: [id] }) => json(res, 202, addVoiceChunk(id, await readBody(req, limits.maxVoiceBody))));
  router.get(SESSION(), ({ res, params: [id] }) => json(res, 200, getVoiceSession(id)));
  router.post(SESSION('/finish'), ({ res, params: [id] }) => json(res, 200, finishVoiceSession(id)));
  router.delete(SESSION(), ({ res, params: [id] }) => json(res, 200, closeVoiceSession(id)));

  router.get('/api/server-health', async ({ res, url }) => json(res, 200, await getVpsHealth(url.searchParams.get('refresh') === 'true')));
  router.get('/api/health', ({ res }) => json(res, 200, { online: true, codex: codex.ready, service: 'codex-web-harness' }));

  router.get('/api/account-data', async ({ res, url }) => {
    await codex.refreshAccountData(url.searchParams.get('refresh') === 'true');
    return json(res, 200, { models: codex.models, account: codex.account, rateLimits: codex.rateLimits, usage: codex.usage });
  });

  router.get('/api/bootstrap', async ({ res }) => {
    // The shell can render from cached account data. Refresh stale quota data in the
    // background so a page reload does not wait on several app-server RPCs.
    codex.refreshAccountData().catch((error) => console.error('Não foi possível atualizar os dados da conta:', error.message));
    const threads = await codex.rpc('thread/list', { limit: 50, sortKey: 'updated_at', sortDirection: 'desc' });
    const hiddenSubagents = await subagentThreadIds(config.codexHome);
    return json(res, 200, {
      models: codex.models,
      threads: mergeThreads(threads.data || [], localThreads.list(), localThreads.internalCodexThreadIds(), hiddenSubagents),
      projects: await getProjects(),
      projectGroups: await getProjectGroups(),
      account: codex.account,
      rateLimits: codex.rateLimits,
      usage: codex.usage,
      pending: [...codex.pendingRequests.values()],
      defaultCwd: config.defaultCwd,
      projectsRoot: join(await realpath(config.homeDir), 'projects'),
      server: { online: true, version: '1.0.0' },
    });
  });
}
