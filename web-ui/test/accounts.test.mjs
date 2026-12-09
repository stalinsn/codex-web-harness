import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexUsage } from '../src/accounts/codex-usage.mjs';
import { getParser, looksRateLimited, resetFromText } from '../src/accounts/parsers.mjs';
import { normalizeEffortPayload, normalizeModels, parseTextModels } from '../src/accounts/model-catalog.mjs';
import { expandArgs } from '../src/accounts/providers.mjs';
import { buildSegmentPrompt, goalFromThread, outcomeMarker } from '../src/tasks/prompt.mjs';

test('arg templates fill placeholders and drop empty optional groups', () => {
  const template = ['-p', '{prompt}', ['--model', '{model}'], ['--effort', '{effort}']];
  assert.deepEqual(expandArgs(template, { prompt: 'oi', model: 'opus', effort: '' }), ['-p', 'oi', '--model', 'opus']);
});

test('provider model catalogs normalize Codex and Antigravity JSON shapes', () => {
  const models = normalizeModels({ data: [
    { id: 'gemini-pro', displayName: 'Gemini Pro', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, 'low'] },
    { model: 'gemini-fast', name: 'Gemini Fast' },
    { id: 'gemini-pro', displayName: 'duplicate' },
  ] });
  assert.deepEqual(models, [
    { id: 'gemini-pro', label: 'Gemini Pro', isDefault: true, efforts: ['high', 'low'], defaultEffort: '', toolSupport: 'unknown' },
    { id: 'gemini-fast', label: 'Gemini Fast', isDefault: false, efforts: [], defaultEffort: '', toolSupport: 'unknown' },
  ]);
  assert.deepEqual(normalizeEffortPayload({ result: { availableEfforts: ['low', { name: 'high' }] } }), ['low', 'high']);
  assert.deepEqual(normalizeEffortPayload({ response: 'Effort is adjustable. Available effort tiers: low, medium, high, xhigh.' }), ['low', 'medium', 'high', 'xhigh']);
});

test('Antigravity CLI tabular model output exposes model variants and their effort choices', () => {
  const models = parseTextModels(`Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)`);
  assert.deepEqual(models, [
    { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', isDefault: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', toolSupport: 'unknown' },
    { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)', isDefault: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', toolSupport: 'unknown' },
    { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)', isDefault: false, efforts: ['low', 'medium', 'high'], defaultEffort: 'low', toolSupport: 'unknown' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)', isDefault: false, efforts: [], defaultEffort: '', toolSupport: 'unknown' },
  ]);
});

test('claude stream-json: session, text, tools, limit and result', () => {
  const parse = getParser('claude');
  assert.deepEqual(parse('{"type":"system","subtype":"init","session_id":"s1"}'), [{ type: 'session', sessionId: 's1' }]);
  const assistant = parse(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'oi' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }));
  assert.deepEqual(assistant.map((event) => event.type), ['text', 'tool']);
  assert.equal(parse('{"type":"rate_limit_event","rate_limit_info":{"status":"rate_limited","resetsAt":1800000000}}')[0].resetsAt, 1800000000);
  assert.equal(parse('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","rateLimitType":"five_hour","utilization":0.91}}')[0].percent, 91);
  const result = parse('{"type":"result","subtype":"success","is_error":true,"result":"Claude AI usage limit reached|1800000000"}');
  assert.equal(result[0].type, 'rate-limit');
  assert.equal(result[0].message, 'Claude AI usage limit reached');
  assert.equal(result[1].ok, false);
});

test('Claude reuses the streamed reasoning item when the final envelope reindexes the block', () => {
  const parse = getParser('claude');
  const stream = (event) => parse(JSON.stringify({ type: 'stream_event', event }));
  stream({ type: 'message_start', message: { id: 'stream-message' } });
  const first = stream({ type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: 'Uma ' } })[0];
  const second = stream({ type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: 'etapa.' } })[0];
  const [final, separate] = parse(JSON.stringify({ type: 'assistant', message: {
    id: 'final-message', content: [{ type: 'thinking', thinking: 'Uma etapa.' }, { type: 'thinking', thinking: 'Outra etapa.' }],
  } }));
  assert.equal(final.key, first.key);
  assert.equal(second.key, first.key);
  assert.equal(final.text, first.text + second.text);
  assert.notEqual(separate.key, final.key);
});

