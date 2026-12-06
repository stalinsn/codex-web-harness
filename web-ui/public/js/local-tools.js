// Local tools on the web (parity with the Android app): tools center, natural voice ("Ouvir"),
// quote/copy on answers, conversation summaries and meaning-based search, image kit and image
// generation, streaming dictation with instant preview + refine shimmer, and meeting minutes.
// Everything runs on the VPS (no AI credits). The module decorates the existing UI.
import { api } from './api.js';
import { PREFIX } from './config.js';
import { addFiles } from './composer.js';
import { $, toast } from './dom.js';
import { markdown } from './markdown.js';
import { state } from './state.js';

const esc = (value) => String(value ?? '').replace(/[&<>"']/gu, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ago = (ms) => { const s = Math.max(0, (Date.now() - ms) / 1000); return s < 60 ? 'agora' : s < 3600 ? `há ${Math.floor(s / 60)} min` : s < 86400 ? `há ${Math.floor(s / 3600)} h` : `há ${Math.floor(s / 86400)} d`; };
const fmtMs = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };

// ───────────────────────── Generic dialog ─────────────────────────
function dialog(title, { wide = false } = {}) {
  const el = document.createElement('dialog');
  el.className = `lt-dialog${wide ? ' wide' : ''}`;
  el.innerHTML = `<div class="lt-dialog-head"><strong></strong><button type="button" class="lt-close" aria-label="Fechar">×</button></div><div class="lt-dialog-body"></div>`;
  el.querySelector('strong').textContent = title;
  el.querySelector('.lt-close').addEventListener('click', () => el.close());
  el.addEventListener('close', () => el.remove());
  el.addEventListener('click', (event) => { if (event.target === el) el.close(); });
  document.body.append(el);
  el.showModal();
  return { el, body: el.querySelector('.lt-dialog-body') };
}

/** The app's own confirmation (design system: no browser alert/confirm). Resolves true/false. */
function ask(message, okLabel = 'Confirmar') {
  return new Promise((resolve) => {
    const { el, body } = dialog('Confirmar');
    let answered = false;
    const done = (value) => { if (answered) return; answered = true; resolve(value); el.close(); };
    body.innerHTML = `<p>${esc(message)}</p>`;
    const row = document.createElement('div'); row.className = 'lt-row'; row.style.justifyContent = 'flex-end';
    row.append(button('Cancelar', () => done(false)), button(okLabel, () => done(true), { primary: true }));
    body.append(row);
    el.addEventListener('close', () => { if (!answered) { answered = true; resolve(false); } });
  });
}

function button(label, onClick, { primary = false, small = false } = {}) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = `lt-btn${primary ? ' primary' : ''}${small ? ' small' : ''}`; b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function insertIntoComposer(text) {
  const input = $('#messageInput'); if (!input) return;
  input.value = input.value.trim() ? `${input.value}\n\n${text}` : text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

async function attachUrl(url, name) {
  const blob = await (await fetch(url, { credentials: 'same-origin' })).blob();
  await addFiles([new File([blob], name, { type: blob.type || 'image/png' })]);
  toast('Imagem anexada à próxima mensagem.');
}

// ───────────────────────── Natural voice ─────────────────────────
const voice = { session: 0, audio: null, playing: false, button: null };

function speechChunks(text) {
  const sentences = text.split(/(?<=[.!?…:;])\s+|\n+/u).map((s) => s.trim()).filter(Boolean);
  const out = []; let current = '';
  for (const s of sentences) {
    const limit = out.length ? 350 : 140;
    if (current && current.length + s.length > limit) { out.push(current); current = ''; }
    if (s.length > 350) for (let i = 0; i < s.length; i += 350) out.push(s.slice(i, i + 350)); else current = current ? `${current} ${s}` : s;
  }
  if (current) out.push(current);
  return out.slice(0, 60);
}

function plainForSpeech(md) {
  return String(md).replace(/```[\s\S]*?```/gu, ' Há um bloco de código. ').replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, ' link ').replace(/`([^`]*)`/gu, '$1').replace(/^[#>*\s-]+/gmu, '').replace(/\*\*/gu, '').replace(/\*/gu, '').trim();
}

function stopSpeaking() {
  voice.session += 1; voice.playing = false;
  if (voice.audio) { voice.audio.pause(); voice.audio = null; }
  if (voice.button) { voice.button.textContent = '🔊 Ouvir'; voice.button = null; }
}

async function speak(md, btn) {
  if (voice.playing && voice.button === btn) { stopSpeaking(); return; }
  stopSpeaking();
  const text = plainForSpeech(md); if (!text) return;
  const session = voice.session; voice.playing = true; voice.button = btn; if (btn) btn.textContent = '■ Parar';
  const parts = speechChunks(text);
  const fetchPart = (i) => i < parts.length ? fetch(`${PREFIX}/api/tts?text=${encodeURIComponent(parts[i])}`, { credentials: 'same-origin' }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); }) : null;
  let next = fetchPart(0);
  for (let i = 0; i < parts.length && session === voice.session; i += 1) {
    let blob;
    try { blob = await next; } catch (error) {
      if (i === 0 && 'speechSynthesis' in window) { toast(`Voz natural indisponível (${error.message}); usando a do navegador.`); const u = new SpeechSynthesisUtterance(text); u.lang = 'pt-BR'; speechSynthesis.speak(u); }
      break;
    }
    next = fetchPart(i + 1); // prefetch while this part plays
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url); voice.audio = audio;
    await new Promise((resolve) => { audio.onended = resolve; audio.onerror = resolve; audio.play().catch(resolve); });
    URL.revokeObjectURL(url);
  }
  if (session === voice.session) stopSpeaking();
}

// ───────────────────────── Answer actions ─────────────────────────
function decorateMessage(row) {
  if (row.dataset.ltDecorated || !row.classList.contains('assistant') || row.dataset.finalAnswer === 'false') return;
  const meta = row.querySelector('.message-meta'); const content = row.querySelector('.message-content');
  if (!meta || !content) return;
  row.dataset.ltDecorated = '1';
  const bar = document.createElement('span'); bar.className = 'lt-answer-actions';
  const text = () => content.innerText.trim();
  const listen = button('🔊 Ouvir', () => speak(text(), listen), { small: true });
  bar.append(listen,
    button('❝ Citar', () => insertIntoComposer(`${text().split('\n').filter(Boolean).slice(0, 4).map((l) => `> ${l.slice(0, 200)}`).join('\n')}\n\n`), { small: true }),
    button('⧉ Copiar', () => navigator.clipboard.writeText(text()).then(() => toast('Resposta copiada.')), { small: true }));
  meta.append(bar);
}

// ───────────────────────── Summaries in the conversation list ─────────────────────────
function decorateThreadRow(row) {
  const thread = state.threads?.find((t) => t.id === row.dataset.threadId);
  const summary = thread?.localSummary;
  if (!summary || row.querySelector('.lt-thread-summary')) return;
  const line = document.createElement('span'); line.className = 'lt-thread-summary';
  line.textContent = [summary.tags?.map((t) => `#${t}`).join(' '), summary.summary].filter(Boolean).join(' · ');
  line.title = summary.summary || '';
  row.querySelector('.thread-item')?.append(line);
}

