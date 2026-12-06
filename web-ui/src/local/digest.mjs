// Detailed conversation summary ("Resumo"): reads the WHOLE conversation in blocks of turns,
// keeps one note per block (cached by content hash, so updates only read what is new),
// and merges the notes into a Markdown summary. Runs in the background and is saved to disk.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.mjs';

const DIR = join(config.codexHome, 'harness-local-digests');
const BLOCK_CHARS = 7000;
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const fileOf = (threadId) => join(DIR, `${threadId.replace(/[^a-zA-Z0-9_-]/gu, '')}.json`);

function turnText(turn) {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const user = items.find((item) => item.type === 'userMessage');
  const question = (Array.isArray(user?.content) ? user.content : []).filter((p) => p?.type === 'text').map((p) => p.text).join(' ')
    .replace(/\[Arquivo anexado\][\s\S]*?\[\/Arquivo anexado\]/gu, '[anexo]').replace(/\s+/gu, ' ').trim();
  const answer = String([...items].reverse().find((item) => item.type === 'agentMessage' && String(item.text || '').trim())?.text || '').replace(/\s+/gu, ' ').trim();
  // The start of each answer carries most of the meaning; long answers are trimmed to keep it fast.
  return [question && `Usuário: ${question.slice(0, 600)}`, answer && `Assistente: ${answer.slice(0, 800)}`].filter(Boolean).join('\n');
}

/** Groups turns into blocks of ~6000 characters; boundaries are stable as the conversation grows. */
function blocks(turns) {
  const out = []; let current = []; let size = 0;
  turns.forEach((turn, index) => {
    const text = turnText(turn); if (!text) return;
    if (size + text.length > BLOCK_CHARS && current.length) { out.push(current); current = []; size = 0; }
    current.push({ index, text }); size += text.length;
  });
  if (current.length) out.push(current);
  return out.map((group) => ({ from: group[0].index + 1, to: group.at(-1).index + 1, text: group.map((g) => g.text).join('\n') }));
}

export class LocalDigest {
  constructor({ tools }) { this.tools = tools; this.jobs = new Map(); this.byThread = new Map(); }

  async get(threadId) {
    try { return JSON.parse(await readFile(fileOf(threadId), 'utf8')); } catch { return null; }
  }

  async #save(threadId, data) {
    await mkdir(DIR, { recursive: true, mode: 0o700 });
    const file = fileOf(threadId); const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
    await rename(temporary, file);
  }

  /** Saved summary plus how many turns arrived since it was written. */
  async view(threadId) {
    const saved = await this.get(threadId);
    const running = this.byThread.get(threadId);
    let turnCount = null;
    const source = await this.tools.threadSource?.(threadId, { limit: 400 }).catch(() => null);
    if (source) turnCount = source.turns.length;
    return {
      markdown: saved?.markdown || '', updatedAt: saved?.updatedAt || 0, turnCount: saved?.turnCount || 0,
      newTurns: saved && turnCount != null ? Math.max(0, turnCount - saved.turnCount) : null,
      job: running ? this.jobView(running) : null,
    };
  }

  jobView(id) {
    const job = this.jobs.get(id);
    if (!job) throw error('Esta tarefa expirou.', 404);
    return { id: job.id, status: job.status, progress: job.progress, error: job.error };
  }

  /** Starts (or joins) the background job for one conversation. */
  start(threadId, { force = false } = {}) {
    const existing = this.byThread.get(threadId);
    if (existing && this.jobs.get(existing)?.status === 'running') return this.jobView(existing);
    const job = { id: randomUUID(), threadId, force, status: 'running', progress: 'Lendo a conversa…', error: '', createdAt: Date.now() };
    this.jobs.set(job.id, job); this.byThread.set(threadId, job.id);
    this.#run(job).catch((failure) => { job.status = 'failed'; job.error = failure.message; }).finally(() => {
      setTimeout(() => { this.jobs.delete(job.id); if (this.byThread.get(threadId) === job.id) this.byThread.delete(threadId); }, 30 * 60_000).unref();
    });
    return this.jobView(job.id);
  }

  async #run(job) {
    const source = await this.tools.threadSource?.(job.threadId, { limit: 400 });
    if (!source || !source.turns.length) throw error('Não encontrei mensagens nesta conversa.');
    const saved = (await this.get(job.threadId)) || { notes: {} };
    // Nothing new since the saved summary: return it right away (only "Refazer" rewrites it).
    if (!job.force && saved.markdown && saved.turnCount === source.turns.length) { job.status = 'completed'; job.progress = ''; return; }
    const parts = blocks(source.turns);
    if (!parts.length) throw error('A conversa não tem texto para resumir.');
    const ask = (prompt, maxTokens, task, model = '') => this.tools.llm.complete({ prompt, maxTokens, temperature: 0.3, priority: 'interactive', task, model, timeoutMs: 10 * 60_000,
      system: 'Você resume conversas de um desenvolvedor brasileiro com agentes de IA. Escreva em português do Brasil, de forma clara e fiel; não invente.' });
    const notes = {};
    for (const [index, part] of parts.entries()) {
      const key = createHash('sha1').update(part.text).digest('hex');
      if (saved.notes?.[key]) { notes[key] = saved.notes[key]; continue; }
      job.progress = `Lendo o trecho ${index + 1} de ${parts.length} (mensagens ${part.from}–${part.to})`;
      notes[key] = { from: part.from, to: part.to, text: await ask(`Trecho de uma conversa (mensagens ${part.from} a ${part.to}). Anote em no máximo 6 tópicos curtos: o que foi pedido, o que foi feito ou decidido e o que ficou pendente. Cite versões e nomes importantes. Não invente.\n\n${part.text}`, 260, 'resumir trecho', 'fast') }; // bulk reading: fast model
      // Progress is saved block by block: an interruption resumes from here instead of starting over.
      await this.#save(job.threadId, { ...saved, notes: { ...saved.notes, ...notes } }).catch(() => {});
    }
    job.progress = 'Escrevendo o resumo';
    const ordered = Object.values(notes).sort((a, b) => a.from - b.from);
    const material = ordered.map((n) => `### Mensagens ${n.from}–${n.to}\n${n.text}`).join('\n\n');
    const markdown = await ask(`Com base nas notas abaixo (em ordem cronológica), escreva o resumo da conversa em Markdown, com estas seções:
## Visão geral
(2 a 4 frases: objetivo e situação atual)
## O que foi feito
(lista em ordem cronológica, no máximo 12 itens; agrupe itens parecidos; cite versões/arquivos quando houver)
## Decisões
(lista; ou "Nenhuma registrada.")
## Pendências e próximos passos
(lista; ou "Nada pendente.")
Seja específico e fiel às notas.

${material.slice(-20_000)}`, 1400, 'resumo da conversa'); // final writing: the configured (better) model
    const data = { notes, markdown: markdown.trim(), turnCount: source.turns.length, updatedAt: Date.now() };
    await this.#save(job.threadId, data);
    job.status = 'completed'; job.progress = '';
  }
}
