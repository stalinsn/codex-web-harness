// Voice transcription with a long-lived local Whisper worker (model loaded once, idle-unloaded).
// Two entry points: one-shot jobs (web recorder) and streaming sessions (Android sends chunks while you speak).
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const python = process.env.CODEX_VOICE_PYTHON || join(homedir(), '.local/venvs/harness-voice/bin/python');
const preferred = process.env.CODEX_VOICE_MODEL || join(homedir(), '.cache/harness-voice/turbo');
const fallback = join(homedir(), '.cache/harness-voice/small');
const workerScript = join(import.meta.dirname, 'transcribe_server.py');
const IDLE_MS = 60 * 60_000;
const JOB_TIMEOUT_MS = 180_000;
const EXTENSIONS = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/aac': 'aac', 'audio/x-m4a': 'm4a' };
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const MODELS = { best: preferred, fast: fallback };

async function hasModel(path) { try { await access(join(path, 'model.bin')); return true; } catch { return false; } }

/** Resolves a quality to an installed model directory ('' if none). */
async function modelFor(quality) {
  const wanted = quality === 'fast' ? [MODELS.fast, MODELS.best] : [MODELS.best, MODELS.fast];
  for (const path of wanted) if (await hasModel(path)) return path;
  return '';
}

export async function voiceStatus() {
  try {
    await Promise.all([access(python), access(workerScript)]);
    const [best, fast] = await Promise.all([hasModel(MODELS.best), hasModel(MODELS.fast)]);
    if (!best && !fast) throw new Error('missing model');
    return { available: true, provider: 'local', model: best ? 'large-v3-turbo' : 'small', streaming: true, refine: best && fast, maxBytes: 12 * 1024 * 1024, maxSeconds: 180 };
  } catch { return { available: false, provider: 'local', reason: 'A transcrição de voz ainda não foi configurada no servidor.' }; }
}

// ── Worker processes (one per model; each loads its model once and is unloaded when idle) ──
const workers = new Map(); // modelPath -> { child, ready, pending, idleTimer, startedAt, readyAt }
// Last measured load time per model (ms), so the UI can show an estimated progress bar.
const loadMs = new Map();

/** Load state of each engine for the composer status strip. */
export function voiceEngines() {
  const view = (path, fallbackMs) => {
    const w = workers.get(path);
    if (!w) return { state: 'off' };
    if (!w.readyAt) return { state: 'loading', elapsedMs: Date.now() - w.startedAt, expectedMs: loadMs.get(path) || fallbackMs };
    return { state: 'ready', busy: w.pending.size > 0 };
  };
  return { fast: view(MODELS.fast, 8000), best: view(MODELS.best, 30000) };
}

function stopWorker(path) {
  const current = workers.get(path);
  if (!current) return;
  workers.delete(path);
  clearTimeout(current.idleTimer);
  for (const job of current.pending.values()) { clearTimeout(job.timer); job.reject(error('A transcrição foi interrompida. Tente novamente.')); }
  current.pending.clear();
  current.child.kill('SIGKILL');
}

function touchIdle(path) {
  const current = workers.get(path);
  if (!current) return;
  clearTimeout(current.idleTimer);
  current.idleTimer = setTimeout(() => { if (!current.pending.size) stopWorker(path); }, IDLE_MS);
  current.idleTimer.unref();
}

