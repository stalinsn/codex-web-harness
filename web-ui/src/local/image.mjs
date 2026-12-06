// Image kit: background removal, 4x upscaling and OCR in a long-lived Python worker.
// Jobs run one at a time; results land in web-uploads/_tools (served by /api/images/_tools/…).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, rm, stat, writeFile, copyFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { config } from '../config.mjs';

const PYTHON = process.env.HARNESS_IMAGE_PYTHON || join(homedir(), '.local/venvs/harness-image/bin/python');
const MODELS = process.env.HARNESS_IMAGE_MODELS || join(homedir(), '.cache/harness-local/image');
const SCRIPT = join(import.meta.dirname, 'image_server.py');
export const TOOLS_DIR = join(config.uploadDir, '_tools');
const IDLE_MS = 10 * 60_000;
const KEEP_MS = 7 * 24 * 3600_000;
const OPS = { 'remove-bg': 'remover fundo', upscale: 'ampliar 4×', ocr: 'ler texto', generate: 'gerar imagem' };
const SD_BIN = process.env.HARNESS_SD_BIN || join(homedir(), 'tools/stable-diffusion.cpp/build/bin/sd-cli');
const SD_MODEL = join(homedir(), '.cache/harness-local/imagegen/sd_turbo_q8_0.gguf');
const SD_TAESD = join(homedir(), '.cache/harness-local/imagegen/taesd/diffusion_pytorch_model.safetensors'); // tiny decoder: ~5 s instead of ~80 s
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export class LocalImage {
  constructor({ onActivity = () => {}, emit = () => {}, translate = null } = {}) {
    this.onActivity = onActivity; this.emit = emit; this.translate = translate;
    this.child = null; this.ready = null; this.pending = new Map(); this.idleTimer = null;
    this.jobs = new Map(); this.chain = Promise.resolve();
  }

  async available() { try { await Promise.all([access(PYTHON), access(SCRIPT), access(join(MODELS, 'rembg'))]); return true; } catch { return false; } }
  status() { return { state: this.child ? 'ready' : 'idle', ramMb: this.child ? 900 : 0, queued: [...this.jobs.values()].filter((j) => j.status === 'queued' || j.status === 'running').length }; }
  unload() { clearTimeout(this.idleTimer); this.child?.kill('SIGTERM'); this.child = null; this.ready = null; }

  async cleanup() {
    const files = await readdir(TOOLS_DIR).catch(() => []);
    for (const file of files) {
      const path = join(TOOLS_DIR, file);
      const info = await stat(path).catch(() => null);
      if (info && Date.now() - info.mtimeMs > KEEP_MS) await rm(path, { force: true }).catch(() => {});
    }
  }

  #ensure() {
    if (this.ready) return this.ready;
    const child = spawn('nice', ['-n', '8', PYTHON, SCRIPT, MODELS], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, OMP_NUM_THREADS: '3', U2NET_HOME: join(MODELS, 'rembg') } });
    this.child = child;
    this.ready = new Promise((resolvePromise, reject) => {
      child.once('error', () => reject(error('Não foi possível iniciar o kit de imagem.', 503)));
      child.once('exit', () => reject(error('O kit de imagem foi encerrado.', 503)));
      createInterface({ input: child.stdout }).on('line', (line) => {
        let data; try { data = JSON.parse(line); } catch { return; }
        if (data.ready) return resolvePromise();
        const job = this.pending.get(data.id); if (!job) return;
        if (data.progress != null && !data.ok && !data.error) { job.onProgress?.(data.progress); return; }
        this.pending.delete(data.id);
        if (data.error) job.reject(error(data.error)); else job.resolve(data);
      });
    });
    this.ready.catch(() => {});
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = null; this.ready = null;
      for (const job of this.pending.values()) job.reject(error('O kit de imagem foi encerrado.', 503));
      this.pending.clear();
    });
    return this.ready;
  }

  /**
   * Queues an operation. Source: { data (base64), name } or { path } (absolute, readable file).
   * @returns job summary { id, status, op }
   */
  async canGenerate() { try { await Promise.all([access(SD_BIN), access(SD_MODEL)]); return true; } catch { return false; } }

  /** Text-to-image (SD-Turbo, one step). The Portuguese request is turned into an English prompt first. */
  async generate(request, { size = 512 } = {}) {
    const text = String(request || '').trim().slice(0, 600);
    if (!text) throw error('Descreva a imagem.');
    if (!(await this.canGenerate())) throw error('O gerador de imagens não está instalado no servidor.', 503);
    await mkdir(TOOLS_DIR, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const output = join(TOOLS_DIR, `gerada-${id.slice(0, 8)}.png`);
    const job = { id, op: 'generate', status: 'queued', progress: 0, createdAt: Date.now(), result: null, error: '' };
    this.jobs.set(id, job);
    const side = [384, 512, 640].includes(Number(size)) ? Number(size) : 512;
    this.chain = this.chain.then(async () => {
      job.status = 'running';
      const started = Date.now();
      try {
        let prompt = text;
        if (this.translate) prompt = await this.translate(text).catch(() => text);
        job.prompt = prompt; job.progress = 0.2;
        await new Promise((resolvePromise, reject) => {
          const child = spawn('nice', ['-n', '8', SD_BIN, '-m', SD_MODEL, '--taesd', SD_TAESD, '-p', prompt, '-n', 'blurry, low quality, deformed, text, watermark',
            '--steps', '1', '--cfg-scale', '1', '--sampling-method', 'euler_a', '-W', String(side), '-H', String(side), '-t', '4', '-o', output], { stdio: ['ignore', 'ignore', 'pipe'] });
          let err = '';
          child.stderr.on('data', (d) => { err = `${err}${d}`.slice(-2000); const m = /(\d+)\/(\d+)/u.exec(String(d)); if (m) job.progress = Math.max(job.progress, 0.2 + 0.7 * Number(m[1]) / Number(m[2])); });
          const timer = setTimeout(() => { child.kill('SIGKILL'); reject(error('A geração demorou demais.', 504)); }, 6 * 60_000);
          child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolvePromise() : reject(error('O gerador de imagens falhou.')); });
        });
        await access(output);
        job.result = { apiPath: `/api/images/_tools/${output.split('/').pop()}`, path: output, width: side, height: side, prompt: job.prompt };
        job.status = 'completed'; job.progress = 1;
        this.onActivity({ tool: 'image', task: 'gerar imagem', ms: Date.now() - started, ok: true });
      } catch (failure) {
        job.status = 'failed'; job.error = failure.message;
        this.onActivity({ tool: 'image', task: 'gerar imagem', ms: Date.now() - started, ok: false, error: failure.message });
      } finally { this.emit('local-image-job', this.view(id)); }
    }).catch(() => {});
    return this.view(id);
  }

  async start(op, { data = '', name = 'imagem.png', path = '', quality = 'fast' } = {}) {
    if (!OPS[op] || op === 'generate') throw error('Operação desconhecida.');
    await mkdir(TOOLS_DIR, { recursive: true, mode: 0o700 });
    const work = join(tmpdir(), 'harness-image'); await mkdir(work, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const input = join(work, `${id}${/^\.(png|jpe?g|webp|gif|bmp|tiff?)$/iu.test(extname(name || path)) ? extname(name || path).toLowerCase() : '.img'}`);
    if (data) {
      if (typeof data !== 'string' || data.length > 24 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data)) throw error('Imagem inválida ou maior que 18 MB.');
      await writeFile(input, Buffer.from(data, 'base64'), { mode: 0o600 });
    } else if (path) {
      if (!isAbsolute(path)) throw error('Informe o caminho absoluto da imagem.');
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.size > 18 * 1024 * 1024) throw error('Arquivo de imagem não encontrado ou maior que 18 MB.');
      await copyFile(resolve(path), input);
    } else throw error('Envie uma imagem.');
    const output = join(TOOLS_DIR, `${op === 'remove-bg' ? 'sem-fundo' : op === 'upscale' ? 'ampliada-4x' : 'ocr'}-${id.slice(0, 8)}.png`);
    const job = { id, op, status: 'queued', progress: 0, createdAt: Date.now(), result: null, error: '' };
    this.jobs.set(id, job);
    this.chain = this.chain.then(() => this.#run(job, input, output, quality)).catch(() => {});
    for (const [key, old] of this.jobs) if (Date.now() - old.createdAt > 3600_000) this.jobs.delete(key);
    return this.view(id);
  }

  async #run(job, input, output, quality) {
    job.status = 'running';
    const started = Date.now();
    try {
      await this.#ensure();
      const result = await new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { this.pending.delete(job.id); reject(error('O processamento demorou demais.', 504)); this.unload(); }, 10 * 60_000);
        this.pending.set(job.id, {
          resolve: (v) => { clearTimeout(timer); resolvePromise(v); }, reject: (e) => { clearTimeout(timer); reject(e); },
          onProgress: (p) => { job.progress = p; },
        });
        this.child.stdin.write(`${JSON.stringify({ id: job.id, op: job.op, in: input, out: output, quality })}\n`);
      });
      const file = output.split('/').pop();
      job.result = job.op === 'ocr' ? { text: result.text || '' } : { apiPath: `/api/images/_tools/${file}`, path: output, width: result.width, height: result.height };
      job.status = 'completed'; job.progress = 1;
      this.onActivity({ tool: 'image', task: OPS[job.op], ms: Date.now() - started, ok: true });
    } catch (failure) {
      job.status = 'failed'; job.error = failure.message;
      this.onActivity({ tool: 'image', task: OPS[job.op], ms: Date.now() - started, ok: false, error: failure.message });
    } finally {
      await rm(input, { force: true }).catch(() => {});
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => { if (!this.pending.size) this.unload(); }, IDLE_MS); this.idleTimer.unref();
      this.emit('local-image-job', this.view(job.id));
    }
  }

  view(id) {
    const job = this.jobs.get(id);
    if (!job) throw error('Esta tarefa de imagem expirou.', 404);
    return { id: job.id, op: job.op, status: job.status, progress: job.progress, result: job.result ? { ...job.result, path: undefined } : null, error: job.error };
  }

  /** Waits for a job (used by the MCP bridge). */
  async wait(id, timeoutMs = 9 * 60_000) {
    const started = Date.now();
    for (;;) {
      const job = this.jobs.get(id);
      if (!job) throw error('Tarefa não encontrada.', 404);
      if (job.status === 'completed' || job.status === 'failed') return job;
      if (Date.now() - started > timeoutMs) throw error('A imagem ainda está em processamento.', 504);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}