// ───────────────────────── Meaning-based search ─────────────────────────
let searchTimer = 0;
function semanticSearch(query) {
  let box = $('#ltSemantic');
  if (!box) { box = document.createElement('div'); box.id = 'ltSemantic'; box.className = 'lt-semantic'; $('#threadList')?.before(box); }
  box.replaceChildren();
  if (query.length < 3) return;
  box.innerHTML = '<p class="lt-muted">Buscando pelo significado…</p>';
  api(`/api/local-tools/search?q=${encodeURIComponent(query)}&limit=6`).then(({ results }) => {
    if ($('#threadSearch')?.value.trim() !== query) return;
    box.innerHTML = `<div class="lt-caption">Pelo significado</div>${results.length ? '' : '<p class="lt-muted">Nada parecido nas conversas indexadas.</p>'}`;
    for (const r of results) {
      const item = document.createElement('button'); item.type = 'button'; item.className = 'lt-semantic-item';
      item.innerHTML = `<strong>${esc(r.title || 'Conversa')}</strong><span>${esc(r.snippet)}</span>`;
      item.addEventListener('click', () => {
        const row = document.querySelector(`.thread-row[data-thread-id="${CSS.escape(r.threadId)}"] .thread-item`);
        if (row) row.click(); else { location.hash = `thread=${r.threadId}`; location.reload(); }
      });
      box.append(item);
    }
  }).catch(() => { box.replaceChildren(); });
}

// ───────────────────────── Image kit ─────────────────────────
const OP_LABEL = { 'remove-bg': 'Removendo o fundo', upscale: 'Ampliando 4×', ocr: 'Lendo o texto', generate: 'Gerando a imagem' };

async function blobToBase64(blob) {
  const data = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = reject; r.readAsDataURL(blob); });
  return data.split(',')[1];
}

async function runJob(start, op) {
  const { el, body } = dialog(OP_LABEL[op] || 'Processando');
  body.innerHTML = '<p class="lt-status">Na fila…</p><progress max="100"></progress><p class="lt-muted">Rodando na sua VPS, sem gastar créditos.</p>';
  const status = body.querySelector('.lt-status'); const bar = body.querySelector('progress');
  try {
    let job = await start();
    while (['queued', 'running'].includes(job.status) && el.open) {
      await sleep(800);
      job = await api(`/api/local-tools/image/${job.id}`);
      const p = Math.round((job.progress || 0) * 100);
      status.textContent = job.status === 'queued' ? 'Na fila…' : `${OP_LABEL[op]}… ${p ? `${p}%` : ''}`;
      if (p) bar.value = p; else bar.removeAttribute('value');
    }
    if (!el.open) return;
    el.close();
    if (job.status !== 'completed') { toast(job.error || 'Não deu certo.', 'error'); return; }
    if (op === 'ocr') showOcr(job.result.text || '');
    else showResult(`${PREFIX}${job.result.apiPath}`, `${op === 'generate' ? 'Gerada' : op === 'upscale' ? 'Ampliada 4×' : 'Sem fundo'} · ${job.result.width}×${job.result.height} px`);
  } catch (error) { if (el.open) el.close(); toast(error.message, 'error'); }
}

function imageTool(op, src, quality = 'fast') {
  runJob(async () => {
    const blob = await (await fetch(src, { credentials: 'same-origin' })).blob();
    return api('/api/local-tools/image', { method: 'POST', body: JSON.stringify({ op, quality, name: 'imagem.png', data: await blobToBase64(blob) }) });
  }, op);
}

function toolButtons(src, { result = false } = {}) {
  const bar = document.createElement('div'); bar.className = 'lt-image-tools';
  if (result) {
    bar.append(button('＋ Anexar à mensagem', () => attachUrl(src, 'imagem-gerada.png').catch((e) => toast(e.message, 'error')), { primary: true }));
    const a = document.createElement('a'); a.className = 'lt-btn'; a.textContent = '⤓ Baixar'; a.href = src; a.download = 'imagem.png'; bar.append(a);
  }
  bar.append(button('✂ Remover fundo', () => imageTool('remove-bg', src)), button('✂ Recorte fino', () => imageTool('remove-bg', src, 'fine')),
    button('⤢ Ampliar 4×', () => imageTool('upscale', src)), button('Aa Ler texto', () => imageTool('ocr', src)));
  return bar;
}

function showResult(src, caption) {
  const { body } = dialog(caption, { wide: true });
  body.innerHTML = `<img class="lt-result-image" alt="${esc(caption)}" src="${esc(src)}">`;
  body.append(toolButtons(src, { result: true }));
}

function showOcr(text) {
  const { el, body } = dialog('Texto da imagem');
  if (!text.trim()) { body.innerHTML = '<p class="lt-muted">Não encontrei texto nesta imagem.</p>'; return; }
  const pre = document.createElement('pre'); pre.className = 'lt-pre'; pre.textContent = text; body.append(pre);
  const row = document.createElement('div'); row.className = 'lt-row';
  row.append(button('Copiar', () => navigator.clipboard.writeText(text).then(() => toast('Texto copiado.'))), button('Colocar na mensagem', () => { el.close(); insertIntoComposer(text); }, { primary: true }));
  body.append(row);
}

function decorateImagePreview() {
  const dialogEl = $('#imagePreviewDialog'); if (!dialogEl || dialogEl.dataset.ltDecorated) return;
  dialogEl.dataset.ltDecorated = '1';
  const content = dialogEl.querySelector('.image-preview-content');
  new MutationObserver(() => {
    if (!dialogEl.open) return;
    content.querySelector('.lt-image-tools')?.remove();
    const src = $('#imagePreviewImage')?.src; if (src) content.append(toolButtons(src));
  }).observe(dialogEl, { attributes: true, attributeFilter: ['open'] });
}

