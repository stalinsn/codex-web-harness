import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalThreadStore, isLocalThread } from '../src/threads/local-store.mjs';
import { transcriptOf } from '../src/threads/provider-chat.mjs';
import { TurnRecorder, toolItem } from '../src/threads/recorder.mjs';
import { canonicalThreadId } from '../public/js/thread-identity.js';
import { reconcileCodexSessions } from '../src/threads/codex-sessions.mjs';

test('native sessions and consolidated branches open their canonical conversation', () => {
  const threads = [
    { id: 'ext-main', name: 'LMS', internalCodexThreadIds: ['native-original', 'native-new'], mergedThreadIds: ['ext-branch'] },
    { id: 'unrelated', name: 'LMS' },
  ];
  for (const id of ['native-original', 'native-new', 'ext-branch', 'ext-main']) assert.equal(canonicalThreadId(id, threads), 'ext-main');
  assert.equal(canonicalThreadId('unrelated', threads), 'unrelated');
  assert.equal(canonicalThreadId(null, threads), null);
});

test('recovery links interrupted Codex sessions without claiming unrelated conversations', () => {
  const record = {
    thread: { id: 'ext-main', name: 'LMS', cwd: '/projects/lms' },
    turns: [
      { startedAt: 1000.1, account: { provider: 'codex' } },
      { startedAt: 2000.1, account: { provider: 'codex' } },
    ],
  };
  const sessions = [
    { id: 'first', createdAt: 1000120, title: 'LMS', cwd: '/projects/lms' },
    { id: 'latest', createdAt: 2000120, title: 'LMS', cwd: '/projects/lms', model: 'gpt-6-luna' },
    { id: 'different-folder', createdAt: 2000120, title: 'LMS', cwd: '/projects/other' },
    { id: 'later-chat', createdAt: 3000120, title: 'LMS', cwd: '/projects/lms' },
    { id: 'subagent', createdAt: 2000120, title: 'LMS', cwd: '/projects/lms', isSubagent: true },
  ];
  assert.equal(reconcileCodexSessions(record, sessions), true);
  assert.deepEqual(record.thread.internalCodexThreadIds, ['first', 'latest']);
  assert.equal(record.sessions.codex, 'latest');
  assert.equal(record.sessionTurnCounts.codex, 2);
  assert.equal(reconcileCodexSessions(record, sessions), false);
});

test('provider tools map to Codex item types', () => {
  assert.equal(toolItem({ name: 'Bash', input: { command: 'ls' } }, 'i').type, 'commandExecution');
  assert.equal(toolItem({ name: 'run_shell_command', input: { command: 'ls' } }, 'i').command, 'ls');
  assert.deepEqual(toolItem({ name: 'Edit', input: { file_path: 'a.js', new_string: 'x' } }, 'i').changes.map((change) => change.path), ['a.js']);
  assert.equal(toolItem({ name: 'google_web_search', input: { query: 'q' } }, 'i').type, 'webSearch');
  assert.equal(toolItem({ name: 'mcp__docs__read' }, 'i').type, 'mcpToolCall');
});

test('a recorded turn stores Codex-shaped items and emits app-server notifications', async () => {
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-threads-')) }).load();
  const record = await store.create({ cwd: '/tmp', accountId: 'claude-1', provider: 'claude-code' });
  assert.ok(isLocalThread(record.thread.id));
  const sent = [];
  const recorder = new TurnRecorder({ store, threadId: record.thread.id, emit: (type, data) => sent.push([type, data.method || '']) });
  await recorder.start({ text: 'Olá' });
  await recorder.handle({ type: 'reasoning', text: 'pensando', key: 'm1:0' });
  await recorder.handle({ type: 'text', text: 'Vou ', key: 'm2:0', delta: true });
  await recorder.handle({ type: 'text', text: 'olhar.', key: 'm2:0', delta: true });
  await recorder.handle({ type: 'tool', id: 't1', name: 'Bash', input: { command: 'ls' } });
  await recorder.handle({ type: 'tool-result', id: 't1', output: 'README.md' });
  await recorder.handle({ type: 'text', text: 'Pronto.', key: 'm3:0' });
  await recorder.finish({ status: 'completed' });
  const stored = await store.get(record.thread.id);
  const items = stored.turns[0].items;
  assert.deepEqual(items.map((item) => item.type), ['userMessage', 'reasoning', 'agentMessage', 'commandExecution', 'agentMessage']);
  assert.equal(items[2].text, 'Vou olhar.');
  assert.equal(items[2].phase, 'commentary');
  assert.ok(items[2].createdAt >= stored.turns[0].startedAt);
  assert.ok(items[2].createdAt <= stored.turns[0].completedAt);
  assert.equal(items[3].aggregatedOutput, 'README.md');
  assert.equal(items.at(-1).phase, 'final_answer');
  assert.equal(stored.turns[0].status, 'completed');
  assert.equal(stored.thread.preview, 'Olá');
  const methods = sent.map(([type, method]) => method || type);
  assert.ok(methods.includes('turn/started') && methods.includes('item/agentMessage/delta') && methods.includes('turn-completed'));
});