test('generic JSONL (Gemini/Antigravity) and quota detection', () => {
  const parse = getParser('generic');
  assert.deepEqual(parse('{"type":"init","session_id":"g1"}'), [{ type: 'session', sessionId: 'g1' }]);
  assert.equal(parse('{"type":"message","role":"assistant","content":"feito"}')[0].text, 'feito');
  assert.equal(parse('{"type":"message","role":"user","content":"pedido"}').length, 0);
  assert.equal(parse('{"type":"error","message":"429 RESOURCE_EXHAUSTED: quota exceeded"}')[0].type, 'rate-limit');
  assert.equal(parse('{"type":"result","response":"ok","status":"success"}').at(-1).ok, true);
  assert.equal(parse('texto solto')[0].text, 'texto solto');
  assert.ok(looksRateLimited('You have exhausted your quota') && !looksRateLimited('tudo certo'));
  assert.equal(resetFromText('limit|1800000000'), 1800000000);
});

test('codex usage takes the most used window', () => {
  const usage = codexUsage({ rateLimitsByLimitId: { codex: { primary: { usedPercent: 40, resetsAt: 10 }, secondary: { usedPercent: 97, resetsAt: 20 } } } });
  assert.deepEqual(usage, { percent: 97, resetsAt: 20 });
  assert.deepEqual(codexUsage(null), { percent: null, resetsAt: 0 });
});

test('segment prompts carry policy (non-Codex), handoff and markers', () => {
  const task = { goal: 'Fazer X', cwd: '/srv/app' };
  const claude = buildSegmentPrompt({ task, account: { provider: 'claude-code' }, policies: ['Não mexa em produção.'], handoff: 'Estado: metade', previous: { accountLabel: 'Codex', outcome: 'limite de uso atingido', summary: 'parei' }, mode: 'handoff' });
  assert.match(claude, /Diretrizes da instalação/);
  assert.match(claude, /Estado: metade/);
  assert.match(claude, /HARNESS_STATUS: DONE/);
  const codex = buildSegmentPrompt({ task, account: { provider: 'codex' }, policies: ['Não mexa em produção.'] });
  assert.doesNotMatch(codex, /Diretrizes da instalação/);
  assert.equal(outcomeMarker('...\nHARNESS_STATUS: DONE'), 'done');
  assert.equal(outcomeMarker('HARNESS_STATUS: BLOCKED'), 'blocked');
  assert.equal(outcomeMarker('continua'), '');
});