function generateDialog() {
  const { el, body } = dialog('Gerar imagem (experimental)');
  body.innerHTML = `<p class="lt-muted">Roda na sua VPS (SD-Turbo): bom para rascunhos de ícones, ilustrações e ideias. Descreva em português; o assistente local prepara o pedido. ~30 s a 1 min.</p>
    <textarea class="lt-input" rows="3" placeholder="Ex.: ícone minimalista de foguete roxo, fundo branco"></textarea>
    <div class="lt-row lt-sizes"></div>`;
  let size = 512;
  const sizes = body.querySelector('.lt-sizes');
  const draw = () => { sizes.replaceChildren(...[[384, 'Rápido 384'], [512, 'Padrão 512'], [640, 'Maior 640']].map(([v, l]) => { const b = button(l, () => { size = v; draw(); }, { small: true }); if (v === size) b.classList.add('on'); return b; })); };
  draw();
  body.append(button('✦ Gerar', () => {
    const prompt = body.querySelector('textarea').value.trim();
    if (!prompt) { toast('Descreva a imagem.'); return; }
    el.close();
    runJob(() => api('/api/local-tools/generate', { method: 'POST', body: JSON.stringify({ prompt, size }) }), 'generate');
  }, { primary: true }));
  body.querySelector('textarea').focus();
}