test('transcripts keep the user messages and final answers', () => {
  const text = transcriptOf([{ items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'Pergunta' }] },
    { type: 'agentMessage', text: 'rascunho', phase: 'commentary' },
    { type: 'agentMessage', text: 'Resposta', phase: 'final_answer' },
  ] }]);
  assert.equal(text, 'Usuário: Pergunta\n\nAssistente: Resposta');
});

test('concurrent updates of an evicted thread are not lost', async () => {
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-threads-')) }).load();
  const { thread } = await store.create({ cwd: '/tmp', accountId: 'a', provider: 'claude-code' });
  await store.flush(thread.id);
  store.cache.delete(thread.id);
  await Promise.all([
    store.update(thread.id, (record) => { record.queue.push('A'); }),
    store.update(thread.id, (record) => { record.queue.push('B'); }),
  ]);
  await store.flush(thread.id);
  store.cache.delete(thread.id);
  assert.deepEqual((await store.get(thread.id)).queue.sort(), ['A', 'B']);
});

test('one turn per conversation: a concurrent send is queued', async () => {
  const { ProviderChat } = await import('../src/threads/provider-chat.mjs');
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-threads-')) }).load();
  const account = { id: 'claude-1', label: 'Claude', provider: 'claude-code' };
  let running = 0;
  let maxRunning = 0;
  const accounts = {
    registry: { get: (id) => (id === account.id ? account : null), rotation: { order: [], autoContinue: false } },
    availability: () => ({ ok: true }),
    runSegment: async () => {
      running += 1; maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 80));
      running -= 1;
      return { status: 'completed', text: 'ok', sessionId: 's1' };
    },
  };
  const chat = new ProviderChat({ store, accounts, emit: () => {} });
  const { thread } = await store.create({ cwd: '/tmp', accountId: account.id, provider: account.provider });
  const results = await Promise.all([chat.send({ threadId: thread.id, text: 'um' }), chat.send({ threadId: thread.id, text: 'dois' })]);
  assert.equal(results.filter((result) => result.queued).length, 1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(maxRunning, 1);
  const record = await store.get(thread.id);
  assert.deepEqual(record.turns.map((turn) => turn.status), ['completed', 'completed']);
  assert.equal(record.queue.length, 0);
});

test('merged thread lists keep the Codex order and slot local threads by time', async () => {
  const { mergeThreads } = await import('../src/routes/threads.mjs');
  const codex = [{ id: 'a', updatedAt: 50 }, { id: 'b', updatedAt: 90 }, { id: 'c', updatedAt: 10 }];
  const local = [{ id: 'x', updatedAt: 70 }, { id: 'y', updatedAt: 5 }];
  assert.deepEqual(mergeThreads(codex, local).map((thread) => thread.id), ['x', 'a', 'b', 'c', 'y']);
});

test('a turn started from the queue keeps the time the message was sent', async () => {
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-threads-')) }).load();
  const record = await store.create({ cwd: '/tmp', accountId: 'claude-1', provider: 'claude-code' });
  const queuedAt = Math.floor(Date.now() / 1000) - 120;
  await new TurnRecorder({ store, threadId: record.thread.id, emit() {} }).start({ text: 'Enviada durante a resposta anterior', queuedAt });
  await new TurnRecorder({ store, threadId: record.thread.id, emit() {} }).start({ text: 'Enviada direto' });
  const [queued, direct] = (await store.get(record.thread.id)).turns;
  assert.equal(queued.queuedAt, queuedAt);
  assert.ok(queued.startedAt - queued.queuedAt >= 120);
  assert.equal('queuedAt' in direct, false);
});


