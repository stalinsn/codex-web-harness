// Meeting minutes: a long voice session (transcribed while recording) becomes a structured
// "ata" written by the local assistant. Long transcripts are summarized in parts, then merged.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.mjs';
import { getVoiceSession } from '../voice/transcription.mjs';

const DIR = join(config.codexHome, 'harness-local-minutes');
const PART = 7000;
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const FORMAT = `Escreva em português do Brasil, em Markdown, com exatamente estas seções:
## Resumo
(3 a 5 frases)
## Pontos discutidos
(lista)
## Decisões
(lista; escreva "Nenhuma decisão registrada." se não houver)
## Tarefas
(lista no formato "- [ ] tarefa — responsável, prazo", só com o que foi mencionado; sem inventar nomes ou datas)
## Pendências e dúvidas
(lista; ou "Nenhuma.")
Seja fiel à transcrição: não invente fatos. A transcrição automática pode ter erros; corrija só quando o contexto deixar claro.`;

export class LocalMinutes {
  constructor({ tools }) { this.tools = tools; this.jobs = new Map(); }

  async list() {
    await mkdir(DIR, { recursive: true, mode: 0o700 });
    const files = (await readdir(DIR)).filter((f) => f.endsWith('.json'));
    const items = await Promise.all(files.map(async (f) => { try { const d = JSON.parse(await readFile(join(DIR, f), 'utf8')); return { id: d.id, title: d.title, createdAt: d.createdAt, minutes: d.minutesDuration }; } catch { return null; } }));
    return items.filter(Boolean).sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
  }

  async get(id) {
    if (!/^[a-f0-9-]{36}$/u.test(id)) throw error('Ata inválida.', 404);
    try { return JSON.parse(await readFile(join(DIR, `${id}.json`), 'utf8')); } catch { throw error('Ata não encontrada.', 404); }
  }

  /** Starts writing the minutes once the voice session has its final text. */
  start(sessionId, { title = '' } = {}) {
    const job = { id: randomUUID(), status: 'transcribing', progress: '', error: '', createdAt: Date.now() };
    this.jobs.set(job.id, job);
    this.#run(job, sessionId, String(title).slice(0, 120)).catch((failure) => { job.status = 'failed'; job.error = failure.message; });
    return this.view(job.id);
  }

  view(id) {
    const job = this.jobs.get(id);
    if (!job) throw error('Esta tarefa expirou.', 404);
    return { id: job.id, status: job.status, progress: job.progress, error: job.error, minutesId: job.minutesId || '' };
  }

  async #run(job, sessionId, title) {
    // Wait for the transcript (fast + refined + cleanup) to settle.
    let session;
    const deadline = Date.now() + 60 * 60_000;
    for (;;) {
      session = getVoiceSession(sessionId);
      const left = session.pending + session.refining;
      job.progress = left ? `Transcrevendo (${left} trecho${left === 1 ? '' : 's'} restante${left === 1 ? '' : 's'})` : '';
      if (session.finished && !left) break;
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    const transcript = session.text.trim();
    if (transcript.split(/\s+/u).length < 15) throw error('A gravação tem pouca fala para gerar uma ata.');
    job.status = 'writing';
    const ask = (prompt, maxTokens) => this.tools.llm.complete({ prompt, maxTokens, temperature: 0.3, priority: 'interactive', task: 'ata de reunião', timeoutMs: 15 * 60_000, system: 'Você redige atas de reunião objetivas e fiéis ao que foi dito.' });
    let source = transcript;
    if (transcript.length > PART) {
      const parts = [];
      for (let i = 0; i < transcript.length; i += PART) parts.push(transcript.slice(i, i + PART));
      const notes = [];
      for (const [index, part] of parts.entries()) {
        job.progress = `Lendo a reunião (parte ${index + 1} de ${parts.length})`;
        notes.push(await ask(`Trecho ${index + 1} de ${parts.length} da transcrição de uma reunião. Liste em tópicos curtos o que foi discutido, decisões, tarefas (com responsável e prazo, se ditos) e dúvidas. Não invente.\n\n${part}`, 600));
      }
      source = notes.map((n, i) => `### Parte ${i + 1}\n${n}`).join('\n\n');
    }
    job.progress = 'Escrevendo a ata';
    const body = await ask(`${FORMAT}\n\n${transcript.length > PART ? 'Notas das partes da reunião' : 'Transcrição da reunião'}:\n\n${source}`, 1400);
    let finalTitle = title;
    if (!finalTitle) finalTitle = (await ask(`Dê um título curto (até 7 palavras, sem aspas) para esta reunião:\n\n${body.slice(0, 1500)}`, 30)).replace(/^["“#\s]+|["”.\s]+$/gu, '').slice(0, 80) || 'Reunião';
    const createdAt = Date.now();
    const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(new Date(createdAt));
    const minutesDuration = Math.round((session.duration || 0) / 60);
    const markdown = `# ${finalTitle}\n\n*${date}*\n\n${body.trim()}\n`;
    const id = randomUUID();
    await mkdir(DIR, { recursive: true, mode: 0o700 });
    await writeFile(join(DIR, `${id}.json`), JSON.stringify({ id, title: finalTitle, createdAt, minutesDuration, markdown, transcript }), { mode: 0o600 });
    job.minutesId = id; job.status = 'completed'; job.progress = '';
  }
}