// ───────────────────────── Streaming recorder (PCM 16 kHz → WAV chunks at pauses) ─────────────────────────
class StreamRecorder {
  constructor({ onChunk, onLevel = () => {}, maxSeconds = 15 * 60 }) {
    Object.assign(this, { onChunk, onLevel, maxSeconds });
    this.buffer = []; this.samples = 0; this.seq = 0; this.silentMs = 0; this.noise = 300; this.elapsed = 0; this.heard = false;
  }
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    this.ctx = new AudioContext();
    const source = this.ctx.createMediaStreamSource(this.stream);
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    const ratio = this.ctx.sampleRate / 16000;
    this.node.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      const out = new Int16Array(Math.floor(input.length / ratio));
      let sum = 0;
      for (let i = 0; i < out.length; i += 1) { const v = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)])); out[i] = v * 32767; sum += out[i] * out[i]; }
      const rms = Math.sqrt(sum / Math.max(1, out.length));
      this.noise = rms < this.noise ? this.noise * 0.9 + rms * 0.1 : this.noise * 0.995 + rms * 0.005;
      const speaking = rms > Math.max(400, this.noise * 2.5);
      const ms = (out.length / 16000) * 1000;
      if (speaking) { this.silentMs = 0; this.heard = true; } else this.silentMs += ms;
      this.elapsed += ms; this.onLevel(Math.min(1, rms / 6000));
      this.buffer.push(out); this.samples += out.length;
      const seconds = this.samples / 16000;
      if ((seconds >= 4 && this.silentMs >= 450) || seconds >= 25) this.#flush(false);
      if (this.elapsed >= this.maxSeconds * 1000) this.stop();
    };
    source.connect(this.node); this.node.connect(this.ctx.destination);
  }
  #flush(final) {
    const pcm = new Int16Array(this.samples); let offset = 0;
    for (const part of this.buffer) { pcm.set(part, offset); offset += part.length; }
    this.buffer = []; this.samples = 0;
    this.onChunk(this.seq, wav(pcm), final); this.seq += 1;
  }
  stop() { if (this.stopped) return; this.stopped = true; this.#close(); this.#flush(true); }
  cancel() { if (this.stopped) return; this.stopped = true; this.#close(); }
  #close() { this.node?.disconnect(); this.stream?.getTracks().forEach((t) => t.stop()); this.ctx?.close().catch(() => {}); }
}

function wav(pcm) {
  const buffer = new ArrayBuffer(44 + pcm.length * 2); const v = new DataView(buffer);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  new Int16Array(buffer, 44).set(pcm);
  return new Blob([buffer], { type: 'audio/wav' });
}

function voiceSession() {
  const s = { id: '', error: '', sent: 0, queue: Promise.resolve() };
  s.ready = api('/api/voice/sessions', { method: 'POST', body: '{}' }).then((r) => { s.id = r.id; }).catch((e) => { s.error = e.message; });
  s.send = (seq, blob, final) => {
    s.queue = s.queue.then(async () => {
      await s.ready; if (s.error || !s.id) return;
      try {
        await api(`/api/voice/sessions/${s.id}/chunks`, { method: 'POST', body: JSON.stringify({ seq, final, mime: 'audio/wav', data: await blobToBase64(blob) }) });
        if (final) await api(`/api/voice/sessions/${s.id}/finish`, { method: 'POST', body: '{}' });
        s.sent += 1;
      } catch (e) { s.error = e.message; }
    });
  };
  s.poll = () => (s.id ? api(`/api/voice/sessions/${s.id}`) : Promise.resolve(null));
  s.close = () => { if (s.id) api(`/api/voice/sessions/${s.id}`, { method: 'DELETE' }).catch(() => {}); };
  return s;
}

// ───────────────────────── Live dictation (Whisper + instant browser preview) ─────────────────────────
const dictation = { active: false };

function setShimmer(on) { $('#composerForm')?.classList.toggle('lt-shimmer', on); }

async function startDictation(btn) {
  if (dictation.active) { finishDictation(); return; }
  const input = $('#messageInput'); if (!input) return;
  const base = input.value.trim();
  const session = voiceSession();
  let lastShown = input.value; let edited = false;
  const put = (text) => {
    if (edited) return;
    if (input.value !== lastShown) { edited = true; return; }
    input.value = [base, text].filter(Boolean).join(' '); lastShown = input.value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const recorder = new StreamRecorder({ onChunk: (seq, blob, final) => session.send(seq, blob, final), onLevel: (l) => btn.style.setProperty('--lt-level', String(l)) });
  try { await recorder.start(); } catch (error) { toast(`Microfone indisponível: ${error.message}`, 'error'); return; }
  Object.assign(dictation, { active: true, recorder, session, btn });
  btn.classList.add('recording'); btn.textContent = '■ Concluir';
  // Instant preview from the browser's own recognizer (Chrome/Edge), replaced by Whisper at the end.
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let preview = ''; let committed = '';
  if (Recognition) {
    try {
      const rec = new Recognition(); rec.lang = 'pt-BR'; rec.continuous = true; rec.interimResults = true;
      rec.onresult = (event) => {
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          if (event.results[i].isFinal) committed = `${committed} ${event.results[i][0].transcript}`.trim(); else interim += event.results[i][0].transcript;
        }
        preview = `${committed} ${interim}`.trim(); if (dictation.active) put(preview);
      };
      rec.onend = () => { if (dictation.active && !dictation.finishing) try { rec.start(); } catch { /* ended */ } };
      rec.start(); dictation.preview = rec;
    } catch { /* preview not available */ }
  }
  dictation.timer = setInterval(async () => {
    if (!dictation.active) return;
    const data = await session.poll().catch(() => null);
    if (data && !preview && data.text) put(data.text);
  }, 1200);
  dictation.finish = async () => {
    dictation.finishing = true; clearInterval(dictation.timer);
    try { dictation.preview?.stop(); } catch { /* */ }
    recorder.stop();
    btn.disabled = true; btn.textContent = '⏳ Transcrevendo…';
    let data = null; let shimmer = false;
    const deadline = Date.now() + 150_000; // refine + cleanup can take ~1 min on a cold start
    while (Date.now() < deadline) {
      await sleep(700);
      data = await session.poll().catch(() => null);
      if (session.error) break;
      if (edited) break; // the user typed or sent: stop refining, keep their text
      if (data?.finished && !data.pending) {
        // Keep the instant browser preview on screen while the accurate pass runs (the quick pass is worse).
        if (!shimmer) { if (!(preview && data.refining)) put(data.text); btn.disabled = false; btn.textContent = '🎙 Ditar'; btn.classList.remove('recording'); dictation.active = false; }
        if (!data.refining) break;
        if (!shimmer) { shimmer = true; setShimmer(true); }
      }
    }
    if (data?.text && !edited && !data.refining) put(data.text);
    setShimmer(false); session.close();
    btn.disabled = false; btn.textContent = '🎙 Ditar'; btn.classList.remove('recording');
    Object.assign(dictation, { active: false, finishing: false, preview: null });
    if (session.error) toast(`Transcrição: ${session.error}`, 'error');
  };
}
function finishDictation() { dictation.finish?.(); }

// ───────────────────────── Meeting minutes ─────────────────────────
async function minutesRecorder() {
  const { el, body } = dialog('Ata de reunião');
  el.addEventListener('cancel', (event) => event.preventDefault());
  body.innerHTML = `<p class="lt-muted">Deixe esta aba aberta perto de quem fala. A transcrição acontece enquanto grava (até 2 h).</p>
    <div class="lt-minutes-timer">0:00</div><p class="lt-status">Conectando…</p>`;
  const timer = body.querySelector('.lt-minutes-timer'); const status = body.querySelector('.lt-status');
  const session = voiceSession();
  const recorder = new StreamRecorder({ onChunk: (seq, blob, final) => session.send(seq, blob, final), maxSeconds: 2 * 3600 });
  try { await recorder.start(); } catch (error) { el.close(); toast(`Microfone indisponível: ${error.message}`, 'error'); return; }
  const stop = button('■ Encerrar e gerar ata', () => finish(), { primary: true });
  const cancel = button('Cancelar gravação', async () => { if (await ask('Descartar a gravação desta reunião?', 'Descartar')) { recorder.cancel(); session.close(); clearInterval(tick); el.close(); } });
  const row = document.createElement('div'); row.className = 'lt-row'; row.append(stop, cancel); body.append(row);
  const tick = setInterval(() => {
    const s = Math.floor(recorder.elapsed / 1000);
    timer.textContent = s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    status.textContent = session.error ? `Problema de conexão: ${session.error}` : `Gravando · ${session.sent} trecho(s) enviados para transcrição`;
    if (recorder.stopped && !finishing) finish();
  }, 500);
  let finishing = false;
  async function finish() {
    if (finishing) return; finishing = true; clearInterval(tick);
    recorder.stop(); stop.disabled = true; stop.textContent = 'Gerando a ata…'; cancel.remove();
    try {
      await session.queue; await session.ready;
      if (!session.id) throw new Error(session.error || 'A gravação não chegou ao servidor.');
      let job = await api('/api/local-tools/minutes', { method: 'POST', body: JSON.stringify({ sessionId: session.id }) });
      while (!['completed', 'failed'].includes(job.status)) {
        status.textContent = `${job.progress || (job.status === 'transcribing' ? 'Terminando a transcrição…' : 'Escrevendo a ata…')} — pode fechar: a ata fica salva em Ferramentas locais.`;
        await sleep(2000);
        job = await api(`/api/local-tools/minutes/jobs/${job.id}`);
      }
      if (job.status !== 'completed') throw new Error(job.error || 'Não consegui gerar a ata.');
      el.close(); showMinutes(await api(`/api/local-tools/minutes/${job.minutesId}`));
    } catch (error) { status.textContent = error.message; stop.textContent = 'Falhou'; }
  }
}

function showMinutes(data) {
  const { el, body } = dialog(data.title || 'Ata', { wide: true });
  body.innerHTML = `<div class="lt-markdown">${markdown(data.markdown)}</div>`;
  const row = document.createElement('div'); row.className = 'lt-row';
  row.append(button('Copiar', () => navigator.clipboard.writeText(data.markdown).then(() => toast('Ata copiada.'))),
    button('Baixar .md', () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([data.markdown], { type: 'text/markdown' })); a.download = `${(data.title || 'ata').replace(/[^\w-]+/gu, '-')}.md`; a.click(); }),
    button('Levar para a conversa', () => { el.close(); insertIntoComposer(data.markdown); }, { primary: true }),
    button('Ver transcrição', () => { const d = dialog('Transcrição'); const pre = document.createElement('pre'); pre.className = 'lt-pre'; pre.textContent = data.transcript; d.body.append(pre); }));
  body.append(row);
}