test('local context usage follows the active account and session without using stale accounts', async () => {
  const { localContextUsage } = await import('../src/routes/local-threads.mjs');
  const snapshot = { tokenUsage: { last: { totalTokens: 200 }, modelContextWindow: 1000 } };
  const accounts = { codex: { id: 'codex', primary: true, provider: 'codex' }, claude: { id: 'claude', provider: 'claude-code' } };
  const chat = { running: new Map(), accounts: { registry: { get: (id) => accounts[id] }, primaryCodex: { codexHome: '/codex' }, codexServers: new Map([['/codex', { threadContextUsage: new Map([['session', snapshot]]) }]]) } };
  const record = { lastAccountId: 'codex', sessions: { codex: 'session' } };
  assert.equal(localContextUsage(record, chat, 'ext'), snapshot);
  chat.running.set('ext', { accountId: 'claude', sessionId: '' });
  assert.equal(localContextUsage(record, chat, 'ext'), null);
  chat.running.set('ext', { accountId: 'codex', sessionId: 'other' });
  assert.equal(localContextUsage(record, chat, 'ext'), null);
  chat.running.set('ext', { accountId: 'codex', sessionId: 'session' });
  assert.equal(localContextUsage(record, chat, 'ext'), snapshot);
});

test('a recorded turn keeps the model the provider reported', async () => {
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-threads-')) }).load();
  const record = await store.create({ cwd: '/tmp', accountId: 'claude-1', provider: 'claude-code' });
  const recorder = new TurnRecorder({ store, threadId: record.thread.id, emit() {} });
  await recorder.start({ text: 'Olá' });
  await recorder.setModel('claude-opus-5-5');
  await recorder.finish({ status: 'completed', finalText: 'ok' });
  assert.equal((await store.get(record.thread.id)).turns[0].model, 'claude-opus-5-5');
});

test('uma conversa continua no Codex quando Claude atinge limite', async () => {
  const { ProviderChat } = await import('../src/threads/provider-chat.mjs');
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-rotate-')) }).load();
  const claude = { id: 'claude-handoff-test', label: 'Claude', provider: 'test-provider', enabled: true };
  const codex = { id: 'codex', label: 'Codex', provider: 'codex', primary: true, enabled: true };
  const server = { ready: true, models: [{ id: 'codex-teste', defaultReasoningEffort: 'medium' }], refreshAccountData: async () => {}, defaultModelId: () => 'codex-teste' };
  const seen = [];
  const accounts = {
    registry: { get: (id) => [claude, codex].find((a) => a.id === id), rotation: { order: [claude.id, codex.id], autoContinue: true } },
    availability: () => ({ ok: true }), codexServerFor: () => server,
    pick: (order, { exclude }) => order.map((id) => [claude, codex].find((a) => a.id === id)).find((a) => a && !exclude.includes(a.id)),
    runSegment: async (account) => { seen.push([account.id, account.model, account.effort]); return account.id === claude.id ? { status: 'rate-limited', text: '', error: 'limit', sessionId: '' } : { status: 'completed', text: 'continuado', sessionId: '' }; },
  };
  const chat = new ProviderChat({ store, accounts, emit() {} });
  const { thread } = await store.create({ cwd: '/tmp', accountId: claude.id, provider: claude.provider });
  await chat.send({ threadId: thread.id, text: 'Faça a tarefa' });
  for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(seen[0][0], claude.id);
  assert.deepEqual(seen[1], [codex.id, 'codex-teste', 'medium']);
  const record = await store.get(thread.id);
  assert.match(record.turns[1].items[0].content[0].text, /Modelo codex-teste · Esforço Médio/);
});

