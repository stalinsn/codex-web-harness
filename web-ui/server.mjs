import { synthesizeHandoff } from './src/local/handoff.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
// Codex Web Harness entry point.
import { createServer } from 'node:http';
import { ChatHandoff } from './src/accounts/chat-handoff.mjs';
import { AccountRegistry } from './src/accounts/registry.mjs';
import { LoginSessions } from './src/accounts/login-sessions.mjs';
import { AccountService } from './src/accounts/service.mjs';
import { createRequestHandler } from './src/app.mjs';
import { AuthManager } from './src/auth/auth-manager.mjs';
import { CodexAppServer } from './src/codex/app-server.mjs';
import { config } from './src/config.mjs';
import { EventHub } from './src/events.mjs';
import { IntegrationService } from './src/integrations/service.mjs';
import { IntegrationSessions } from './src/integrations/sessions.mjs';
import { StaticAssets } from './src/http/static.mjs';
import { TaskOrchestrator } from './src/tasks/orchestrator.mjs';
import { ServerTerminal } from './src/terminal/server-terminal.mjs';
import { LocalThreadStore } from './src/threads/local-store.mjs';
import { ProviderChat } from './src/threads/provider-chat.mjs';
import { LocalTools } from './src/local/tools.mjs';
import { SkillsLibrary } from './src/local/skills.mjs';
import { DeviceHub } from './src/devices/hub.mjs';
import { setVoicePolisher } from './src/voice/transcription.mjs';

const ACCOUNT_POLL_MS = 5 * 60 * 1000;

const events = new EventHub();
let localTools = null;
const emit = (type, data, options) => { events.emit(type, data, options); localTools?.observe(type, data); };
const codex = new CodexAppServer({ bin: config.codexBin, homeDir: config.homeDir, codexHome: config.codexHome, emit });
const auth = new AuthManager(config.authFile);
const registry = await new AccountRegistry().load();
const accounts = new AccountService({ registry, primaryCodex: codex, emit });
const localThreads = await new LocalThreadStore().load();
const orchestrator = new TaskOrchestrator({ accounts, primaryCodex: codex, emit, localThreads });
const chatHandoff = new ChatHandoff({ primaryCodex: codex, accounts, orchestrator, emit });
accounts.onOrchestratedThread = (threadId) => chatHandoff.markOrchestrated(threadId);
const logins = new LoginSessions({ accounts, emit });
const terminal = new ServerTerminal({ emit });
const providerChat = new ProviderChat({ store: localThreads, accounts, emit });
const integrationSessions = new IntegrationSessions(config.integrationsFile);
const integrations = new IntegrationService({ auth, accounts, sessions: integrationSessions });
const assets = new StaticAssets({ publicDir: config.publicDir, prefix: config.prefix, dev: config.dev });
localTools = await new LocalTools({ emit }).load();
setVoicePolisher((text) => localTools.cleanTranscript(text), () => { if (localTools.enabled('assistant') && localTools.enabled('voiceCleanup')) localTools.llm.warm('fast'); });
localTools.skills = new SkillsLibrary({ tools: localTools, accounts });
providerChat.skillsIndex = () => localTools.skills.promptIndex();
providerChat.threadSummary = (threadId) => localTools.summaryOf(threadId);
providerChat.threadDigest = (threadId) => localTools.digest.get(threadId);
providerChat.synthesizeHistory = (_threadId, history) => synthesizeHandoff(localTools, history);
localTools.skills.sync().catch((failure) => console.error('Não foi possível sincronizar as skills:', failure.message));
setTimeout(() => localTools.skills.reviewPending().catch(() => {}), 90_000).unref();
// Conversation source for summaries: harness-held threads from the local store, the rest from Codex.
localTools.threadSource = async (threadId, { limit = 12 } = {}) => {
  const record = await localThreads.get(threadId);
  if (record) {
    return { name: record.thread.name || '', turns: record.turns || [], rename: (name) => localThreads.update(threadId, (stored) => { stored.thread.name = name; }).then(() => localThreads.flush(threadId)).then(() => emit('thread-updated', { threadId, thread: { ...record.thread, name } })) };
  }
  if (!codex.ready || localThreads.internalCodexThreadIds().includes(threadId)) return null;
  await codex.ensureResumed(threadId);
  const read = await codex.rpc('thread/read', { threadId });
  // Pages back through the history until `limit` turns (the summary reads whole conversations).
  const collected = []; let cursor = null;
  do {
    const page = await codex.rpc('thread/turns/list', { threadId, limit: Math.min(50, limit - collected.length), sortDirection: 'desc', itemsView: 'full', ...(cursor ? { cursor } : {}) });
    collected.push(...(page.data || []));
    cursor = page.nextCursor || null;
  } while (cursor && collected.length < limit);
  return { name: read.thread?.name || '', turns: collected.reverse(), rename: (name) => codex.rpc('thread/name/set', { threadId, name }) };
};
localTools.search.threadSource = localTools.threadSource;
localTools.search.threadLister = async () => {
  const local = localThreads.list({ archived: false, search: '' });
  const remote = codex.ready ? (await codex.rpc('thread/list', { limit: 100, sortKey: 'updated_at', sortDirection: 'desc' }).catch(() => ({}))).data || [] : [];
  const hidden = new Set(localThreads.internalCodexThreadIds());
  return [...local, ...remote.filter((t) => !hidden.has(t.id))];
};
// Background index of existing conversations: shortly after start, then a few times a day.
setTimeout(() => localTools.search.backfill().catch(() => {}), 3 * 60_000).unref();
setInterval(() => localTools.search.backfill().catch(() => {}), 6 * 3600_000).unref();
const devices = await new DeviceHub({ auth, emit }).load();
const server = createServer(createRequestHandler({ auth, codex, events, assets, accounts, orchestrator, logins, terminal, localThreads, providerChat, integrations, localTools, devices }));

await Promise.all([auth.initialize(), assets.load(), integrationSessions.load()]);

server.listen(config.port, config.host, () => {
  writeFile(join(config.codexHome, 'harness-local.endpoint'), `${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}\n`, { mode: 0o600 }).catch(() => {});
  console.log(`Codex web UI ouvindo em ${config.host}:${config.port}.`);
  codex.start();
  orchestrator.load().catch((error) => console.error('Não foi possível carregar as tarefas contínuas:', error.message));
  setTimeout(() => accounts.checkAll().catch(() => {}), 5000).unref();
});

setInterval(() => { if (codex.ready) codex.refreshAccountData(true).catch(() => {}); }, ACCOUNT_POLL_MS).unref();

function stop() {
  orchestrator.stopAll();
  logins.stopAll();
  terminal.stopAll();
  providerChat.stopAll();
  localTools?.llm.unload();
  localTools?.tts.unload();
  localTools?.search.unload();
  accounts.stop();
  codex.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