// ───────────────────────── Conversation summary (whole conversation, saved, incremental) ─────────────────────────
function summaryDialog(threadId = state.selectedThreadId) {
  if (!threadId) { toast('Abra uma conversa primeiro.'); return; }
  const { el, body } = dialog('Resumo da conversa', { wide: true });
  body.innerHTML = '<p class="lt-muted lt-meta">Consultando…</p><progress hidden></progress><div class="lt-markdown"></div><div class="lt-row"></div>';
  const meta = body.querySelector('.lt-meta'); const bar = body.querySelector('progress'); const content = body.querySelector('.lt-markdown'); const row = body.querySelector('.lt-row');
  let markdownText = '';
  const action = button('Gerar resumo completo', () => start(), { primary: true });
  row.append(action, button('Copiar', () => markdownText && navigator.clipboard.writeText(markdownText).then(() => toast('Resumo copiado.'))));
  async function poll(jobId) {
    bar.hidden = false; action.disabled = true; action.textContent = 'Gerando…';
    while (el.open) {
      const job = await api(`/api/local-tools/summaries/jobs/${jobId}`).catch((e) => ({ status: 'failed', error: e.message }));
      if (job.status === 'running') { meta.textContent = `${job.progress || 'Gerando…'} — pode fechar: o resumo continua e fica salvo.`; await sleep(2000); continue; }
      if (job.status === 'completed') return load();
      bar.hidden = true; action.disabled = false; action.textContent = 'Tentar de novo'; meta.textContent = job.error || 'Não deu certo.'; return;
    }
  }
  let force = false;
  async function start() { const { job } = await api(`/api/local-tools/summaries/${threadId}`, { method: 'POST', body: JSON.stringify({ force }) }).catch((e) => { meta.textContent = e.message; return {}; }); if (job) poll(job.id); }
  async function load() {
    const data = await api(`/api/local-tools/summaries/${threadId}`).catch((e) => ({ error: e.message }));
    if (!el.open) return;
    if (data.error) { meta.textContent = data.error; return; }
    const d = data.digest || {}; markdownText = d.markdown || '';
    bar.hidden = true; action.disabled = false;
    if (markdownText) {
      content.innerHTML = markdown(markdownText);
      meta.textContent = `Atualizado ${ago(d.updatedAt)} · ${d.turnCount} mensagens lidas${d.newTurns ? ` · ${d.newTurns} nova(s) desde então` : ''}`;
      action.textContent = d.newTurns ? 'Atualizar (lê só o que é novo)' : 'Refazer o resumo';
      force = !d.newTurns;
    } else {
      content.textContent = data.summary?.summary || '';
      meta.textContent = 'O resumo completo lê a conversa inteira com o assistente local (grátis). Em conversas longas pode levar alguns minutos — você pode fechar e voltar depois.';
    }
    if (d.job?.status === 'running') poll(d.job.id);
  }
  load();
}

// ───────────────────────── Tools center ─────────────────────────
async function center() {
  const { el, body } = dialog('Ferramentas locais', { wide: true });
  body.innerHTML = '<p class="lt-muted">Carregando…</p>';
  const save = async (patch) => { await api('/api/local-tools/settings', { method: 'POST', body: JSON.stringify(patch) }); render(); };
  async function render() {
    const data = await api('/api/local-tools').catch((e) => ({ error: e.message }));
    if (!el.open) return;
    if (data.error) { body.innerHTML = `<p class="lt-error">${esc(data.error)}</p>`; return; }
    const s = data.settings; const on = (k) => s.enabled?.[k] !== false;
    body.innerHTML = `<p class="lt-muted">Modelos que rodam na sua VPS: grátis, sem gastar créditos de IA. Carregam quando usados e liberam a memória depois.</p>
      <div class="lt-caption">Preferência para os agentes</div><div class="lt-row lt-mode"></div>
      <p class="lt-muted">${s.mode === 'qualidade' ? 'Claude e Codex fazem eles mesmos; usam as ferramentas locais só se você pedir (“usa o local”).' : 'Para tarefas simples, Claude e Codex preferem as ferramentas locais. Diga “capricha” para que façam eles mesmos.'}</p>
      <div class="lt-tools"></div>
      <div class="lt-row lt-quick"></div>
      <div class="lt-caption">Atas recentes</div><div class="lt-minutes"></div>
      <div class="lt-caption">Automações</div><div class="lt-toggles"></div>
      <div class="lt-caption">Uso recente</div><div class="lt-activity"></div>`;
    const mode = body.querySelector('.lt-mode');
    for (const [v, l] of [['economico', 'Econômico'], ['qualidade', 'Qualidade']]) { const b = button(l, () => save({ mode: v }), { small: true }); if (s.mode === v || (!s.mode && v === 'economico')) b.classList.add('on'); mode.append(b); }
    const tools = body.querySelector('.lt-tools');
    for (const t of data.tools) {
      const card = document.createElement('div'); card.className = 'lt-card';
      const stateText = t.available === false ? 'Indisponível' : t.state === 'ready' ? `Carregado · ${t.ramMb} MB` : t.state === 'loading' ? 'Carregando…' : t.id === 'voice' ? (t.model || 'Pronto') : 'Parado';
      card.innerHTML = `<div class="lt-card-head"><span class="lt-dot ${t.available === false ? 'off' : t.state}"></span><strong>${esc(t.label)}</strong><small>${esc(stateText)}</small></div><p class="lt-muted">${esc(t.description)}</p>`;
      if (t.id === 'assistant') {
        const row = document.createElement('div'); row.className = 'lt-row';
        for (const m of data.models) { const b = button(m.label, () => save({ assistantModel: m.id }), { small: true }); if (s.assistantModel === m.id) b.classList.add('on'); row.append(b); }
        if (t.state !== 'idle') row.append(button('Liberar memória', () => api('/api/local-tools/unload', { method: 'POST', body: '{}' }).then(render), { small: true }));
        card.append(row);
      }
      if (t.id === 'tts') {
        const voices = document.createElement('div'); voices.className = 'lt-row';
        for (const v of data.voices || []) { const b = button(v.label, () => save({ tts: { voice: v.id } }), { small: true }); if (s.tts?.voice === v.id) b.classList.add('on'); voices.append(b); }
        const speeds = document.createElement('div'); speeds.className = 'lt-row';
        for (const sp of [0.9, 1.0, 1.1, 1.25, 1.4]) { const b = button(`${sp}×`, () => save({ tts: { speed: sp } }), { small: true }); if (Math.abs((s.tts?.speed ?? 1.1) - sp) < 0.01) b.classList.add('on'); speeds.append(b); }
        const sample = button('▶ Ouvir amostra', () => speak('Olá! Esta é a voz natural do Harness, gerada no seu servidor. Pronto, a atualização foi publicada.', sample), { small: true });
        card.append(voices, speeds, sample);
      }
      if (t.id === 'search') {
        const info = document.createElement('p'); info.className = 'lt-muted'; info.textContent = `${t.indexed || 0} conversas indexadas · ${t.chunks || 0} trechos${t.backfilling ? ' · atualizando…' : ''}`;
        card.append(info, button('Atualizar índice agora', () => api('/api/local-tools/reindex', { method: 'POST', body: '{}' }).then(() => toast('Indexando em segundo plano.')), { small: true }));
      }
      tools.append(card);
    }
    body.querySelector('.lt-quick').append(button('🎙 Gravar ata de reunião', () => { el.close(); minutesRecorder(); }, { primary: true }), button('✦ Gerar imagem', () => { el.close(); generateDialog(); }));
    const minutesBox = body.querySelector('.lt-minutes');
    api('/api/local-tools/minutes').then(({ items }) => {
      minutesBox.innerHTML = items.length ? '' : '<p class="lt-muted">Nenhuma ata ainda.</p>';
      for (const m of items.slice(0, 8)) { const b = button(`📝 ${m.title} · ${ago(m.createdAt)}`, () => api(`/api/local-tools/minutes/${m.id}`).then(showMinutes), { small: true }); b.classList.add('lt-list-item'); minutesBox.append(b); }
    }).catch(() => {});
    const toggles = body.querySelector('.lt-toggles');
    for (const [k, title, note] of [['assistant', 'Assistente local', 'liga/desliga todas as tarefas do assistente'], ['summaries', 'Resumos e etiquetas', 'aparecem na lista de conversas'], ['autoTitles', 'Títulos automáticos', 'só para conversas sem nome'], ['voiceCleanup', 'Limpar transcrição de voz', 'pontua e tira “é, né…”'], ['tts', 'Voz natural', 'botão Ouvir'], ['search', 'Busca por significado', 'indexa as conversas'], ['image', 'Kit de imagem', 'remover fundo, ampliar, ler texto, gerar'], ['mcp', 'Disponível para Claude e Codex', 'eles podem chamar as ferramentas locais']]) {
      const label = document.createElement('label'); label.className = 'lt-toggle';
      label.innerHTML = `<input type="checkbox" ${on(k) ? 'checked' : ''}><span><strong>${esc(title)}</strong><small>${esc(note)}</small></span>`;
      label.querySelector('input').addEventListener('change', (event) => save({ enabled: { [k]: event.target.checked } }));
      toggles.append(label);
    }
    body.querySelector('.lt-activity').innerHTML = data.activity.length ? data.activity.slice(0, 10).map((a) => `<div class="${a.ok === false ? 'lt-error' : 'lt-muted'}">${a.ok === false ? '✕' : '✓'} ${esc(a.task)} · ${fmtMs(a.ms || 0)} · ${ago(a.at)}</div>`).join('') : '<p class="lt-muted">Nada ainda.</p>';
  }
  render();
}