test('mensagem nova usa próxima conta quando a selecionada está acima do limite', async () => {
  const { ProviderChat } = await import('../src/threads/provider-chat.mjs');
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-rotate-')) }).load();
  const claude = { id: 'claude-threshold-test', label: 'Claude', provider: 'test-provider', enabled: true };
  const codex = { id: 'codex-threshold-test', label: 'Codex', provider: 'codex', primary: true, enabled: true };
  const server = { ready: true, models: [], refreshAccountData: async () => {}, defaultModelId: () => '' };
  const seen = [];
  const accounts = {
    registry: { get: (id) => [claude, codex].find((a) => a.id === id), rotation: { order: [claude.id, codex.id], autoContinue: true } },
    availability: (account) => account.id === claude.id ? { ok: false, reason: 'Uso em 99%', usageLimited: true } : { ok: true },
    codexServerFor: () => server, pick: () => codex,
    runSegment: async (account) => { seen.push(account.id); return { status: 'completed', text: 'ok', sessionId: '' }; },
  };
  const chat = new ProviderChat({ store, accounts, emit() {} });
  const { thread } = await store.create({ cwd: '/tmp', accountId: claude.id, provider: claude.provider });
  const result = await chat.send({ threadId: thread.id, accountId: claude.id, text: 'Próxima tarefa', model: 'modelo-do-claude' });
  for (let i = 0; i < 100 && !seen.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(result.switchedFrom, 'Claude');
  assert.deepEqual(seen, [codex.id]);
});

test('somente uma passagem proativa confirmada continua automaticamente', async () => {
  const { ProviderChat } = await import('../src/threads/provider-chat.mjs');
  const { PROACTIVE_HANDOFF_MARKER } = await import('../src/accounts/service.mjs');
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-proactive-')) }).load();
  const first = { id: 'first-proactive', label: 'Claude', provider: 'test-provider', enabled: true };
  const next = { id: 'next-proactive', label: 'Codex', provider: 'test-provider', model: 'modelo-de-teste', effort: 'high', enabled: true };
  const seen = [];
  const accounts = {
    registry: { get: (id) => [first, next].find((a) => a.id === id), rotation: { order: [first.id, next.id], autoContinue: true } },
    availability: () => ({ ok: true }), pick: () => next,
    runSegment: async (account, { controls, onEvent }) => {
      seen.push(account.id);
      if (account.id === first.id) {
        controls.proactiveRequested = true; controls.proactivePercent = 99;
        onEvent({ type: 'text', text: `Resumo para continuar. ${PROACTIVE_HANDOFF_MARKER}`, key: 'final' });
        return { status: 'completed', text: `Resumo para continuar. ${PROACTIVE_HANDOFF_MARKER}`, sessionId: '' };
      }
      return { status: 'completed', text: 'Continuação concluída.', sessionId: '' };
    },
  };
  const chat = new ProviderChat({ store, accounts, emit() {} });
  const { thread } = await store.create({ cwd: '/tmp', accountId: first.id, provider: first.provider });
  await chat.send({ threadId: thread.id, text: 'Continue a tarefa' });
  for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen, [first.id, next.id]);
  const record = await store.get(thread.id);
  const handoffTurn = record.turns[1];
  assert.match(handoffTurn.items[0].content[0].text, /Continuando em Codex · Modelo modelo-de-teste · Esforço Alto/);
  assert.equal(handoffTurn.account.model, 'modelo-de-teste');
  assert.equal(handoffTurn.account.effortDisplay, 'Alto');
  assert.ok(!JSON.stringify(record.turns[0].items).includes(PROACTIVE_HANDOFF_MARKER));
});


test('novo chat acima do limite escolhe Codex sem reaproveitar o modelo de Claude', async () => {
  const { routeNewTurnAccount } = await import('../src/routes/turns.mjs');
  const registry = { rotation: { order: ['claude-1', 'codex'], autoContinue: true }, get: (id) => ({ id }) };
  const accounts = { registry, availability: () => ({ ok: false, usageLimited: true }), pick: () => ({ id: 'codex' }) };
  const original = { accountId: 'claude-1', model: 'claude-opus', effort: 'high', text: 'ola' };
  assert.deepEqual(routeNewTurnAccount(original, accounts), { accountId: 'codex', text: 'ola' });
  assert.equal(original.model, 'claude-opus');
  assert.equal(routeNewTurnAccount({ ...original, threadId: 'ext-existing' }, accounts).accountId, 'claude-1');
  registry.rotation.autoContinue = false;
  assert.equal(routeNewTurnAccount(original, accounts).accountId, 'claude-1');
});