test('goal from an interrupted thread keeps the original ask and the last answer', () => {
  const goal = goalFromThread({ thread: { name: 'Ateliê' }, turns: [
    { items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Crie o ateliê' }] }, { type: 'agentMessage', text: 'Comecei' }] },
    { items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Pode continuar' }] }, { type: 'agentMessage', text: 'Falta o build' }] },
  ] });
  assert.match(goal, /Ateliê/);
  assert.match(goal, /Crie o ateliê/);
  assert.match(goal, /Pode continuar/);
  assert.match(goal, /Falta o build/);
});

test('parsers survive odd lines and keep tool errors away from quota detection', () => {
  assert.deepEqual(getParser('claude')('null'), []);
  assert.deepEqual(getParser('claude')('{"type":"assistant","message":{"content":"x"}}'), []);
  const tool = getParser('generic')('{"type":"tool_result","status":"error","error":{"message":"npm ERR! 429 Too Many Requests"}}');
  assert.equal(tool[0].type, 'tool-result');
  assert.equal(tool[0].isError, true);
  assert.equal(getParser('generic')('{"type":"message","role":"assistant","content":"HARNESS_","delta":true}')[0].delta, true);
});

test('prompts are shrunk to fit one command-line argument', async () => {
  const { fitPrompt } = await import('../src/tasks/prompt.mjs');
  const huge = 'á'.repeat(60_000);
  const prompt = fitPrompt({ task: { goal: huge, cwd: '/x' }, account: { provider: 'claude-code' }, policies: [huge, huge], handoff: huge, mode: 'handoff' });
  assert.ok(Buffer.byteLength(prompt) <= 110_000);
  assert.match(prompt, /HARNESS_STATUS: DONE/);
});

test('CLI runner: pre-aborted runs do not start, deltas join without separators', async () => {
  const { runCliSegment } = await import('../src/accounts/cli-runner.mjs');
  const controller = new AbortController();
  controller.abort();
  const account = { provider: 'custom', bin: 'sh', dir: '/tmp', env: {}, parser: 'generic' };
  assert.equal((await runCliSegment({ account: { ...account, args: ['-c', 'sleep 5'] }, prompt: 'x', cwd: '/tmp', signal: controller.signal })).status, 'stopped');
  const lines = ['{"type":"message","role":"assistant","content":"HARNESS_","delta":true}', '{"type":"message","role":"assistant","content":"STATUS: DONE","delta":true}'];
  const events = [];
  const outcome = await runCliSegment({ account: { ...account, args: ['-c', lines.map((line) => `echo '${line}'`).join('; ')] }, prompt: 'x', cwd: '/tmp', onEvent: (event) => events.push(event) });
  assert.equal(outcome.status, 'completed');
  assert.match(outcome.text, /HARNESS_STATUS: DONE/);
  assert.deepEqual(events.filter((event) => event.type === 'text').map((event) => event.key), ['msg:0', 'msg:0']);
});

test('claude init event reports the model the CLI resolved', () => {
  const parse = getParser('claude');
  assert.deepEqual(parse('{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus-5-5"}'), [{ type: 'session', sessionId: 's1', model: 'claude-opus-5-5' }]);
  assert.deepEqual(parse('{"type":"system","subtype":"init","session_id":"s2"}'), [{ type: 'session', sessionId: 's2' }]);
});

test('codex usage windows keep the 5 h and weekly limits apart', async () => {
  const { codexWindows } = await import('../src/accounts/codex-usage.mjs');
  const windows = codexWindows({ rateLimitsByLimitId: { codex: { limitId: 'codex', primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: 100 }, secondary: { usedPercent: 19, windowDurationMins: 10080, resetsAt: 200 } } } });
  assert.deepEqual(windows, { five_hour: { percent: 13, resetsAt: 100, minutes: 300 }, seven_day: { percent: 19, resetsAt: 200, minutes: 10080 } });
  assert.deepEqual(codexWindows(null), {});
});

test('limite de uma janela permanece válido até a renovação e usa a janela correta', async () => {
  const { AccountService } = await import('../src/accounts/service.mjs');
  const now = Date.now();
  const state = { loggedIn: true, percent: 2, percentAt: now - 40 * 60_000, resetsAt: Math.floor(now / 1000) + 60, usageWindows: { five_hour: { percent: 99, resetsAt: Math.floor(now / 1000) + 3600 }, seven_day: { percent: 35, resetsAt: Math.floor(now / 1000) + 86400 } } };
  const service = new AccountService({ registry: { stateOf: () => state, rotation: { switchAtPercent: 98, proactiveHandoff: true } }, primaryCodex: { codexHome: '/mock', subscribe() {} }, emit() {} });
  const account = { id: 'claude-1', provider: 'claude-code', enabled: true };
  const result = service.availability(account, now);
  assert.equal(result.ok, false);
  assert.equal(result.usageLimited, true);
  assert.equal(result.reason, 'Uso em 99%');
  assert.equal(result.until, state.usageWindows.five_hour.resetsAt * 1000);
  service.registry.rotation.proactiveHandoff = false;
  assert.equal(service.availability(account, now).ok, true);
  service.registry.rotation.proactiveHandoff = true;
  state.usageWindows.five_hour.resetsAt = Math.floor(now / 1000) - 1;
  assert.equal(service.availability(account, now).ok, true);
});

test('troca proativa do Claude pede passagem uma única vez e exige destino disponível', async () => {
  const { requestProactiveHandoff, PROACTIVE_HANDOFF_MARKER } = await import('../src/accounts/service.mjs');
  const registry = { rotation: { proactiveHandoff: true, autoContinue: true, switchAtPercent: 98, order: ['claude-1', 'codex'] } };
  const messages = [];
  const controls = { steer: (text) => { messages.push(text); return true; } };
  const base = { event: { type: 'usage', percent: 10, windows: { five_hour: { percent: 10 }, seven_day: { percent: 99 } } }, account: { id: 'claude-1', provider: 'claude-code' }, controls, registry };
  assert.equal(requestProactiveHandoff({ ...base, pick: () => null }), false);
  assert.equal(requestProactiveHandoff({ ...base, pick: () => ({ id: 'codex' }) }), true);
  assert.equal(requestProactiveHandoff({ ...base, pick: () => ({ id: 'codex' }) }), false);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].includes(PROACTIVE_HANDOFF_MARKER));
  assert.equal(controls.proactivePercent, 99);
});