async function ensureWorker(quality) {
  const model = await modelFor(quality);
  if (!model) throw error('A transcrição de voz ainda não foi configurada no servidor.', 503);
  const existing = workers.get(model);
  if (existing) { touchIdle(model); return { current: existing, model }; }
  // The live pass must stay snappy: the refining model runs at a lower CPU priority.
  const fast = model === MODELS.fast;
  const threads = fast ? '2' : '4';
  const child = spawn('nice', ['-n', fast ? '0' : '4', python, workerScript, model], {
    env: { ...process.env, VOICE_THREADS: threads, OMP_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const current = { child, pending: new Map(), ready: null, idleTimer: null, startedAt: Date.now(), readyAt: 0 };
  current.ready = new Promise((resolve, reject) => {
    const failed = () => reject(error('Não foi possível iniciar a transcrição.', 503));
    child.once('error', failed);
    child.once('exit', failed);
    createInterface({ input: child.stdout }).on('line', (line) => {
      let data; try { data = JSON.parse(line); } catch { return; }
      if (data.ready) { current.readyAt = Date.now(); loadMs.set(model, current.readyAt - current.startedAt); resolve(); return; }
      const job = current.pending.get(data.id);
      if (!job) return;
      current.pending.delete(data.id); clearTimeout(job.timer);
      if (data.error) job.reject(error(data.error)); else job.resolve({ text: data.text || '', duration: data.duration || 0 });
      touchIdle(model);
    });
  });
  current.ready.catch(() => {});
  child.stderr.resume(); // never forward worker stderr (could include paths)
  child.on('exit', () => {
    if (workers.get(model) !== current) return;
    workers.delete(model);
    for (const job of current.pending.values()) { clearTimeout(job.timer); job.reject(error('A transcrição foi interrompida. Tente novamente.')); }
    current.pending.clear();
  });
  workers.set(model, current);
  touchIdle(model);
  return { current, model };
}

/** Loads the models ahead of time (when the phone starts listening). */
export function warmVoice() { ensureWorker('fast').catch(() => {}); ensureWorker('best').catch(() => {}); }

// While a live (fast) pass runs, the refining worker is frozen so the live text never waits on it.
let fastInFlight = 0;
function freezeRefiner(freeze) {
  const refiner = workers.get(MODELS.best);
  if (!refiner || MODELS.best === MODELS.fast) return;
  try { refiner.child.kill(freeze ? 'SIGSTOP' : 'SIGCONT'); } catch { /* exited */ }
}

async function transcribeFile(path, { prompt = '', allowEmpty = false, quality = 'best' } = {}) {
  const { current, model } = await ensureWorker(quality);
  await current.ready;
  const id = randomUUID();
  const live = model === MODELS.fast && quality === 'fast';
  if (live && fastInFlight++ === 0) freezeRefiner(true);
  const done = () => { if (live && --fastInFlight === 0) freezeRefiner(false); };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(error('O processamento demorou demais. Tente um áudio mais curto.')); stopWorker(model); }, JOB_TIMEOUT_MS);
    current.pending.set(id, { resolve: (v) => { done(); resolve(v); }, reject: (e) => { done(); reject(e); }, timer });
    current.child.stdin.write(`${JSON.stringify({ id, path, prompt, allowEmpty })}\n`);
  });
}

function decodeAudio(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw error('Solicitação de áudio inválida.');
  const extension = EXTENSIONS[String(body.mime || '').split(';')[0].trim().toLowerCase()];
  if (!extension || typeof body.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.data)) throw error('Formato de áudio inválido. Grave novamente ou escolha MP3, M4A, WAV ou WebM.');
  if (body.data.length > 16 * 1024 * 1024) throw error('O limite é de 12 MB por áudio.', 413);
  const audio = Buffer.from(body.data, 'base64');
  if (!audio.length || audio.length > 12 * 1024 * 1024) throw error('O áudio está vazio ou ultrapassa 12 MB.', 413);
  return { audio, extension };
}

async function withTempFile(audio, extension, run) {
  const root = join(tmpdir(), 'codex-voice');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'audio-'));
  try {
    const path = join(directory, `recording.${extension}`);
    await writeFile(path, audio, { mode: 0o600 });
    return await run(path);
  } finally { await rm(directory, { recursive: true, force: true }).catch(() => {}); }
}

// ── One-shot jobs (unchanged API: POST /api/voice/transcriptions, then poll) ──
const jobs = new Map();

function expire(map, id) { const t = setTimeout(() => map.delete(id), 10 * 60_000); t.unref(); }

export async function startTranscription(body) {
  const { audio, extension } = decodeAudio(body);
  if (!(await voiceStatus()).available) throw error('A transcrição de voz ainda não foi configurada no servidor.', 503);
  const job = { id: randomUUID(), status: 'processing', createdAt: Date.now() };
  jobs.set(job.id, job);
  withTempFile(audio, extension, (path) => transcribeFile(path))
    .then((result) => { if (job.status !== 'cancelled') Object.assign(job, { status: 'completed', text: result.text, duration: result.duration }); })
    .catch((failure) => { if (job.status !== 'cancelled') Object.assign(job, { status: 'failed', error: failure.message }); })
    .finally(() => expire(jobs, job.id));
  return { id: job.id, status: job.status };
}

