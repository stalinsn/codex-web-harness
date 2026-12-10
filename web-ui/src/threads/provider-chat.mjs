// Chat turns on harness-held conversations: any account (including the primary Codex,
// Claude Code, Antigravity, Gemini and extra Codex accounts). Keeps one CLI session per account and thread, falls
// back to a transcript when the account changes, queues follow-ups while a turn runs
// and, when the account hits its limit, continues on the next one of the rotation.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HANDOFF_FILE } from '../accounts/codex-usage.mjs';
import { PROACTIVE_HANDOFF_MARKER } from '../accounts/service.mjs';
import { ANTIGRAVITY_ENCODED_EFFORT } from '../accounts/providers.mjs';
import { PRIMARY_ID, rotationAfter } from '../accounts/registry.mjs';
import { ACCESS_MODES } from '../codex/access-mode.mjs';
import { config } from '../config.mjs';
import { httpError } from '../http/respond.mjs';
import { getAccountModelCatalog } from '../accounts/model-catalog.mjs';
import { effortLabel } from '../../public/js/format.js';
import { TurnRecorder } from './recorder.mjs';

const TRANSCRIPT_TURNS = 8;
const TRANSCRIPT_BYTES = 24_000;
const MAX_POLICY = 12_000;
// Earlier Codex excerpt sent when a Claude/connector session starts (most recent part kept).
const SEED_PROMPT_LIMIT = 10_000;
const MAX_QUEUE = 20;