// ───────────────────────── Boot ─────────────────────────
export function initLocalTools() {
  // Tools center entry: a card at the top of the inspector.
  const inspector = $('#inspectorSummary');
  if (inspector && !$('#ltCenterCard')) {
    const card = document.createElement('section'); card.className = 'inspector-card lt-center-card'; card.id = 'ltCenterCard';
    card.append(button('✦ Ferramentas locais', center, { primary: true }), button('📄 Resumo', () => summaryDialog(), { small: true }), button('🧩 Skills', () => skillsManager(), { small: true }), button('🎙 Ata', minutesRecorder, { small: true }), button('✦ Imagem', generateDialog, { small: true }));
    inspector.after(card);
  }
  // Live dictation button next to the existing recorder.
  const voiceInput = $('#voiceInput');
  if (voiceInput && !$('#ltDictate')) {
    const dict = document.createElement('button'); dict.type = 'button'; dict.id = 'ltDictate'; dict.className = 'composer-tool lt-dictate'; dict.textContent = '🎙 Ditar';
    dict.title = 'Ditado ao vivo: as palavras aparecem enquanto você fala; o Whisper corrige ao terminar';
    dict.addEventListener('click', () => startDictation(dict));
    voiceInput.after(dict);
  }
  decorateImagePreview();
  const messages = $('#messages');
  if (messages) {
    const run = () => messages.querySelectorAll('.message.assistant:not([data-lt-decorated])').forEach(decorateMessage);
    new MutationObserver(() => requestAnimationFrame(run)).observe(messages, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-final-answer'] });
    run();
  }
  const list = $('#threadList');
  if (list) {
    const run = () => list.querySelectorAll('.thread-row').forEach(decorateThreadRow);
    new MutationObserver(() => requestAnimationFrame(run)).observe(list, { childList: true, subtree: true });
    run();
  }
  $('#threadSearch')?.addEventListener('input', (event) => { clearTimeout(searchTimer); const q = event.target.value.trim(); searchTimer = setTimeout(() => semanticSearch(q), 600); });
  $('#clearThreadSearch')?.addEventListener('click', () => $('#ltSemantic')?.replaceChildren());
}

// ───────────────────────── Skills manager (review before install) ─────────────────────────
const RISK = { none: ['Sem alertas', 'ok'], low: ['Risco baixo', 'low'], medium: ['Risco médio', 'medium'], high: ['Risco alto', 'high'] };
const STATUS = { pending: 'Aguardando revisão', approved: 'Ativa', disabled: 'Desativada' };
const TARGETS = [['claude', 'Claude'], ['codex', 'Codex'], ['others', 'Outros (Antigravity…)']];

export async function skillsManager() {
  const { el, body } = dialog('Skills', { wide: true });
  body.innerHTML = `<p class="lt-muted">Skills são instruções especializadas (e às vezes scripts) que os agentes seguem. Toda skill importada fica em <strong>quarentena</strong> até você revisar e aprovar.</p>
    <div class="lt-caption">Importar</div>
    <div class="lt-row"><input class="lt-input lt-gh" placeholder="Link do GitHub: https://github.com/dono/repo/tree/main/pasta" style="flex:1"><span class="lt-gh-btn"></span></div>
    <div class="lt-row lt-import-more"></div>
    <div class="lt-caption">Biblioteca</div><div class="lt-skill-list"><p class="lt-muted">Carregando…</p></div>
    <div class="lt-caption">Já instaladas nas contas</div><p class="lt-muted">Skills que o Claude e o Codex já têm (da nuvem da conta ou instaladas à mão). Cada plataforma só usa as suas; trazer para a biblioteca permite levar uma skill para os outros agentes — com revisão.</p><div class="lt-discover"><p class="lt-muted">Procurando…</p></div>`;
  const gh = body.querySelector('.lt-gh');
  const imported = (list) => { toast(`${list.length} skill(s) importada(s) — revise antes de ativar.`); render(); if (list.length === 1) review(list[0].id, render); };
  body.querySelector('.lt-gh-btn').append(button('Importar', async (event) => {
    const b = event.target; b.disabled = true; b.textContent = 'Baixando…';
    try { imported((await api('/api/skills/import', { method: 'POST', body: JSON.stringify({ type: 'github', url: gh.value.trim() }) })).skills); gh.value = ''; }
    catch (error) { toast(error.message, 'error'); } finally { b.disabled = false; b.textContent = 'Importar'; }
  }, { primary: true }));
  const zip = document.createElement('input'); zip.type = 'file'; zip.accept = '.zip'; zip.hidden = true;
  zip.addEventListener('change', async () => {
    const file = zip.files[0]; zip.value = ''; if (!file) return;
    try { imported((await api('/api/skills/import', { method: 'POST', body: JSON.stringify({ type: 'zip', name: file.name, data: await blobToBase64(file) }) })).skills); } catch (error) { toast(error.message, 'error'); }
  });
  body.querySelector('.lt-import-more').append(zip, button('📦 Arquivo .zip', () => zip.click(), { small: true }), button('✎ Colar ou escrever SKILL.md', () => pasteSkill(imported), { small: true }), button('↻ Sincronizar agentes', () => api('/api/skills/sync', { method: 'POST', body: '{}' }).then(() => toast('Skills sincronizadas.')), { small: true }));
  async function render() {
    const box = body.querySelector('.lt-skill-list');
    const { skills } = await api('/api/skills').catch((e) => ({ skills: [], error: e.message }));
    if (!el.open) return;
    box.replaceChildren();
    if (!skills.length) { box.innerHTML = '<p class="lt-muted">Nenhuma skill ainda. Importe do GitHub, de um .zip ou cole um SKILL.md.</p>'; return; }
    for (const s of skills) {
      const card = document.createElement('div'); card.className = `lt-card lt-skill ${s.status}`;
      const [riskLabel, riskClass] = RISK[s.risk.level] || RISK.none;
      const where = s.status === 'approved' ? TARGETS.filter(([k]) => s.targets?.[k]).map(([, l]) => l).join(', ') || 'nenhum agente' : '';
      card.innerHTML = `<div class="lt-card-head"><strong>${esc(s.name)}</strong><span class="lt-badge ${s.status}">${STATUS[s.status]}</span><span class="lt-badge risk-${riskClass}">${riskLabel}</span></div>
        <p class="lt-muted">${esc(s.description || 'Sem descrição.')}</p>
        <p class="lt-muted">${s.source?.type === 'github' ? `GitHub · ${esc(s.source.url.replace('https://github.com/', ''))}${s.source.path ? `/${esc(s.source.path)}` : ''} @ ${esc((s.source.commit || '').slice(0, 7))}` : s.source?.type === 'zip' ? `Arquivo ${esc(s.source.name || '.zip')}` : 'Criada/colada no Harness'} · ${s.files.length} arquivo(s)${where ? ` · em: ${esc(where)}` : ''}</p>`;
      const row = document.createElement('div'); row.className = 'lt-row';
      row.append(button(s.status === 'pending' ? '🔍 Revisar e aprovar' : 'Ver detalhes', () => review(s.id, render), { primary: s.status === 'pending', small: true }));
      if (s.status === 'approved') row.append(button('Desativar', () => api(`/api/skills/${s.id}/status`, { method: 'POST', body: JSON.stringify({ status: 'disabled' }) }).then(render), { small: true }));
      if (s.status === 'disabled') row.append(button('Reativar', () => api(`/api/skills/${s.id}/status`, { method: 'POST', body: JSON.stringify({ status: 'approved' }) }).then(render).catch((e) => toast(e.message, 'error')), { small: true }));
      if (s.source?.type === 'github') row.append(button('Procurar atualização', async () => {
        try { const r = await api(`/api/skills/${s.id}/check-update`, { method: 'POST', body: '{}' }); if (r.upToDate) toast('Já está na versão mais recente.'); else reviewUpdate(s, render); } catch (e) { toast(e.message, 'error'); }
      }, { small: true }));
      if (s.update) row.append(button('⬆ Atualização disponível', () => reviewUpdate(s, render), { small: true }));
      row.append(button('Remover', async () => { if (await ask(`Remover a skill "${s.name}" da biblioteca e de todos os agentes?`, 'Remover')) api(`/api/skills/${s.id}`, { method: 'DELETE' }).then(render); }, { small: true }));
      card.append(row); box.append(card);
    }
  }
  render();
  discover();
  async function discover() {
    const box = body.querySelector('.lt-discover');
    const data = await api('/api/skills/discover').catch((e) => ({ error: e.message }));
    if (!el.open) return;
    if (data.error) { box.innerHTML = `<p class="lt-error">${esc(data.error)}</p>`; return; }
    box.replaceChildren();
    const agentName = { claude: 'Claude', codex: 'Codex' };
    for (const s of data.skills) {
      const card = document.createElement('div'); card.className = 'lt-card';
      card.innerHTML = `<div class="lt-card-head"><strong>${esc(s.name)}</strong><span class="lt-badge">${agentName[s.agent] || s.agent}</span>${s.inLibrary ? '<span class="lt-badge approved">Na biblioteca</span>' : ''}</div>
        <p class="lt-muted">${esc(s.description || '')}</p><p class="lt-muted">${esc(s.origin)}${s.license ? ` · ${esc(s.license)}` : ''}${s.restricted ? ' · <strong>licença restrita: uso só na plataforma de origem</strong>' : ''}${s.needs ? ` · ⚠ ${esc(s.needs)}` : ''}</p>`;
      if (!s.inLibrary && !s.restricted) card.append(button('Trazer para a biblioteca', async (event) => {
        event.target.disabled = true;
        try { const r = await api('/api/skills/import', { method: 'POST', body: JSON.stringify({ type: 'local', path: s.path }) }); toast('Trazida — revise antes de ativar para outros agentes.'); render(); discover(); review(r.skills[0].id, render); }
        catch (e) { toast(e.message, 'error'); event.target.disabled = false; }
      }, { small: true }));
      box.append(card);
    }
    if (data.connectors.length) {
      const p = document.createElement('p'); p.className = 'lt-muted';
      p.innerHTML = `<strong>Conectores e servidores MCP</strong> (ficam presos ao login de cada plataforma; não dá para copiar): ${data.connectors.map((c) => `${esc(c.name)} <small>(${agentName[c.agent]})</small>`).join(', ')}`;
      box.append(p);
    }
  }
}

function pasteSkill(done) {
  const { el, body } = dialog('Nova skill');
  body.innerHTML = `<p class="lt-muted">Cole um SKILL.md completo (com o cabeçalho name/description) ou escreva as instruções e dê um nome.</p>
    <input class="lt-input lt-name" placeholder="Nome (ex.: modo-economico)"><input class="lt-input lt-desc" placeholder="Quando usar (descrição curta)">
    <textarea class="lt-input lt-text" rows="12" placeholder="---\nname: minha-skill\ndescription: Quando usar…\n---\n\nInstruções…"></textarea>`;
  body.append(button('Importar para revisão', async () => {
    try {
      const r = await api('/api/skills/import', { method: 'POST', body: JSON.stringify({ type: 'text', name: body.querySelector('.lt-name').value, description: body.querySelector('.lt-desc').value, text: body.querySelector('.lt-text').value }) });
      el.close(); done(r.skills);
    } catch (error) { toast(error.message, 'error'); }
  }, { primary: true }));
}

async function review(id, after) {
  const { el, body } = dialog('Revisão da skill', { wide: true });
  body.innerHTML = '<p class="lt-muted">Carregando…</p>';
  async function draw() {
    const { skill: s } = await api(`/api/skills/${id}`);
    if (!el.open) return;
    const [riskLabel, riskClass] = RISK[s.risk.level] || RISK.none;
    body.innerHTML = `<div class="lt-card-head"><strong>${esc(s.name)}</strong><span class="lt-badge ${s.status}">${STATUS[s.status]}</span><span class="lt-badge risk-${riskClass}">${riskLabel}</span></div>
      <p class="lt-muted">${esc(s.description || '')}</p>
      <div class="lt-caption">Alertas automáticos</div>
      <div>${s.findings.length ? s.findings.map((f) => `<div class="lt-finding ${f.level}"><strong>${esc(f.label)}</strong> <small>${esc(f.file)}${f.line ? `:${f.line}` : ''}</small>${f.excerpt ? `<code>${esc(f.excerpt)}</code>` : ''}</div>`).join('') : '<p class="lt-muted">Nenhum alerta.</p>'}</div>
      <div class="lt-caption">Parecer do assistente local</div>
      <div class="lt-markdown lt-review">${s.review ? markdown(s.review) : s.reviewing ? '<p class="lt-muted">Analisando… (atualiza sozinho)</p>' : '<p class="lt-muted">Sem parecer (assistente local desligado ou indisponível).</p>'}</div>
      <div class="lt-caption">Arquivos</div><div class="lt-files"></div>
      <div class="lt-caption">Ativar para</div><div class="lt-row lt-targets"></div><div class="lt-row lt-actions"></div>`;
    const files = body.querySelector('.lt-files');
    for (const f of s.contents) {
      const d = document.createElement('details'); if (f.path.toLowerCase() === 'skill.md') d.open = true;
      d.innerHTML = `<summary>${esc(f.path)} <small>${f.size} bytes</small></summary>`;
      const pre = document.createElement('pre'); pre.className = 'lt-pre'; pre.textContent = f.binary ? '(arquivo binário)' : f.text; d.append(pre); files.append(d);
    }
    const targets = body.querySelector('.lt-targets'); const chosen = { ...s.targets };
    for (const [k, l] of TARGETS) { const label = document.createElement('label'); label.className = 'lt-toggle'; label.innerHTML = `<input type="checkbox" ${chosen[k] ? 'checked' : ''}><span>${l}</span>`; label.querySelector('input').addEventListener('change', (e) => { chosen[k] = e.target.checked; }); targets.append(label); }
    const actions = body.querySelector('.lt-actions');
    const approve = button(s.status === 'approved' ? 'Salvar agentes' : '✓ Aprovar e ativar', async () => {
      if (s.risk.level === 'high' && !(await ask('Esta skill tem alertas de RISCO ALTO. Tem certeza de que revisou os arquivos e quer ativá-la?', 'Ativar mesmo assim'))) return;
      await api(`/api/skills/${id}/approve`, { method: 'POST', body: JSON.stringify({ targets: chosen }) }); toast('Skill ativada.'); el.close(); after?.();
    }, { primary: true });
    actions.append(approve, button('Recusar e remover', async () => { await api(`/api/skills/${id}`, { method: 'DELETE' }); el.close(); after?.(); }));
    if (s.reviewing) setTimeout(() => { if (el.open) draw(); }, 4000);
  }
  draw().catch((e) => { body.innerHTML = `<p class="lt-error">${esc(e.message)}</p>`; });
}

async function reviewUpdate(s, after) {
  const { el, body } = dialog(`Atualização de ${s.name}`, { wide: true });
  const { update } = await api(`/api/skills/${s.id}/update`).catch(() => ({ update: null }));
  if (!update) { body.innerHTML = '<p class="lt-muted">Nenhuma atualização pendente.</p>'; return; }
  const [riskLabel, riskClass] = RISK[update.risk.level] || RISK.none;
  body.innerHTML = `<p class="lt-muted">Nova versão ${esc(update.commit.slice(0, 7))} · <span class="lt-badge risk-${riskClass}">${riskLabel}</span>. Ao aplicar, a skill volta para a quarentena até você aprovar de novo.</p><pre class="lt-pre lt-diff"></pre>`;
  body.querySelector('.lt-diff').textContent = update.diff || '(sem diferenças de conteúdo)';
  body.append(button('Aplicar e revisar', async () => { const r = await api(`/api/skills/${s.id}/apply-update`, { method: 'POST', body: '{}' }); el.close(); after?.(); review(r.skill.id, after); }, { primary: true }));
}