export function getTranscription(id) {
  const job = jobs.get(id);
  if (!job) throw error('Esta transcrição expirou. O áudio pode ser enviado novamente.', 404);
  return { id: job.id, status: job.status, text: job.text, error: job.error, duration: job.duration };
}

export function cancelTranscription(id) {
  const job = jobs.get(id);
  if (job?.status === 'processing') job.status = 'cancelled';
  return { cancelled: true };
}

// ── Streaming sessions: chunks are transcribed while the user keeps talking ──
// Each chunk gets a fast pass (small model, ~3 s, shown live) and then a refined pass
// (large-v3-turbo, slower, far more accurate) that replaces it when ready.
const sessions = new Map();
const MAX_CHUNKS = 2500; // long meetings (minutes mode) send many chunks
let polisher = null; // (text) => Promise<string>: punctuation/cleanup by the local assistant
export function setVoicePolisher(fn, warm = null) { polisher = typeof fn === 'function' ? fn : null; polisherWarm = typeof warm === 'function' ? warm : null; }
let polisherWarm = null;

/** Once every chunk has its final text, the local assistant tidies the whole transcript. */
function maybePolish(session) {
  if (!polisher || !session.finished || session.polishing || session.polished != null) return;
  const list = [...session.chunks.values()];
  if (!list.length || list.some((c) => !c.fastDone || !c.bestDone)) return;
  const raw = sessionText(session);
  if (!raw) { session.polished = ''; return; }
  session.polishing = true;
  polisher(raw).then((text) => { session.polished = text || raw; }).catch(() => { session.polished = raw; }).finally(() => { session.polishing = false; });
}

export async function createVoiceSession() {
  if (!(await voiceStatus()).available) throw error('A transcrição de voz ainda não foi configurada no servidor.', 503);
  for (const [id, s] of sessions) if (Date.now() - s.touchedAt > 30 * 60_000) sessions.delete(id);
  const session = { id: randomUUID(), chunks: new Map(), fastChain: Promise.resolve(), refining: false, touchedAt: Date.now(), finished: false };
  sessions.set(session.id, session);
  warmVoice();
  polisherWarm?.(); // the cleanup model loads while the user is still talking
  return { id: session.id };
}

const chunkText = (c) => c.best ?? c.fast ?? '';
function sessionText(session) {
  return [...session.chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => chunkText(c)).filter(Boolean).join(' ').replace(/\s+/gu, ' ').trim();
}

function requireSession(id) {
  const session = sessions.get(id);
  if (!session) throw error('Esta gravação expirou. Grave novamente.', 404);
  session.touchedAt = Date.now();
  return session;
}

const PCM_RATE = 16000 * 2; // 16 kHz mono 16-bit, as sent by the Android app
const REFINE_MIN_SECONDS = 18;
const REFINE_MAX_SECONDS = 28; // one Whisper window