const readText = (path, max) => readFile(path, 'utf8').then((text) => text.slice(0, max), () => '');
const textOf = (item) => (item.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('\n');

/** Recent conversation as plain text for a model that has not seen it yet. */
export function transcriptOf(turns, maxBytes = TRANSCRIPT_BYTES) {
  const lines = [];
  for (const turn of turns.slice(-TRANSCRIPT_TURNS)) {
    const user = turn.items.find((item) => item.type === 'userMessage');
    const answers = turn.items.filter((item) => item.type === 'agentMessage' && item.text);
    const final = answers.find((item) => item.phase === 'final_answer') || answers.at(-1);
    if (user) lines.push(`Usuário: ${textOf(user)}`);
    if (final) lines.push(`Assistente: ${final.text}`);
  }
  let text = lines.join('\n\n');
  while (Buffer.byteLength(text) > maxBytes) text = text.slice(Math.floor(text.length / 4));
  return text;
}

// Explicitly bounded excerpts across the older conversation plus fuller recent turns.
// These are source excerpts, not a model-generated or verified summary.
/** Keeps the end of the text: the latest part of an earlier conversation matters most. */
function clipTailUtf8(value, limit) {
  const text = String(value || '');
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  return `…${bytes.subarray(bytes.length - Math.max(0, limit - 3)).toString('utf8').replace(/^\uFFFD/u, '')}`;
}

function clipUtf8(value, limit) {
  const text = String(value || '');
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  return `${bytes.subarray(0, Math.max(0, limit - 3)).toString('utf8').replace(/\uFFFD$/u, '')}…`;
}

// Keep both the beginning and the end: decisions and next steps often come last.
function clipForHandoff(value, limit) {
  const text = String(value || '');
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const marker = '\n[…]\n';
  const remaining = Math.max(0, limit - Buffer.byteLength(marker));
  const headSize = Math.floor(remaining * 0.6);
  const tailSize = remaining - headSize;
  const head = bytes.subarray(0, headSize).toString('utf8').replace(/\uFFFD$/u, '');
  const tail = bytes.subarray(bytes.length - tailSize).toString('utf8').replace(/^\uFFFD+/u, '');
  return `${head}${marker}${tail}`;
}

function transferTurn(turn, userLimit, answerLimit) {
  const users = (turn.items || []).filter((item) => item.type === 'userMessage').map((item) => (item.content || []).map((part) => {
    if (part.type === 'text') return String(part.text || '');
    if (part.type === 'localImage' && part.path) return `[Imagem anexada: ${part.path}]`;
    return '';
  }).filter(Boolean).join('\n')).filter(Boolean);
  const answers = (turn.items || []).filter((item) => item.type === 'agentMessage' && item.text);
  const answer = answers.find((item) => item.phase === 'final_answer') || answers.at(-1);
  const selectedUsers = users.length <= 6 ? users : [users[0], ...users.slice(-5)];
  const eachLimit = Math.max(12, Math.floor((userLimit - selectedUsers.length * 16) / Math.max(1, selectedUsers.length)));
  const userText = selectedUsers.map((value, index) => `${index ? 'Orientação' : 'Usuário'}: ${clipForHandoff(value, eachLimit)}`).join('\n');
  const omitted = users.length > selectedUsers.length ? `\n[${users.length - selectedUsers.length} orientações intermediárias omitidas]` : '';
  const status = turn.status && turn.status !== 'completed' ? ` [${turn.status}]` : '';
  return [userText ? `${userText}${omitted}` : '', answer ? `Assistente${status}: ${clipForHandoff(answer.text, answerLimit)}` : ''].filter(Boolean).join('\n');
}

export function buildHandoffHistory(turns) {
  const earlier = Array.isArray(turns) ? turns : [];
  const recent = earlier.slice(-8);
  const older = earlier.slice(0, -8);
  const maxOlder = 96;
  // When a chat is extremely long, sample across its whole history and say so.
  const chosen = older.length <= maxOlder ? older : Array.from({ length: maxOlder }, (_, i) => older[Math.floor(i * (older.length - 1) / (maxOlder - 1))]);
  const olderText = chosen.map((turn) => transferTurn(turn, 160, 120)).filter(Boolean).join('\n\n');
  const recentText = recent.map((turn) => transferTurn(turn, 2000, 2200)).filter(Boolean).join('\n\n');
  const pieces = [];
  if (olderText) pieces.push(`Trechos compactos de ${chosen.length} de ${older.length} turnos anteriores (podem estar truncados; não são resumo verificado):\n${olderText}`);
  if (recentText) pieces.push(`Últimos ${recent.length} turnos (trechos podem estar truncados):\n${recentText}`);
  return pieces.join('\n\n');
}

/** Plain-text form of a steer input for CLIs (images become file references they can read). */
function steerText(input) {
  return (Array.isArray(input) ? input : []).map((part) => {
    if (part?.type === 'text') return String(part.text || '');
    if (part?.type === 'localImage' && part.path) return `[Imagem anexada: ${part.path}]`;
    return '';
  }).filter(Boolean).join('\n\n').trim();
}

export class ProviderChat {
  constructor({ store, accounts, emit }) {
    this.store = store;
    this.accounts = accounts;
    this.emit = emit;
    this.running = new Map(); // threadId -> { controller, accountId }
    this.codexContextUsage = new Map(); // visible thread + account + native session -> snapshot
    this.contextUsage = new Map(); // threadId -> snapshot in the Codex shape ({ tokenUsage: { last, modelContextWindow } })
    this.contextWindows = new Map(); // account/model -> last context window reported by the CLI
  }

  isRunning(threadId) { return this.running.has(threadId); }

  accountFor(record, accountId) {
    // Respect an explicit account choice. This also lets a harness-held conversation
    // switch back to the primary Codex account instead of silently keeping its old CLI.
    const wanted = accountId || record.thread.accountId;
    const account = this.accounts.registry.get(wanted);
    if (!account) throw httpError('Escolha uma conta conectada para esta conversa.', 400);
    return account;
  }

  /** Fail before creating anything when the account cannot answer now. */
  assertUsable(accountId) {
    const account = this.accounts.registry.get(accountId);
    if (!account || account.primary) throw httpError('Escolha uma conta conectada para esta conversa.', 400);
    const availability = this.accounts.availability(account);
    if (!availability.ok) throw httpError(`${account.label}: ${availability.reason.toLowerCase()}. Escolha outra conta para continuar.`, 409);
    return account;
  }

  /** Create a conversation bound to an account. */
  async create({ accountId, cwd, name = '', taskId = '', seed = '', sourceCodexThreadId = '', sourceCodexModel = '', accessMode = '' }) {
    const account = this.accounts.registry.get(accountId);
    if (!account || account.primary) throw httpError('Escolha uma conta conectada para esta conversa.', 400);
    const record = await this.store.create({ cwd, accountId: account.id, provider: account.provider, model: this.#modelLabel(account), name, taskId, accessMode });
    if (seed) await this.store.update(record.thread.id, (stored) => { stored.seed = seed.slice(-24_000); });
    if (sourceCodexThreadId) {
      const codex = this.accounts.registry.get(PRIMARY_ID);
      await this.store.update(record.thread.id, (stored) => {
        stored.sessions[PRIMARY_ID] = sourceCodexThreadId;
        stored.sessionModels[PRIMARY_ID] = [codex?.label || 'Codex', sourceCodexModel].filter(Boolean).join(' · ');
        stored.sessionTurnCounts[PRIMARY_ID] = 0;
        stored.thread.internalCodexThreadIds = [...new Set([...(Array.isArray(stored.thread.internalCodexThreadIds) ? stored.thread.internalCodexThreadIds : []), sourceCodexThreadId])];
      });
      await this.store.flush(record.thread.id);
    }
    this.emit('thread-created', { thread: record.thread });
    return record;
  }

  #modelLabel(account) {
    return [account.label, account.model].filter(Boolean).join(' · ');
  }

  async #recoverSourceCodexSession(record) {
    if (!record.seed || record.sessions?.[PRIMARY_ID]) return record;
    const title = String(record.thread.name || '').replace(/\s+\(continuação.*$/i, '').trim();
    if (!title) return record;
    try {
      const primary = this.accounts.registry.get(PRIMARY_ID);
      const server = primary && this.accounts.codexServerFor(primary);
      if (!server?.ready) return record;
      const listed = await server.rpc('thread/list', { limit: 100, sortKey: 'updated_at', sortDirection: 'desc', searchTerm: title });
      const candidates = (listed.data || []).filter((thread) => thread.name === title || thread.preview === title || thread.name?.startsWith(title));
      for (const candidate of candidates.slice(0, 5)) {
        const turns = await server.rpc('thread/turns/list', { threadId: candidate.id, limit: 20, sortDirection: 'desc', itemsView: 'full' });
        if (transcriptOf([...(turns.data || [])].reverse()) !== record.seed) continue;
        const read = await server.rpc('thread/read', { threadId: candidate.id });
        const model = typeof read.thread?.model === 'string' ? read.thread.model : '';
        await this.store.update(record.thread.id, (stored) => {
          stored.sessions[PRIMARY_ID] = candidate.id;
          stored.sessionModels[PRIMARY_ID] = [primary.label, model].filter(Boolean).join(' · ');
          stored.sessionTurnCounts[PRIMARY_ID] = 0;
          stored.thread.internalCodexThreadIds = [...new Set([...(Array.isArray(stored.thread.internalCodexThreadIds) ? stored.thread.internalCodexThreadIds : []), candidate.id])];
        });
        await this.store.flush(record.thread.id);
        return record;
      }
    } catch { /* If the original session cannot be matched safely, start from its saved transcript. */ }
    return record;
  }

  async #withChatSelection(account, selection = {}, { rotation = false } = {}) {
    let model = typeof selection.model === 'string' ? selection.model.trim().slice(0, 100) : account.model;
    let effort = typeof selection.effort === 'string' ? selection.effort.trim().slice(0, 30) : account.effort;
    const catalog = await getAccountModelCatalog(account, this.accounts);
    const selectedModel = model
      ? (catalog.models || []).find((item) => item.id === model)
      : (catalog.models || []).find((item) => item.isDefault);
    if (model && catalog.models?.length && !selectedModel && model !== account.model) {
      throw httpError(`O modelo “${model}” não consta no catálogo atual de ${account.label}. Atualize as opções e escolha um modelo disponível.`, 400);
    }
    if (account.provider === 'antigravity' && (selectedModel?.effortEncoded || ANTIGRAVITY_ENCODED_EFFORT.test(model || ''))) effort = '';
    if (effort && selectedModel) {
      if (selectedModel.efforts?.length) {
        if (!selectedModel.efforts.includes(effort)) throw httpError(`O esforço “${effort}” não é compatível com o modelo “${selectedModel.label || selectedModel.id}”.`, 400);
      } else if (!selectedModel.defaultEffort) {
        throw httpError(`A CLI não confirmou esforço compatível para “${selectedModel.label || selectedModel.id}”. Deixe o esforço no padrão do provedor.`, 400);
      } else if (selectedModel.defaultEffort !== effort) throw httpError(`A CLI só confirmou o esforço padrão “${selectedModel.defaultEffort}” para “${selectedModel.label || selectedModel.id}”.`, 400);
    }
    if (rotation && account.provider === 'codex' && selectedModel) {
      model ||= selectedModel.id;
      effort ||= selectedModel.defaultEffort;
    }
    const effortDisplay = selectedModel?.effortEncoded || (account.provider === 'antigravity' && ANTIGRAVITY_ENCODED_EFFORT.test(model || ''))
      ? 'Incluído no modelo'
      : effort ? effortLabel(effort) : 'Padrão do provedor';
    return { ...account, model, effort, effortDisplay, modelToolSupport: selectedModel?.toolSupport || 'unknown' };
  }

  // Automatic rotation applies only to quota/cooldown, not disabled, busy or logged-out accounts.
  async #selectAvailable(account, selection = {}) {
    const availability = this.accounts.availability(account);
    if (availability.ok) return { account: await this.#withChatSelection(account, selection), switchedFrom: '' };
    if (availability.usageLimited && this.accounts.registry.rotation.autoContinue) {
      const next = this.accounts.pick(rotationAfter(this.accounts.registry.rotation.order, account.id), { exclude: [account.id] });
      if (next) return { account: await this.#withChatSelection(next, {}, { rotation: true }), switchedFrom: account.label };
    }
    throw httpError(`${account.label}: ${availability.reason.toLowerCase()}. Escolha outra conta para continuar.`, 409);
  }

  /**
   * Send a user message. Starts a turn, or queues it while one is running.
   * @returns {Promise<{threadId: string, turnId?: string, queued?: boolean, queuedSubmission?: object}>}
   */
  async send({ threadId, accountId, text, extraText = '', content = null, model, effort, accessMode = '' }) {
    let record = await this.store.get(threadId);
    if (!record) throw httpError('Conversa não encontrada.', 404);
    if (record.thread.taskId) throw httpError('Esta conversa pertence a uma execução contínua. Para orientar, use Retomar no painel Execuções contínuas.', 409);
    if (accountId === PRIMARY_ID && record.seed && !record.sessions?.[PRIMARY_ID]) record = await this.#recoverSourceCodexSession(record);
    const requested = this.accountFor(record, accountId);
    const selection = this.running.has(threadId) ? { account: await this.#withChatSelection(requested, { model, effort }), switchedFrom: '' } : await this.#selectAvailable(requested, { model, effort });
    const { account, switchedFrom } = selection;
    const codexAccessMode = account.primary
      ? (ACCESS_MODES.has(accessMode) ? accessMode : ACCESS_MODES.has(record.thread.accessMode) ? record.thread.accessMode : 'manual')
      : '';
    if (account.primary && record.thread.accessMode !== codexAccessMode) {
      await this.store.update(threadId, (stored) => { stored.thread.accessMode = codexAccessMode; });
      await this.store.flush(threadId);
    }
    const message = [text, extraText].filter(Boolean).join('\n\n');
    if (this.running.has(threadId)) {
      if (record.queue.length >= MAX_QUEUE) throw httpError('A fila desta conversa está cheia.', 409);
      const queued = { id: `q-${randomUUID()}`, accountId: account.id, model: account.model, effort: account.effort, accessMode: codexAccessMode, input: content || [{ type: 'text', text: message }], prompt: message, createdAt: Date.now() };
      await this.store.update(threadId, (stored) => { stored.queue.push(queued); });
      this.emit('thread-queue-changed', { threadId });
      return { threadId, queued: true, queuedSubmission: queued };
    }
    const availability = this.accounts.availability(account);
    if (!availability.ok) throw httpError(`${account.label}: ${availability.reason.toLowerCase()}. Escolha outra conta para continuar.`, 409);
    const turnId = await this.#startTurn(record, account, { text: message, content, accessMode: codexAccessMode });
    return { threadId, turnId, ...(switchedFrom ? { switchedFrom, accountId: account.id } : {}) };
  }

  async steer(threadId, input) {
    const running = this.running.get(threadId);
    if (!running) throw httpError('A execução terminou; a mensagem continua disponível na fila.', 409);
    const record = await this.store.get(threadId);
    if (!record) throw httpError('Conversa não encontrada.', 404);
    const account = this.accountFor(record, running.accountId);
    if (account.provider !== 'codex') {
      // CLIs with streaming input (Claude Code) take the message between tool calls.
      const text = steerText(input);
      if (typeof running.steer !== 'function' || !text || !running.steer(text)) {
        throw httpError(`${account.label} não aceita orientação neste momento; a mensagem continua na fila.`, 409);
      }
      await running.recorder.recordSteeredMessage(input);
      return { threadId, turnId: running.turnId || '', steered: true };
    }
    const sessionId = running.sessionId || record.sessions?.[account.id] || '';
    const server = this.accounts.codexServerFor(account);
    const turnId = running.turnId || server.activeTurns.get(sessionId) || '';
    if (!sessionId || !turnId) throw httpError('A execução do Codex ainda não está pronta para receber orientação; a mensagem continua na fila.', 409);
    await server.rpc('turn/steer', {
      threadId: sessionId,
      expectedTurnId: turnId,
      clientUserMessageId: randomUUID(),
      input,
    });
    await running.recorder.recordSteeredMessage(input);
    return { threadId, turnId, steered: true };
  }

  async steerQueued(threadId, queuedId) {
    const record = await this.store.get(threadId);
    const queued = record?.queue.find((item) => item.id === queuedId);
    if (!queued) throw httpError('A mensagem não está mais na fila.', 404);
    const input = (queued.input || []).filter((part) => part && ['text', 'localImage'].includes(part.type));
    if (!input.length) throw httpError('Não consegui ler o conteúdo da mensagem na fila.', 400);
    const result = await this.steer(threadId, input);
    await this.store.update(threadId, (stored) => { stored.queue = stored.queue.filter((item) => item.id !== queuedId); });
    await this.store.flush(threadId);
    this.emit('thread-queue-changed', { threadId });
    return result;
  }

  async setAccessMode(threadId, mode) {
    if (!ACCESS_MODES.has(mode)) throw httpError('Escolha Pedir aprovação ou Automático.', 400);
    const record = await this.store.get(threadId);
    if (!record) throw httpError('Conversa não encontrada.', 404);
    const sessionId = record.sessions?.[PRIMARY_ID];
    const primary = this.accounts.registry.get(PRIMARY_ID);
    if (sessionId && primary) await this.accounts.codexServerFor(primary).setThreadAccessMode(sessionId, mode);
    await this.store.update(threadId, (stored) => { stored.thread.accessMode = mode; });
    await this.store.flush(threadId);
    return { mode, active: this.running.has(threadId) };
  }

  async interrupt(threadId) {
    const run = this.running.get(threadId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  async queue(threadId) {
    const record = await this.store.get(threadId);
    return record ? record.queue : [];
  }

  async dequeue(threadId, id) {
    await this.store.update(threadId, (record) => { record.queue = record.queue.filter((item) => item.id !== id); });
    this.emit('thread-queue-changed', { threadId });
  }

  /** Context gauge for CLI providers (Claude Code reports tokens per call and the window at the end). */
  #trackContext(record, account, event) {
    const threadId = record.thread.id;
    const key = `${account.id}:${account.model || ''}`;
    if (event.window) this.contextWindows.set(key, event.window);
    const candidate = this.contextUsage.get(threadId) || record.contextUsage || null;
    const previous = candidate && (candidate.accountId === account.id || (!candidate.accountId && record.lastAccountId === account.id)) && (!candidate.model || candidate.model === (account.model || '')) ? candidate : null;
    const used = event.used ?? previous?.tokenUsage?.last?.totalTokens;
    const window = event.window || this.contextWindows.get(key) || previous?.tokenUsage?.modelContextWindow;
    if (!used) return;
    const snapshot = { tokenUsage: { last: { totalTokens: used }, ...(window ? { modelContextWindow: window } : {}) }, updatedAt: new Date().toISOString(), accountId: account.id, model: account.model || '' };
    this.contextUsage.set(threadId, snapshot);
    this.emit('thread-usage', { threadId, tokenUsage: snapshot.tokenUsage });
    if (event.window) this.store.update(threadId, (stored) => { stored.contextUsage = snapshot; }).then(() => this.store.flush(threadId)).catch(() => {});
  }

  /** Last known context snapshot of a CLI conversation (memory first, then the saved one). */
  contextSnapshot(threadId, record, accountId) {
    const snapshot = this.contextUsage.get(threadId) || record?.contextUsage || null;
    return snapshot && (snapshot.accountId === accountId || (!snapshot.accountId && record?.lastAccountId === accountId)) ? snapshot : null;
  }

  codexContextSnapshot(threadId, accountId, sessionId, record) {
    const snapshot = this.codexContextUsage.get(`${threadId}:${accountId}:${sessionId}`) || record?.contextUsageByAccount?.[accountId];
    return snapshot?.sessionId === sessionId ? snapshot : null;
  }

  #trackCodexContext(record, account, message, currentSessionId) {
    if (message.method !== 'thread/tokenUsage/updated') return;
    const params = message.params || {};
    if (!params.threadId || params.threadId !== currentSessionId || !params.tokenUsage) return;
    const threadId = record.thread.id;
    const snapshot = { tokenUsage: params.tokenUsage, updatedAt: new Date().toISOString(), accountId: account.id, sessionId: params.threadId };
    this.codexContextUsage.set(`${threadId}:${account.id}:${params.threadId}`, snapshot);
    this.emit('thread-usage', { threadId, tokenUsage: snapshot.tokenUsage });
    this.store.update(threadId, (stored) => { stored.contextUsageByAccount ||= {}; stored.contextUsageByAccount[account.id] = snapshot; }).catch((error) => console.error('Falha ao registrar contexto Codex:', error.message));
  }

  async #prompt(record, account, text, { handoff = false } = {}) {
    const sessionId = record.sessions[account.id] || '';
    const sessionMatchesModel = Boolean(sessionId) && record.sessionModels?.[account.id] === this.#modelLabel(account);
    const earlierTurns = record.turns.slice(0, -1);
    const includedTurns = Number(record.sessionTurnCounts?.[account.id]) || 0;
    const sessionCaughtUp = sessionMatchesModel && includedTurns >= earlierTurns.length;
    if (sessionCaughtUp && record.lastAccountId === account.id && !handoff) return { prompt: text, sessionId };
    const parts = [];
    if (account.provider !== 'codex') {
      // Claude Code already loads AGENTS.md from the working folder and its parents; send only the global file.
      const policyFiles = [join(config.codexHome, 'AGENTS.md'), ...(account.provider === 'claude-code' ? [] : [join(record.thread.cwd, 'AGENTS.md')])];
      const policies = (await Promise.all(policyFiles.map((file) => readText(file, MAX_POLICY)))).filter((policy) => policy.trim());
      // Agents without native skills (not Claude Code / Codex) get the approved skills index.
      if (account.provider !== 'claude-code' && typeof this.skillsIndex === 'function') {
        const index = await this.skillsIndex().catch(() => '');
        if (index) parts.push(index);
      }
      if (policies.length) parts.push(`## Diretrizes da instalação (obrigatórias)\n\n${policies.join('\n\n---\n\n')}\n\nQuando estas diretrizes exigirem pedido explícito ou confirmação, explique o plano e peça a confirmação em vez de executar.`);
    }
    parts.push(`Você está conversando pelo Codex Web Harness. Pasta de trabalho: \`${record.thread.cwd}\`.`);
    const pendingTurns = sessionMatchesModel ? earlierTurns.slice(includedTurns) : earlierTurns;
    const history = [!sessionMatchesModel && record.seed ? `(Conversa anterior no Codex, trecho salvo)\n${clipTailUtf8(record.seed, SEED_PROMPT_LIMIT)}` : '', buildHandoffHistory(pendingTurns)].filter(Boolean).join('\n\n');
    // The original user request and recent excerpts remain authoritative; local summaries
    // are an optional compact aid and are never the only copy of the transfer context.
    const accountChanged = Boolean(record.lastAccountId && record.lastAccountId !== account.id);
    let digestText = '';
    if (accountChanged && typeof this.threadDigest === 'function') {
      try {
        const digest = await this.threadDigest(record.thread.id);
        if (digest?.markdown && Number(digest.turnCount) > 0 && Number(digest.turnCount) <= earlierTurns.length) {
          digestText = clipUtf8(digest.markdown, 6500);
          parts.push(`## Resumo detalhado salvo até o turno ${Number(digest.turnCount)} de ${earlierTurns.length} (gerado por IA, não verificado; mensagens recentes prevalecem)\n\n${digestText}`);
        }
      } catch { /* no saved summary: continue with excerpts */ }
    }
    let compact = '';
    if (history && accountChanged && typeof this.synthesizeHistory === 'function') {
      try { compact = String(await this.synthesizeHistory(record.thread.id, [digestText, history].filter(Boolean).join('\n\n')) || '').trim(); } catch { /* bounded excerpts remain available */ }
    }
    if (compact) parts.push(`## Síntese local para continuidade (não verificada; trechos recentes prevalecem)\n\n${clipUtf8(compact, 4000)}`);
    const summary = typeof this.threadSummary === 'function' ? this.threadSummary(record.thread.id) : null;
    if (summary?.summary && Number(summary.turnCount) >= Math.max(0, earlierTurns.length - 2)) {
      parts.push(`## Resumo automático recente (não verificado; confira com o histórico)\n\n${clipUtf8(summary.summary, 1000)}`);
    }
    if (history) parts.push(`## Conversa até aqui (outra conta ou modelo pode ter respondido antes)\n\n${history}\n\nPara detalhes omitidos, consulte o histórico desta conversa no Harness antes de presumir fatos.`);
    if (handoff) {
      const file = await readText(join(record.thread.cwd, HANDOFF_FILE), 30_000);
      if (file) parts.push(`## Registro de retomada (${HANDOFF_FILE})\n\n${file}`);
    }
    if (account.modelToolSupport === 'unsupported') {
      parts.push('## Compatibilidade do modelo\n\nO catálogo do provedor declara que o modelo selecionado não oferece ferramentas. Responda a perguntas conversacionais, mas não solicite comandos, leituras ou alterações de arquivos; explique a limitação quando a tarefa depender dessas ferramentas.');
    }
    parts.push(`## Mensagem do usuário\n\n${text}`);
    return { prompt: parts.join('\n\n'), sessionId: sessionMatchesModel ? sessionId : '' };
  }

  async #startTurn(record, account, { text, content = null, handoff = false, label = '', accessMode = '', queuedAt = 0 }) {
    const threadId = record.thread.id;
    // Claim the thread before any await: one turn per conversation at a time.
    if (this.running.has(threadId)) throw httpError('Esta conversa já está respondendo.', 409);
    const controller = new AbortController();
    const execution = { controller, accountId: account.id, sessionId: record.sessions?.[account.id] || '', turnId: '' };
    this.running.set(threadId, execution);
    const recorder = new TurnRecorder({ store: this.store, threadId, emit: this.emit });
    execution.recorder = recorder;
    let turnId;
    try { turnId = await recorder.start({ text: label || text, content: label ? null : content, account, queuedAt }); }
    catch (error) { this.running.delete(threadId); throw error; }
    this.emit('turn-accepted', { threadId, turnId, model: this.#modelLabel(account), cwd: record.thread.cwd });
    this.#run(record, account, recorder, { text, handoff, controller, accessMode, execution }).catch((error) => console.error('Falha numa conversa do harness:', error.message));
    return turnId;
  }

  async #run(record, account, recorder, { text, handoff, controller, accessMode, execution }) {
    const threadId = record.thread.id;
    let outcome;
    let eventRecording = Promise.resolve();
    try {
      const { prompt, sessionId } = await this.#prompt(record, account, text, { handoff });
      if (account.model) await recorder.setModel(account.model);
      outcome = await this.accounts.runSegment(account, {
        taskId: `chat:${threadId}`, prompt, cwd: record.thread.cwd, sessionId, title: record.thread.name || record.thread.preview || 'Conversa', signal: controller.signal, accessMode, controls: execution,
        // Codex accounts are mirrored item by item (onCodexMessage); CLIs go through the parser events.
        onEvent: (event) => {
          if (event.type === 'context') { this.#trackContext(record, account, event); return; }
          if (event.type === 'turn-started') {
            execution.sessionId = event.sessionId || execution.sessionId;
            execution.turnId = event.turnId || execution.turnId;
            return;
          }
          if (event.type === 'session' && event.sessionId) execution.sessionId = event.sessionId;
          if (event.type === 'session' && event.model) {
            eventRecording = eventRecording.then(() => recorder.setModel(event.model)).catch((error) => console.error('Falha ao registrar o modelo do turno:', error.message));
          }
          if (event.type === 'session' && account.primary && event.sessionId) {
            execution.sessionId = event.sessionId;
            eventRecording = eventRecording.then(async () => {
              const updated = await this.store.update(threadId, (stored) => {
                const previousSessionId = stored.sessions[account.id] || '';
                stored.sessions[account.id] = event.sessionId;
                stored.sessionModels[account.id] = this.#modelLabel(account);
                if (previousSessionId !== event.sessionId) stored.sessionTurnCounts[account.id] = Math.max(0, stored.turns.length - 1);
                stored.thread.internalCodexThreadIds = [...new Set([...(Array.isArray(stored.thread.internalCodexThreadIds) ? stored.thread.internalCodexThreadIds : []), event.sessionId])];
              });
              await this.store.flush(threadId);
              if (updated) this.emit('thread-updated', { threadId, thread: updated.thread });
            }).catch((error) => console.error('Falha ao vincular a sessão Codex à conversa:', error.message));
            return;
          }
          if (event.type !== 'session' && (account.provider !== 'codex' || event.type === 'error')) {
            eventRecording = eventRecording.then(() => recorder.handle(event)).catch((error) => console.error('Falha ao registrar evento da CLI:', error.message));
          }
        },
        onCodexMessage: (message) => { this.#trackCodexContext(record, account, message, execution.sessionId); recorder.mirrorCodex(message).catch(() => {}); },
      });
    } catch (error) {
      outcome = { status: 'failed', error: error.message, text: '', sessionId: '' };
    }
    await eventRecording;
    if (outcome.status === 'completed' && !String(outcome.text || '').trim() && !recorder.lastAgentItem) {
      outcome = { ...outcome, status: 'failed', error: 'A CLI encerrou sem devolver uma resposta de texto. Verifique o formato de saída do provedor.' };
    }
    const proactive = outcome.status === 'completed' && execution.proactiveRequested && String(outcome.text || '').trim().endsWith(PROACTIVE_HANDOFF_MARKER);
    if (proactive) {
      outcome.text = String(outcome.text).trimEnd().slice(0, -PROACTIVE_HANDOFF_MARKER.length).trimEnd();
      await recorder.stripFinalSuffix(PROACTIVE_HANDOFF_MARKER);
    }
    let next = null;
    let fresh = null;
    try {
      const status = outcome.status === 'completed' ? 'completed' : outcome.status === 'stopped' ? 'interrupted' : 'failed';
      const limitNote = outcome.status === 'rate-limited' ? `Limite de uso atingido em ${account.label}.` : '';
      await recorder.finish({ status, error: limitNote || (status === 'failed' ? outcome.error || 'A conta não concluiu a resposta.' : ''), finalText: status === 'completed' ? outcome.text : '' });
      await this.store.update(threadId, (stored) => {
        if (outcome.sessionId) {
          stored.sessions[account.id] = outcome.sessionId;
          stored.sessionModels[account.id] = this.#modelLabel(account);
          if (status === 'completed') stored.sessionTurnCounts[account.id] = stored.turns.length;
          if (account.primary) stored.thread.internalCodexThreadIds = [...new Set([...(Array.isArray(stored.thread.internalCodexThreadIds) ? stored.thread.internalCodexThreadIds : []), outcome.sessionId])];
        }
        stored.lastAccountId = account.id;
        stored.thread.accountId = account.id;
        stored.thread.provider = account.provider;
        stored.thread.model = this.#modelLabel(account);
      });
      // On a usage limit, keep going on the next account of the rotation.
      if ((outcome.status === 'rate-limited' || proactive) && this.accounts.registry.rotation.autoContinue) {
        next = this.accounts.pick(rotationAfter(this.accounts.registry.rotation.order, account.id), { exclude: [account.id] });
        if (next) {
          next = await this.#withChatSelection(next, {}, { rotation: true });
          fresh = await this.store.get(threadId);
        } else if (proactive) {
          this.emit('codex-event', { method: 'error', params: { threadId, error: { message: 'A conta parou para transferência, mas nenhuma outra conta está disponível. Continue manualmente quando houver uma conta livre.' }, willRetry: false } });
        }
      }
    } catch (error) {
      console.error('Falha ao concluir a resposta de uma conversa do harness:', error.message);
      next = null;
    } finally {
      this.running.delete(threadId);
    }
    if (next && fresh) {
      // No await between releasing the thread and claiming it again.
      const reason = proactive ? `Uso em ${Math.round(execution.proactivePercent)}% em ${account.label}` : `Limite atingido em ${account.label}`;
      const label = `↪ ${reason}. Continuando em ${next.label} · Modelo ${next.model || 'padrão do provedor'} · Esforço ${next.effortDisplay}.`;
      await this.#startTurn(fresh, next, { text: 'Continue de onde a resposta anterior parou, sem refazer o que já foi feito.', handoff: !proactive, label, accessMode: next.primary ? (ACCESS_MODES.has(fresh.thread.accessMode) ? fresh.thread.accessMode : 'manual') : '' }).catch((error) => {
        this.emit('codex-event', { method: 'error', params: { threadId, error: { message: `Não consegui iniciar a continuação em ${next.label}: ${error.message}` }, willRetry: false } });
        return this.#drainQueue(threadId);
      });
      return;
    }
    await this.#drainQueue(threadId);
  }

  async #drainQueue(threadId) {
    const record = await this.store.get(threadId);
    const [next] = record?.queue || [];
    if (!next || this.running.has(threadId)) return;
    const text = next.prompt || next.input.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    try {
      const { account } = await this.#selectAvailable(this.accountFor(record, next.accountId), next);
      const queuedAccessMode = ACCESS_MODES.has(next.accessMode) ? next.accessMode : ACCESS_MODES.has(record.thread.accessMode) ? record.thread.accessMode : 'manual';
      const queuedAt = Number(next.createdAt) > 0 ? Math.round(Number(next.createdAt)) / 1000 : 0;
      const started = this.#startTurn(record, account, { text, content: next.input, accessMode: account.primary ? queuedAccessMode : '', queuedAt });
      await this.store.update(threadId, (stored) => { stored.queue = stored.queue.filter((item) => item.id !== next.id); });
      this.emit('thread-queue-changed', { threadId });
      await started;
    } catch (error) {
      this.emit('codex-event', { method: 'error', params: { threadId, error: { message: `Não consegui enviar a mensagem da fila: ${error.message}` }, willRetry: false } });
    }
  }

  stopAll() {
    for (const run of this.running.values()) run.controller.abort();
  }
}
