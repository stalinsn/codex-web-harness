// Local language model (llama.cpp server on 127.0.0.1): loaded on demand, unloaded when idle.
// Jobs are serialized with two priorities: interactive (voice cleanup, MCP calls) before background.
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BIN = process.env.HARNESS_LLAMA_SERVER || join(homedir(), 'tools/llama.cpp/build/bin/llama-server');
const MODEL_DIR = process.env.HARNESS_LOCAL_MODELS || join(homedir(), '.cache/harness-local/llm');
const PORT = Number(process.env.HARNESS_LOCAL_LLM_PORT || 8791);
const IDLE_MS = 20 * 60_000;
const LOAD_TIMEOUT_MS = 240_000;
const JOB_TIMEOUT_MS = 180_000;

export const LLM_MODELS = {
  quality: { id: 'quality', label: 'Gemma 4 E4B (equilibrado)', file: 'gemma-4-E4B-it-Q4_0.gguf', ramMb: 5200 },
  fast: { id: 'fast', label: 'Gemma 4 E2B (rápido)', file: 'gemma-4-E2B-it-Q4_0.gguf', ramMb: 3300 },
};

/** Cuts a degenerate repetition ("está está está …") if one slipped through. */
export function stopLoops(text) {
  const loop = /(?<![\p{L}\p{N}])([\p{L}\p{N}*_'-]+)(?:\s+\1(?![\p{L}\p{N}])){4,}/iu.exec(text);
  return loop ? `${text.slice(0, loop.index + loop[1].length).trimEnd()} […]` : text;
}

const error = (message, statusCode = 503) => Object.assign(new Error(message), { statusCode });

export class LocalLlm {
  constructor({ settings, onActivity = () => {} }) {
    this.settings = settings;
    this.onActivity = onActivity;
    this.child = null;
    this.modelId = '';
    this.state = 'idle'; // idle | loading | ready
    this.ready = null;
    this.queue = []; // { priority, run, resolve, reject }
    this.busy = false;
    this.idleTimer = null;
    this.lastUsedAt = 0;
  }

  wantedModel() { return LLM_MODELS[this.settings.get().assistantModel] || LLM_MODELS.quality; }

  async available() {
    try { await Promise.all([access(BIN), access(join(MODEL_DIR, this.wantedModel().file))]); return true; } catch { return false; }
  }

  status() {
    const model = this.wantedModel();
    return { state: this.state, model: model.label, modelId: model.id, loadedModel: this.modelId ? LLM_MODELS[this.modelId]?.label : '', ramMb: this.state === 'idle' ? 0 : (LLM_MODELS[this.modelId]?.ramMb || model.ramMb), queued: this.queue.length + (this.busy ? 1 : 0), lastUsedAt: this.lastUsedAt };
  }

  /** Stops the model; resolves once the process is gone (its port is free again). */
  unload() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null; this.ready = null; this.state = 'idle'; this.modelId = '';
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 8000);
      child.once('exit', () => { clearTimeout(timer); setTimeout(resolve, 300); });
      try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
    });
  }

  #touch() {
    this.lastUsedAt = Date.now();
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (!this.busy && !this.queue.length) this.unload(); }, IDLE_MS);
    this.idleTimer.unref();
  }

  /** Loads a model ahead of time (e.g. when dictation starts) unless another job is using the server. */
  warm(modelId = '') { if (!this.busy && !this.queue.length) this.#ensure(modelId).then(() => this.#touch(), () => {}); }

  async #ensure(modelId = '') {
    // A job may ask for a specific model (e.g. the fast one for bulk reading); otherwise the setting wins.
    const model = (modelId && LLM_MODELS[modelId]) || this.wantedModel();
    if (this.child && this.modelId !== model.id) await this.unload(); // switch models: wait for the port
    if (this.ready) return this.ready;
    if (!(await this.available())) throw error('O assistente local não está instalado no servidor.');
    this.state = 'loading'; this.modelId = model.id;
    const child = spawn('nice', ['-n', '10', BIN, '-m', join(MODEL_DIR, model.file), '--host', '127.0.0.1', '--port', String(PORT),
      '-t', '3', '-c', '8192', '-np', '1', '--reasoning-budget', '0', '--no-webui'], { stdio: ['ignore', 'ignore', 'ignore'] });
    this.child = child;
    child.on('exit', () => { if (this.child === child) { this.child = null; this.ready = null; this.state = 'idle'; this.modelId = ''; } });
    this.ready = (async () => {
      const started = Date.now();
      while (Date.now() - started < LOAD_TIMEOUT_MS) {
        if (this.child !== child) throw error('O assistente local foi encerrado durante o carregamento.');
        try { const response = await fetch(`http://127.0.0.1:${PORT}/health`); if (response.ok) { this.state = 'ready'; return; } } catch { /* not up yet */ }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      this.unload();
      throw error('O assistente local demorou demais para carregar.');
    })();
    this.ready.catch(() => {});
    return this.ready;
  }

  /**
   * Runs one completion. priority: 'interactive' | 'background'.
   * @returns {Promise<string>}
   */
  complete({ system = '', prompt, maxTokens = 400, temperature = 0.2, priority = 'background', task = 'texto', json = false, timeoutMs = JOB_TIMEOUT_MS, model = '' }) {
    return new Promise((resolve, reject) => {
      const job = { priority, resolve, reject, run: async () => {
        await this.#ensure(model);
        const started = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
            method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: String(prompt).slice(0, 24_000) }],
              // Small models loop at low temperature without a repetition penalty.
              temperature, top_p: 0.95, top_k: 64, repeat_penalty: 1.12, repeat_last_n: 256, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false },
              ...(json ? { response_format: { type: 'json_object' } } : {}),
            }),
          });
          if (!response.ok) throw error(`O assistente local respondeu HTTP ${response.status}.`);
          const data = await response.json();
          const text = stopLoops(String(data.choices?.[0]?.message?.content || '').trim());
          this.onActivity({ tool: 'assistant', task, ms: Date.now() - started, ok: true });
          return text;
        } catch (failure) {
          this.onActivity({ tool: 'assistant', task, ms: Date.now() - started, ok: false, error: failure.message });
          throw failure.name === 'AbortError' ? error('O assistente local demorou demais.') : failure;
        } finally { clearTimeout(timer); }
      } };
      if (priority === 'interactive') {
        const index = this.queue.findIndex((item) => item.priority !== 'interactive');
        this.queue.splice(index < 0 ? this.queue.length : index, 0, job);
      } else this.queue.push(job);
      this.#drain();
    });
  }

  async #drain() {
    if (this.busy) return;
    const job = this.queue.shift();
    if (!job) return;
    this.busy = true;
    try { job.resolve(await job.run()); } catch (failure) { job.reject(failure); } finally {
      this.busy = false; this.#touch(); this.#drain();
    }
  }
}
