// Natural voice (Piper) for "Ouvir": a long-lived worker, Ogg/Opus output, small in-memory cache.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const PYTHON = process.env.HARNESS_TTS_PYTHON || join(homedir(), '.local/venvs/harness-tts/bin/python');
const VOICE_DIR = process.env.HARNESS_TTS_VOICES || join(homedir(), '.cache/harness-local/tts');
const SCRIPT = join(import.meta.dirname, 'tts_server.py');
const IDLE_MS = 15 * 60_000;
const VOICE_LABELS = { 'kokoro-pf_dora': 'Dora (feminina · Kokoro)', 'kokoro-pm_alex': 'Alex (Kokoro)', 'kokoro-pm_santa': 'Santa (Kokoro)', 'pt_BR-faber-medium': 'Faber (Piper)', 'pt_BR-cadu-medium': 'Cadu (Piper)', 'pt_BR-jeff-medium': 'Jeff (Piper)' };
const KOKORO = join(homedir(), '.cache/harness-local/kokoro/kokoro-v1.0.onnx');
const error = (message, statusCode = 503) => Object.assign(new Error(message), { statusCode });

export class LocalTts {
  constructor({ onActivity = () => {} } = {}) {
    this.onActivity = onActivity;
    this.child = null; this.ready = null; this.pending = new Map(); this.idleTimer = null;
    this.cache = new Map(); // key -> Buffer (LRU, ~30 entries)
  }

  async voices() {
    const files = await readdir(VOICE_DIR).catch(() => []);
    const piper = files.filter((f) => f.endsWith('.onnx')).map((f) => f.slice(0, -5));
    const kokoro = await access(KOKORO).then(() => ['kokoro-pf_dora', 'kokoro-pm_alex', 'kokoro-pm_santa'], () => []);
    return [...kokoro, ...piper].map((id) => ({ id, label: VOICE_LABELS[id] || id }));
  }

  async available() {
    try { await Promise.all([access(PYTHON), access(SCRIPT)]); return (await this.voices()).length > 0; } catch { return false; }
  }

  status() { return { state: this.child ? 'ready' : 'idle', ramMb: this.child ? 700 : 0 }; }

  unload() { clearTimeout(this.idleTimer); this.child?.kill('SIGTERM'); this.child = null; this.ready = null; }

  #ensure() {
    if (this.ready) return this.ready;
    const child = spawn('nice', ['-n', '3', PYTHON, SCRIPT, VOICE_DIR], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, OMP_NUM_THREADS: '2' } });
    this.child = child;
    this.ready = new Promise((resolve, reject) => {
      child.once('error', () => reject(error('Não foi possível iniciar a voz natural.')));
      child.once('exit', () => reject(error('A voz natural foi encerrada.')));
      createInterface({ input: child.stdout }).on('line', (line) => {
        let data; try { data = JSON.parse(line); } catch { return; }
        if (data.ready) return resolve();
        const job = this.pending.get(data.id); if (!job) return;
        this.pending.delete(data.id);
        if (data.error) job.reject(error(data.error, 400)); else job.resolve(data);
      });
    });
    this.ready.catch(() => {});
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = null; this.ready = null;
      for (const job of this.pending.values()) job.reject(error('A voz natural foi encerrada.'));
      this.pending.clear();
    });
    return this.ready;
  }

  /** @returns {Promise<Buffer>} Ogg/Opus audio */
  async speak(text, { voice = 'pt_BR-faber-medium', speed = 1.0 } = {}) {
    const clean = String(text || '').trim().slice(0, 4000);
    if (!clean) throw error('Texto vazio.', 400);
    const voices = await this.voices();
    const chosen = voices.some((v) => v.id === voice) ? voice : voices[0]?.id;
    if (!chosen) throw error('A voz natural não está instalada no servidor.');
    const key = createHash('sha1').update(`${chosen}|${speed}|${clean}`).digest('hex');
    const hit = this.cache.get(key);
    if (hit) { this.cache.delete(key); this.cache.set(key, hit); return hit; }
    await this.#ensure();
    const directory = join(tmpdir(), 'harness-tts');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const out = join(directory, `${randomUUID()}.ogg`);
    const id = randomUUID();
    const started = Date.now();
    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); reject(error('A voz natural demorou demais.')); }, 60_000);
        this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
        this.child.stdin.write(`${JSON.stringify({ id, text: clean, voice: chosen, speed, out })}\n`);
      });
      const audio = await readFile(out);
      this.cache.set(key, audio);
      if (this.cache.size > 30) this.cache.delete(this.cache.keys().next().value);
      this.onActivity({ tool: 'tts', task: `ler ${Math.round(result.seconds)} s em voz alta`, ms: Date.now() - started, ok: true });
      return audio;
    } catch (failure) {
      this.onActivity({ tool: 'tts', task: 'ler em voz alta', ms: Date.now() - started, ok: false, error: failure.message });
      throw failure;
    } finally {
      await rm(out, { force: true }).catch(() => {});
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => { if (!this.pending.size) this.unload(); }, IDLE_MS);
      this.idleTimer.unref();
    }
  }
}