test('passagem antecipada sem confirmação não inicia outra conta', async () => {
  const { ProviderChat } = await import('../src/threads/provider-chat.mjs');
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'harness-no-handoff-')) }).load();
  const first = { id: 'first-no-marker', label: 'Claude', provider: 'test-provider' };
  const next = { id: 'next-no-marker', label: 'Codex', provider: 'test-provider' };
  const seen = [];
  const accounts = {
    registry: { get: (id) => [first, next].find((a) => a.id === id), rotation: { order: [first.id, next.id], autoContinue: true } },
    availability: () => ({ ok: true }), pick: () => next,
    runSegment: async (account, { controls, onEvent }) => {
      seen.push(account.id); controls.proactiveRequested = true; controls.proactivePercent = 99;
      onEvent({ type: 'text', text: 'A tarefa já foi concluída.', key: 'final' });
      return { status: 'completed', text: 'A tarefa já foi concluída.', sessionId: '' };
    },
  };
  const chat = new ProviderChat({ store, accounts, emit() {} });
  const { thread } = await store.create({ cwd: '/tmp', accountId: first.id, provider: first.provider });
  await chat.send({ threadId: thread.id, text: 'Tarefa' });
  for (let i = 0; i < 100 && chat.isRunning(thread.id); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen, [first.id]);
});

test('passagem compacta conserva orientações, turnos antigos e recentes com limite de tamanho', async () => {
  const { buildHandoffHistory } = await import('../src/threads/provider-chat.mjs');
  const turns = Array.from({ length: 67 }, (_, n) => ({ status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: `Pedido ${n} ${'á'.repeat(400)}` }] },
    ...(n === 4 ? [{ type: 'userMessage', content: [{ type: 'text', text: 'Orientação essencial 4' }] }] : []),
    { type: 'agentMessage', phase: 'final_answer', text: `Resposta ${n} ${'b'.repeat(500)} PENDÊNCIA-${n}` },
  ] }));
  const history = buildHandoffHistory(turns);
  assert.ok(history.includes('Pedido 0'));
  assert.ok(history.includes('Pedido 30'));
  assert.ok(history.includes('Pedido 66'));
  assert.ok(history.includes('Resposta 66'));
  assert.ok(history.includes('PENDÊNCIA-30'));
  assert.ok(history.includes('PENDÊNCIA-66'));
  assert.ok(history.includes('Orientação essencial 4'));
  assert.ok(Buffer.byteLength(history) < 70000);
  assert.ok(history.includes('não são resumo verificado'));
});

test('passagem sinaliza quando histórico muito longo precisou ser amostrado', async () => {
  const { buildHandoffHistory } = await import('../src/threads/provider-chat.mjs');
  const turns = Array.from({ length: 140 }, (_, n) => ({ items: [{ type: 'userMessage', content: [{ type: 'text', text: `Item-${n}` }] }] }));
  const history = buildHandoffHistory(turns);
  assert.match(history, /96 de 132 turnos anteriores/);
  assert.ok(history.includes('Item-0'));
  assert.ok(history.includes('Item-131'));
  assert.ok(history.includes('Item-139'));
});

