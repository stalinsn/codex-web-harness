// Meaning-based search over conversations: EmbeddingGemma (llama.cpp, loaded on demand)
// indexes one chunk per turn (question + answer) plus the local summary of each thread.
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { config } from '../config.mjs';

const BIN = process.env.HARNESS_LLAMA_SERVER || join(homedir(), 'tools/llama.cpp/build/bin/llama-server');
const MODEL = join(process.env.HARNESS_LOCAL_MODELS || join(homedir(), '.cache/harness-local/llm'), 'embeddinggemma-300M-Q8_0.gguf');
const PORT = Number(process.env.HARNESS_LOCAL_EMBED_PORT || 8792);
const INDEX_FILE = join(config.codexHome, 'harness-local-index.json');
const IDLE_MS = 10 * 60_000;
const MAX_TURNS = 40;
const BATCH = 16;

const toB64 = (vector) => Buffer.from(new Float32Array(vector).buffer).toString('base64');
const fromB64 = (text) => { const b = Buffer.from(text, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
function normalize(vector) {
  let sum = 0; for (const v of vector) sum += v * v;
  const n = Math.sqrt(sum) || 1; return vector.map((v) => v / n);
}

function turnChunks(turns) {
  const chunks = [];
  for (const turn of turns.slice(-MAX_TURNS)) {
    const items = Array.isArray(turn.items) ? turn.items : [];
    const user = items.find((item) => item.type === 'userMessage');
    const question = (Array.isArray(user?.content) ? user.content : []).filter((p) => p?.type === 'text').map((p) => p.text).join(' ')
      .replace(/\[Arquivo anexado\][\s\S]*?\[\/Arquivo anexado\]/gu, '').replace(/\s+/gu, ' ').trim();
    const answer = String([...items].reverse().find((item) => item.type === 'agentMessage' && String(item.text || '').trim())?.text || '').replace(/\s+/gu, ' ').trim();
    if (!question && !answer) continue;
    chunks.push({ turnId: String(turn.id || ''), text: `${question.slice(0, 400)}${answer ? ` — ${answer.slice(0, 600)}` : ''}`.trim() });
  }
  return chunks;
}

export class LocalSearch {
  constructor({ onActivity = () => {}, enabled = () => true } = {}) {
    this.onActivity = onActivity;
    this.enabled = enabled;
    this.child = null; this.ready = null; this.idleTimer = null;
    this.index = { threads: {} };
    this.queue = Promise.resolve();
    this.dirty = false;
    this.threadSource = null; // async (id, { limit }) => { name, turns }
    this.threadLister = null; // async () => [{ id, updatedAt, name }]
    this.backfilling = false;
  }

  async load() {
    try { this.index = JSON.parse(await readFile(INDEX_FILE, 'utf8')); } catch { this.index = { threads: {} }; }
    this.index.threads ||= {};
    return this;
  }

  async available() { try { await Promise.all([access(BIN), access(MODEL)]); return true; } catch { return false; } }

  async status() {
    const threads = Object.values(this.index.threads);
    return { available: await this.available(), state: this.child ? 'ready' : 'idle', ramMb: this.child ? 500 : 0, indexed: threads.length, chunks: threads.reduce((n, t) => n + (t.chunks?.length || 0), 0), backfilling: this.backfilling };
  }

  unload() { clearTimeout(this.idleTimer); this.child?.kill('SIGTERM'); this.child = null; this.ready = null; }

  #ensure() {
    if (this.ready) return this.ready;
    const child = spawn('nice', ['-n', '12', BIN, '-m', MODEL, '--embedding', '--host', '127.0.0.1', '--port', String(PORT), '-t', '2', '-c', '2048', '-ub', '2048', '-b', '2048', '--no-webui'], { stdio: 'ignore' });
    this.child = child;
    child.on('exit', () => { if (this.child === child) { this.child = null; this.ready = null; } });
    this.ready = (async () => {
      const started = Date.now();
      while (Date.now() - started < 60_000) {
        if (this.child !== child) throw new Error('O modelo de busca foi encerrado.');
        try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return; } catch { /* starting */ }
        await new Promise((r) => setTimeout(r, 300));
      }
      this.unload(); throw new Error('O modelo de busca demorou demais para carregar.');
    })();
    this.ready.catch(() => {});
    return this.ready;
  }

  async embed(texts) {
    await this.#ensure();
    const out = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const response = await fetch(`http://127.0.0.1:${PORT}/v1/embeddings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: texts.slice(i, i + BATCH) }) });
      if (!response.ok) throw new Error(`Busca: HTTP ${response.status}`);
      const data = await response.json();
      for (const item of data.data) out.push(normalize(item.embedding));
    }
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.unload(), IDLE_MS); this.idleTimer.unref();
    return out;
  }

  #serial(task) { const run = this.queue.then(task, task); this.queue = run.catch(() => {}); return run; }

  async #save() {
    if (!this.dirty) return;
    this.dirty = false;
    await mkdir(dirname(INDEX_FILE), { recursive: true });
    const temporary = `${INDEX_FILE}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(this.index), { mode: 0o600 });
    await rename(temporary, INDEX_FILE);
  }

  /** (Re)indexes one conversation when its turn count changed. */
  indexThread(threadId, { summary = null, force = false } = {}) {
    return this.#serial(async () => {
      if (!this.enabled() || !this.threadSource) return false;
      const source = await this.threadSource(threadId, { limit: MAX_TURNS }).catch(() => null);
      if (!source) return false;
      const previous = this.index.threads[threadId];
      const summaryKey = summary ? `${summary.title}|${summary.summary}` : previous?.summaryKey || '';
      if (!force && previous && previous.turnCount === source.turns.length && previous.summaryKey === summaryKey) return false;
      const started = Date.now();
      const chunks = turnChunks(source.turns);
      const title = source.name || summary?.title || previous?.title || '';
      if (summary?.summary || title) chunks.unshift({ turnId: '', text: [title, summary?.summary].filter(Boolean).join(' — ') });
      if (!chunks.length) return false;
      const vectors = await this.embed(chunks.map((c) => `title: ${title || 'none'} | text: ${c.text}`));
      this.index.threads[threadId] = {
        title, turnCount: source.turns.length, summaryKey, indexedAt: Date.now(),
        chunks: chunks.map((c, i) => ({ turnId: c.turnId, text: c.text.slice(0, 300), v: toB64(vectors[i]) })),
      };
      this.dirty = true;
      await this.#save();
      this.onActivity({ tool: 'search', task: `indexar conversa (${chunks.length} trechos)`, ms: Date.now() - started, ok: true });
      return true;
    });
  }

  forget(threadId) { if (this.index.threads[threadId]) { delete this.index.threads[threadId]; this.dirty = true; this.#save().catch(() => {}); } }

  /** Indexes every listed conversation that is new or changed, slowly, in the background. */
  async backfill() {
    if (this.backfilling || !this.threadLister || !this.enabled()) return;
    this.backfilling = true;
    let done = 0;
    try {
      const threads = await this.threadLister();
      for (const thread of threads) {
        if (!this.enabled()) break;
        const known = this.index.threads[thread.id];
        if (known && known.indexedAt >= (Number(thread.updatedAt) || 0) * 1000) continue;
        try { if (await this.indexThread(thread.id)) done += 1; } catch { /* skip this one */ }
        await new Promise((r) => setTimeout(r, 1500)); // keep the CPU free for the user
      }
    } finally { this.backfilling = false; }
    if (done) this.onActivity({ tool: 'search', task: `índice atualizado (${done} conversas)`, ms: 0, ok: true });
  }

  /** @returns {Promise<Array<{threadId, title, snippet, turnId, score}>>} */
  async search(query, { limit = 8 } = {}) {
    const text = String(query || '').trim().slice(0, 500);
    if (!text) return [];
    const [q] = await this.embed([`task: search result | query: ${text}`]);
    const best = new Map();
    for (const [threadId, entry] of Object.entries(this.index.threads)) {
      for (const chunk of entry.chunks || []) {
        const v = fromB64(chunk.v);
        let score = 0; for (let i = 0; i < v.length; i += 1) score += v[i] * q[i];
        const current = best.get(threadId);
        if (!current || score > current.score) best.set(threadId, { threadId, title: entry.title, snippet: chunk.text, turnId: chunk.turnId, score });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit).filter((r) => r.score >= 0.3).map((r) => ({ ...r, score: Math.round(r.score * 100) / 100 }));
  }
}