test('a rotação segue a conta seguinte e retorna ao início da fila', async () => {
  const { rotationAfter } = await import('../src/accounts/registry.mjs');
  const order = ['claude-1', 'codex', 'google-1'];
  assert.deepEqual(rotationAfter(order, 'claude-1'), ['codex', 'google-1']);
  assert.deepEqual(rotationAfter(order, 'codex'), ['google-1', 'claude-1']);
  assert.deepEqual(rotationAfter(order, 'google-1'), ['claude-1', 'codex']);
  assert.deepEqual(rotationAfter(order, 'ausente'), order);
});

test('fluxo streaming envia pedido de passagem ao atingir o limite e recebe confirmação', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { AccountService, PROACTIVE_HANDOFF_MARKER } = await import('../src/accounts/service.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'fake-claude-handoff-'));
  const bin = join(dir, 'claude-fake');
  await writeFile(bin, `#!/usr/bin/env node
const readline = require('node:readline');
let lines = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  lines++;
  console.log(JSON.stringify({type:'user',isReplay:true}));
  if (lines === 1) console.log(JSON.stringify({type:'rate_limit_event',rate_limit_info:{status:'allowed',rateLimitType:'five_hour',utilization:0.99,resetsAt:Math.floor(Date.now()/1000)+3600}}));
  else {
    const input = JSON.parse(line);
    if (!input.message.content.includes('[HARNESS_HANDOFF_READY]')) process.exit(3);
    const text = 'Resumo de passagem. [HARNESS_HANDOFF_READY]';
    console.log(JSON.stringify({type:'assistant',message:{id:'answer',content:[{type:'text',text}]}}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:text}));
  }
});
`, { mode: 0o700 });
  const first = { id: 'claude-stream-test', provider: 'claude-code', enabled: true, dir, bin, model: '', effort: '' };
  const next = { id: 'codex', provider: 'codex', enabled: true, primary: true };
  const states = { [first.id]: { segments: 0 }, codex: { loggedIn: true } };
  const registry = { rotation: { order: [first.id, next.id], proactiveHandoff: true, autoContinue: true, switchAtPercent: 98 }, get: (id) => [first, next].find((a) => a.id === id), stateOf: (id) => states[id], saveState: async () => {} };
  const service = new AccountService({ registry, primaryCodex: { codexHome: '/fake', subscribe() {} }, emit() {} });
  const controls = {};
  const outcome = await service.runSegment(first, { taskId: 'stream-test', prompt: 'Fazer tarefa', cwd: dir, controls, onEvent() {}, timeoutMs: 5000 });
  assert.equal(outcome.status, 'completed');
  assert.ok(outcome.text.endsWith(PROACTIVE_HANDOFF_MARKER));
  assert.equal(controls.proactiveRequested, true);
});