test('síntese local é chamada somente na troca e falha mantém o histórico', async () => {
  const { ProviderChat } = await import('../src/threads/provider-chat.mjs');
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'handoff-summary-')) }).load();
  const account = { id: 'provider-b', label: 'B', provider: 'test-provider' };
  const captured = []; let synthCalls = 0;
  const accounts = {
    registry: { get: () => account, rotation: { order: [account.id], autoContinue: false } },
    availability: () => ({ ok: true }),
    runSegment: async (_account, { prompt }) => { captured.push(prompt); return { status: 'completed', text: 'ok', sessionId: 'session-b' }; },
  };
  const chat = new ProviderChat({ store, accounts, emit() {} });
  chat.threadDigest = async () => ({ markdown: 'Resumo já salvo com decisões', turnCount: 1 });
  chat.synthesizeHistory = async (_id, history) => { synthCalls++; assert.ok(history.includes('Decisão antiga')); assert.ok(history.includes('Resumo já salvo com decisões')); throw new Error('modelo ocupado'); };
  const { thread } = await store.create({ cwd: '/tmp', accountId: 'provider-a', provider: 'test-provider' });
  await store.update(thread.id, (record) => { record.lastAccountId = 'provider-a'; record.turns.push({ status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Decisão antiga' }] }, { type: 'agentMessage', phase: 'final_answer', text: 'Feito.' }] }); });
  await chat.send({ threadId: thread.id, accountId: account.id, text: 'Continue' });
  for (let i = 0; i < 200 && chat.isRunning(thread.id); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(synthCalls, 1);
  assert.ok(captured[0].includes('Decisão antiga'));
  assert.ok(captured[0].includes('Resumo já salvo com decisões'));
  await chat.send({ threadId: thread.id, accountId: account.id, text: 'Mais uma' });
  for (let i = 0; i < 200 && chat.isRunning(thread.id); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(synthCalls, 1);
});

test('contexto Codex é associado à conversa visível e persiste sem confundir sessões', async () => {
  const { ProviderChat } = await import('../src/threads/provider-chat.mjs');
  const { localContextUsage } = await import('../src/routes/local-threads.mjs');
  const store = await new LocalThreadStore({ dir: await mkdtemp(join(tmpdir(), 'handoff-context-')) }).load();
  const account = { id: 'codex-context-test', label: 'Codex', provider: 'codex', primary: true };
  const server = { ready: true, models: [], refreshAccountData: async () => {}, defaultModelId: () => '', threadContextUsage: new Map() };
  const events = [];
  const accounts = {
    registry: { get: (id) => id === account.id ? account : null, rotation: { order: [account.id], autoContinue: false } },
    primaryCodex: { codexHome: '/mock-context' }, codexServers: new Map([['/mock-context', server]]), codexServerFor: () => server,
    availability: () => ({ ok: true }),
    runSegment: async (_account, { onEvent, onCodexMessage }) => {
      onEvent({ type: 'session', sessionId: 'native-codex-session' });
      onEvent({ type: 'turn-started', sessionId: 'native-codex-session', turnId: 'inner' });
      onCodexMessage({ method: 'thread/tokenUsage/updated', params: { threadId: 'wrong-session', tokenUsage: { last: { totalTokens: 999 }, modelContextWindow: 1000 } } });
      onCodexMessage({ method: 'thread/tokenUsage/updated', params: { threadId: 'native-codex-session', tokenUsage: { last: { totalTokens: 123 }, modelContextWindow: 1000 } } });
      return { status: 'completed', text: 'ok', sessionId: 'native-codex-session' };
    },
  };
  const chat = new ProviderChat({ store, accounts, emit: (type, data) => events.push({ type, data }) });
  const { thread } = await store.create({ cwd: '/tmp', accountId: account.id, provider: account.provider });
  await chat.send({ threadId: thread.id, accountId: account.id, text: 'oi' });
  for (let i = 0; i < 200 && chat.isRunning(thread.id); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const record = await store.get(thread.id);
  const usage = localContextUsage(record, chat, thread.id);
  assert.equal(usage.tokenUsage.last.totalTokens, 123);
  assert.equal(usage.sessionId, 'native-codex-session');
  assert.equal(events.filter((event) => event.type === 'thread-usage' && event.data.threadId === thread.id).length, 1);
  assert.equal(chat.codexContextSnapshot(thread.id, account.id, 'another-session', record), null);
  chat.codexContextUsage.clear();
  assert.equal(localContextUsage(record, chat, thread.id).tokenUsage.last.totalTokens, 123);
});

test('síntese de passagem usa somente modelo local livre e não carrega nem enfileira', async () => {
  const { synthesizeHandoff } = await import('../src/local/handoff.mjs');
  const calls = [];
  const llm = { state: 'ready', busy: false, queue: [], modelId: 'fast', complete: async (opts) => { calls.push(opts); return 'Decisão: manter API.'; } };
  const tools = { llm, enabled: () => true };
  assert.equal(await synthesizeHandoff(tools, 'histórico da conversa'), 'Decisão: manter API.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'fast');
  assert.equal(calls[0].timeoutMs, 12000);
  assert.equal(calls[0].maxTokens, 350);
  llm.busy = true;
  assert.equal(await synthesizeHandoff(tools, 'histórico'), '');
  llm.busy = false; llm.state = 'idle';
  assert.equal(await synthesizeHandoff(tools, 'histórico'), '');
  llm.state = 'ready'; llm.queue.push({});
  assert.equal(await synthesizeHandoff(tools, 'histórico'), '');
  assert.equal(calls.length, 1);
  llm.queue.length = 0; llm.complete = async () => { throw new Error('falhou'); };
  assert.equal(await synthesizeHandoff(tools, 'histórico'), '');
});