/** PCM samples of a plain 16 kHz mono 16-bit WAV, or null for anything else. */
function wavPcm(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12, format = null, data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4); const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ') format = { channels: buffer.readUInt16LE(offset + 10), rate: buffer.readUInt32LE(offset + 12), bits: buffer.readUInt16LE(offset + 22) };
    if (id === 'data') data = buffer.subarray(offset + 8, Math.min(buffer.length, offset + 8 + size));
    offset += 8 + size + (size % 2);
  }
  return format && data && format.channels === 1 && format.rate === 16000 && format.bits === 16 ? data : null;
}
function wavFile(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(PCM_RATE, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii'); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Refined pass: joins consecutive chunks into one window (~28 s) so the accurate model pays one
 * encoder pass per window instead of one per chunk. Runs once enough speech piled up or on finish.
 */
function scheduleRefine(session) {
  if (session.refining) return;
  const ordered = [...session.chunks.entries()].sort((a, b) => a[0] - b[0]);
  const waiting = ordered.filter(([, c]) => !c.bestDone);
  if (!waiting.length) { maybePolish(session); return; }
  const group = []; let bytes = 0;
  for (const [seq, chunk] of waiting) {
    if (group.length && (group[group.length - 1][0] !== seq - 1 || !chunk.pcm || bytes + chunk.pcm.length > REFINE_MAX_SECONDS * PCM_RATE)) break;
    group.push([seq, chunk]); bytes += chunk.pcm?.length || 0;
    if (!chunk.pcm) break; // non-WAV chunks are refined alone
  }
  const enough = session.finished || bytes >= REFINE_MIN_SECONDS * PCM_RATE || group.length < waiting.length;
  if (!enough) return;
  session.refining = true;
  const first = group[0][1];
  const audio = first.pcm ? wavFile(Buffer.concat(group.map(([, c]) => c.pcm))) : first.audio;
  const extension = first.pcm ? 'wav' : first.extension;
  const before = ordered.filter(([seq]) => seq < group[0][0]).map(([, c]) => chunkText(c)).join(' ').slice(-300);
  (async () => {
    const best = await modelFor('best');
    if (!best || best === MODELS.fast || !(await hasModel(MODELS.fast))) return null;
    return withTempFile(audio, extension, (path) => transcribeFile(path, { prompt: before, allowEmpty: true, quality: 'best' }));
  })().then((result) => {
    if (result) group.forEach(([, c], index) => { c.best = index === 0 ? result.text : ''; });
  }).catch(() => { /* keep the live text */ }).finally(() => {
    session.refinedSeconds = (session.refinedSeconds || 0) + group.reduce((sum, [, c]) => sum + (c.pcm ? c.pcm.length / 32000 : 0), 0);
    group.forEach(([, c]) => { c.bestDone = true; c.audio = null; c.pcm = null; });
    session.refining = false;
    scheduleRefine(session);
    maybePolish(session);
  });
}

export function addVoiceChunk(id, body) {
  const session = requireSession(id);
  const seq = Number(body?.seq);
  if (!Number.isInteger(seq) || seq < 0 || seq >= MAX_CHUNKS) throw error('Trecho de áudio inválido.');
  if (session.chunks.has(seq)) return { seq };
  const { audio, extension } = decodeAudio(body);
  const chunk = { fast: null, best: null, fastDone: false, bestDone: false, error: '', audio, extension, pcm: extension === 'wav' ? wavPcm(audio) : null };
  session.chunks.set(seq, chunk);
  if (body.final === true) session.finished = true;
  const context = () => sessionText(session).slice(-300);
  session.fastChain = session.fastChain.then(() => withTempFile(audio, extension, (path) => transcribeFile(path, { prompt: context(), allowEmpty: true, quality: 'fast' })))
    .then((r) => { chunk.fast = r.text; }).catch((e) => { chunk.error = e.message; }).finally(() => { chunk.fastDone = true; scheduleRefine(session); });
  return { seq };
}

/** The phone marks the end even when the last chunk was already sent. */
export function finishVoiceSession(id) {
  const session = requireSession(id);
  session.finished = true;
  scheduleRefine(session);
  return getVoiceSession(id);
}

export function getVoiceSession(id) {
  const session = requireSession(id);
  const list = [...session.chunks.values()];
  const seconds = list.reduce((sum, c) => sum + (c.pcm ? c.pcm.length / 32000 : 0), 0) + (session.refinedSeconds || 0);
  return {
    id, finished: session.finished, duration: seconds,
    phase: list.some((c) => !c.fastDone) ? 'live' : list.some((c) => !c.bestDone) ? 'refine' : session.polishing ? 'polish' : 'done',
    pending: list.filter((c) => !c.fastDone).length, // live text still missing
    // Accurate text (and the final cleanup) still missing.
    refining: list.filter((c) => !c.bestDone).length + (session.polishing || (session.finished && polisher && session.polished == null && list.length && list.every((c) => c.bestDone)) ? 1 : 0),
    errors: list.map((c) => c.error).filter(Boolean),
    text: session.polished ?? sessionText(session),
  };
}

export function closeVoiceSession(id) { sessions.delete(id); return { closed: true }; }
