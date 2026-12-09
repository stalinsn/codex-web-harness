// Local tools on the web (parity with the Android app): tools center, natural voice ("Ouvir"),
// quote/copy on answers, conversation summaries and meaning-based search, image kit and image
// generation, streaming dictation with instant preview + refine shimmer, and meeting minutes.
// Everything runs on the VPS (no AI credits). The module decorates the existing UI.
import { api } from './api.js';
import { PREFIX } from './config.js';
import { addFiles, steerMessage, submitMessage } from './composer.js';
import { $, icons, installIcons, toast } from './dom.js';
import { markdown } from './markdown.js';
import { state, voice as recording } from './state.js';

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
export function ask(message, okLabel = 'Confirmar') {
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
const voice = { session: 0, audio: null, playing: false, button: null, release: null, speech: null };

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
  if (voice.speech) { window.speechSynthesis.cancel(); voice.speech = null; }
  voice.release?.();
  voice.release = null;
  if (voice.button) { setAction(voice.button, 'speaker', 'Ouvir'); voice.button.classList.remove('on'); voice.button = null; }
}

async function speak(md, btn) {
  if (btn && liveConversation) { toast('Encerre a conversa por voz para ouvir uma mensagem separadamente.'); return; }
  if (voice.playing && voice.button === btn) { stopSpeaking(); return; }
  stopSpeaking();
  const text = plainForSpeech(md); if (!text) return;
  const session = voice.session; voice.playing = true; voice.button = btn; if (btn) { setAction(btn, 'stop', 'Parar'); btn.classList.add('on'); }
  const parts = speechChunks(text);
  const fetchPart = (i) => i < parts.length ? fetch(`${PREFIX}/api/tts?text=${encodeURIComponent(parts[i])}`, { credentials: 'same-origin' })
    .then((response) => response.ok ? response.blob() : null).catch(() => null) : null;
  let next = fetchPart(0);
  try {
    for (let i = 0; i < parts.length && session === voice.session; i += 1) {
      const blob = await next;
      if (session !== voice.session) return;
      let played = false;
      if (blob) {
        next = fetchPart(i + 1);
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        voice.audio = audio;
        try {
          played = await new Promise((resolve) => {
            voice.release = () => resolve(false);
            audio.onended = () => resolve(true);
            audio.onerror = voice.release;
            audio.play().catch(voice.release);
          });
        } finally { URL.revokeObjectURL(url); }
      }
      if (session !== voice.session) return;
      if (played) continue;
      if (!('speechSynthesis' in window)) { toast('Leitura em voz alta indisponível.', 'error'); break; }
      await new Promise((resolve) => {
        const utterance = new SpeechSynthesisUtterance(parts.slice(i).join(' '));
        utterance.lang = 'pt-BR';
        utterance.onend = resolve;
        utterance.onerror = (event) => {
          if (session === voice.session) toast(`O navegador não conseguiu ler a resposta (${event.error}).`, 'error');
          resolve();
        };
        voice.speech = utterance;
        voice.release = resolve;
        window.speechSynthesis.speak(utterance);
      });
      break;
    }
  } finally { if (session === voice.session) stopSpeaking(); }
}

// ───────────────────────── Answer actions ─────────────────────────
function setAction(b, icon, label) {
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[icon]}</svg><span>${esc(label)}</span>`;
}

function actionButton(icon, label, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'lt-act'; b.title = title; b.setAttribute('aria-label', title);
  setAction(b, icon, label); b.addEventListener('click', onClick);
  return b;
}

function decorateMessage(row) {
  if (row.dataset.ltDecorated || !row.classList.contains('assistant') || row.dataset.finalAnswer === 'false') return;
  const meta = row.querySelector('.message-meta'); const content = row.querySelector('.message-content');
  if (!meta || !content) return;
  row.dataset.ltDecorated = '1';
  const bar = document.createElement('span'); bar.className = 'lt-answer-actions';
  const text = () => content.innerText.trim();
  const listen = actionButton('speaker', 'Ouvir', 'Ouvir resposta em voz alta', () => speak(text(), listen));
  const copy = actionButton('copy', 'Copiar', 'Copiar resposta', () => navigator.clipboard.writeText(text()).then(() => {
    setAction(copy, 'check', 'Copiado'); copy.classList.add('done');
    setTimeout(() => { setAction(copy, 'copy', 'Copiar'); copy.classList.remove('done'); }, 1600);
  }, () => toast('Não foi possível copiar.')));
  bar.append(listen,
    actionButton('quote', 'Citar', 'Citar no campo de mensagem', () => insertIntoComposer(`${text().split('\n').filter(Boolean).slice(0, 4).map((l) => `> ${l.slice(0, 200)}`).join('\n')}\n\n`)),
    copy);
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
  constructor({ onChunk, onLevel = () => {}, onSpeech = null, maxSeconds = 15 * 60, turnPause = 0 }) {
    Object.assign(this, { onChunk, onLevel, onSpeech, maxSeconds, turnPause });
    this.strict = false;
    this.voicedMs = 0;
    this.buffer = []; this.samples = 0; this.seq = 0; this.silentMs = 0; this.noise = turnPause ? 90 : 300; this.elapsed = 0; this.heard = false;
  }
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    if (this.stopped) { this.#close(); return; }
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
      // While the app talks, demand louder and longer speech so its own voice does not count as the user's.
      const loud = this.strict && !this.heard;
      const speaking = rms > (!this.turnPause ? Math.max(400, this.noise * 2.5) : loud ? Math.max(700, this.noise * 3.5) : Math.max(120, this.noise * 2.2));
      const ms = (out.length / 16000) * 1000;
      if (speaking) {
        this.silentMs = 0;
        this.voicedMs += ms;
        const was = this.heard;
        this.heard = this.voicedMs >= (this.turnPause ? (loud ? 500 : 300) : 0);
        if (this.heard && !was) { try { this.onSpeech?.(); } catch { /* ignore */ } }
      } else this.silentMs += ms;
      if (this.turnPause && !this.heard && this.silentMs >= 500) {
        this.voicedMs = 0;
        if (this.samples > 32000) { this.buffer = []; this.samples = 0; } // drop leading silence
      }
      this.elapsed += ms; this.onLevel(Math.min(1, rms / 6000));
      this.buffer.push(out); this.samples += out.length;
      const seconds = this.samples / 16000;
      if (!this.turnPause && ((seconds >= 4 && this.silentMs >= 450) || seconds >= 25)) this.#flush(false);
      if (this.elapsed >= this.maxSeconds * 1000 || (this.turnPause && this.heard && this.silentMs >= this.turnPause)) this.stop();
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
  const s = { id: '', error: '', sent: 0, queue: Promise.resolve(), closed: false };
  s.ready = api('/api/voice/sessions', { method: 'POST', body: '{}' }).then((r) => { s.id = r.id; }).catch((e) => { s.error = e.message; });
  s.send = (seq, blob, final) => {
    s.queue = s.queue.then(async () => {
      await s.ready; if (s.error || !s.id || s.closed) return;
      try {
        await api(`/api/voice/sessions/${s.id}/chunks`, { method: 'POST', body: JSON.stringify({ seq, final, mime: 'audio/wav', data: await blobToBase64(blob) }) });
        if (final) await api(`/api/voice/sessions/${s.id}/finish`, { method: 'POST', body: '{}' });
        s.sent += 1;
      } catch (e) { s.error = e.message; }
    });
  };
  s.poll = () => (s.id ? api(`/api/voice/sessions/${s.id}`) : Promise.resolve(null));
  s.close = () => {
    if (s.closed) return;
    s.closed = true;
    s.ready.then(() => { if (s.id) api(`/api/voice/sessions/${s.id}`, { method: 'DELETE' }).catch(() => {}); });
  };
  return s;
}

// ───────────────────────── Voice conversation ─────────────────────────
// Panel in place of the composer. The mic stays open (echo-cancelled) while the app talks,
// so speaking over the answer interrupts it. Replies are spoken as a short summary; the full text stays in the chat.
let liveConversation = null;
const STOP_WORDS = new Set(['para', 'pare', 'parar', 'espera', 'espere', 'peraí', 'pera', 'chega', 'silêncio', 'ok', 'tá bom', 'ta bom', 'beleza', 'obrigado', 'valeu']);

function conversationWho() {
  const active = state.busy && state.historyTurns.findLast((turn) => turn.id === state.activeTurnId)?.account?.label;
  return active || state.accounts.find((account) => account.id === state.chatAccountId)?.label || 'Agente';
}

function showConversationVoice() {
  const session = liveConversation;
  const active = Boolean(session);
  $('#conversationVoiceStart').hidden = active;
  $('#conversationVoiceBar').hidden = !active;
  $('#conversationVoiceActive').hidden = !active;
  $('#conversationVoiceBar').closest('.composer-wrap')?.classList.toggle('voice-mode', active);
  if (!session) return;
  const who = conversationWho();
  const hearing = session.recorder?.heard && !session.speaking;
  const label = session.speaking ? 'Falando'
    : hearing ? 'Ouvindo você…'
      : session.transcribing ? 'Entendendo…'
        : session.sending ? 'Enviando…'
          : session.paused ? 'Microfone pausado'
            : !session.recorder || session.starting ? 'Preparando microfone…'
              : state.busy || session.waiting.size ? 'Trabalhando · pode falar' : 'Pode falar';
  session.mode = session.speaking ? 'speaking' : session.paused ? 'idle'
    : session.transcribing || session.sending || state.busy ? 'thinking' : session.recorder ? 'listening' : 'idle';
  const set = (selector, value) => { const el = $(selector); if (el.textContent !== value) el.textContent = value; };
  set('#conversationVoiceTitle', who);
  set('#conversationVoiceStatus', label);
  set('#conversationVoiceCaption', session.caption || '');
  $('#conversationVoiceCaption').hidden = !session.caption;
  set('#conversationVoicePause', session.paused ? '🎙' : '❚❚');
  set('#conversationVoicePauseLabel', session.paused ? 'Retomar' : 'Pausar');
  const interrupt = Boolean(session.speaking || session.replies.length);
  $('#conversationVoiceSpeak').hidden = !interrupt;
  $('#conversationVoiceSend').hidden = interrupt;
  $('#conversationVoiceSend').classList.toggle('waiting', !session.recorder || session.starting);
  set('#conversationVoiceMainLabel', interrupt ? 'Interromper' : 'Enviar agora');
}

function drawWave(session) {
  const canvas = $('#conversationVoiceWave');
  if (!canvas || liveConversation !== session) return;
  const size = Math.round(canvas.clientWidth * devicePixelRatio);
  if (canvas.width !== size) { canvas.width = size; canvas.height = size; }
  const ctx = canvas.getContext('2d');
  const t = performance.now() / 1000; const c = size / 2; const base = size * 0.26;
  const mode = session.mode || 'idle';
  const target = mode === 'listening' ? Math.min(1, (session.level || 0) * 2.6)
    : mode === 'speaking' ? 0.35 + 0.25 * ((Math.sin(t * 7) + Math.sin(t * 4.3)) / 2 + 0.5)
      : mode === 'thinking' ? 0.12 + 0.06 * Math.sin(t * 2.2) : 0.05 * Math.sin(t * 1.4) + 0.05;
  session.smooth = (session.smooth || 0) + (target - (session.smooth || 0)) * 0.22;
  const r = base * (1 + session.smooth * 0.32);
  ctx.clearRect(0, 0, size, size);
  const halo = r * (1.55 + session.smooth * 0.4);
  let g = ctx.createRadialGradient(c, c, 0, c, c, halo);
  g.addColorStop(0, `rgba(151,169,255,${mode === 'idle' ? 0.24 : 0.43})`); g.addColorStop(1, 'rgba(151,169,255,0)');
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(c, c, halo, 0, Math.PI * 2); ctx.fill();
  g = ctx.createRadialGradient(c - r * 0.35, c - r * 0.4, 0, c - r * 0.35, c - r * 0.4, r * 1.5);
  g.addColorStop(0, '#eef1ff'); g.addColorStop(0.35, '#97a9ff'); g.addColorStop(0.85, '#7f9cff'); g.addColorStop(1, '#6a82e8');
  ctx.globalAlpha = mode === 'idle' ? 0.67 : 1;
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(c, c, r, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 1;
  if (mode === 'thinking') {
    ctx.save(); ctx.translate(c, c); ctx.rotate((t * 220 % 360) * Math.PI / 180);
    ctx.lineWidth = r * 0.07; ctx.lineCap = 'round';
    for (let i = 0; i < 30; i += 1) {
      ctx.strokeStyle = `rgba(151,169,255,${i / 30})`;
      ctx.beginPath(); ctx.arc(0, 0, r * 1.28, (i * 10) * Math.PI / 180, ((i + 1) * 10) * Math.PI / 180); ctx.stroke();
    }
    ctx.restore();
  } else if (mode !== 'idle') {
    ctx.lineWidth = r * 0.04;
    for (let i = 0; i < 2; i += 1) {
      const p = (t * 0.9 + i * 0.5) % 1;
      const a = (1 - p) * (mode === 'speaking' ? 0.6 : 0.35 * (0.3 + session.smooth));
      ctx.strokeStyle = `rgba(151,169,255,${a})`;
      ctx.beginPath(); ctx.arc(c, c, r * (1.05 + p * 0.6), 0, Math.PI * 2); ctx.stroke();
    }
  }
  session.frame = requestAnimationFrame(() => drawWave(session));
}

function stopConversationVoice() {
  const session = liveConversation;
  if (!session) return;
  liveConversation = null;
  clearInterval(session.timer);
  cancelAnimationFrame(session.frame);
  session.recorder?.cancel();
  session.upload?.close();
  if (session.speaking) stopSpeaking();
  showConversationVoice();
}

function currentVoiceConversation(session) {
  return liveConversation === session && $('#authScreen').hidden && session.draft === state.draftQueueGroupId &&
    (session.sending || (session.thread === state.selectedThreadId && (session.thread || session.cwd === state.cwd)));
}

/** The opening of the answer (usually its summary), without links, paths or code. */
export function spokenSummary(md) {
  const plain = String(md || '').replace(/```[\s\S]*?```/g, '\n\n')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '')
    .replace(/`([^`]*)`/g, (_m, v) => (v.includes('/') || v.length > 40 ? '' : v))
    .replace(/^\s*\|.*\|\s*$/gm, '').replace(/(?:~|\.{0,2})\/[\w./-]+/g, '')
    .replace(/^#+\s*/gm, '').replace(/\*\*|__/g, '');
  const sentences = []; let length = 0;
  for (const paragraph of plain.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)) {
    const line = paragraph.split('\n').map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s+/, '').trim()).join(' ');
    for (const s of line.split(/(?<=[.!?…])\s+/).map((x) => x.trim()).filter(Boolean)) {
      if (sentences.length >= 3 || (sentences.length && length + s.length > 320)) break;
      sentences.push(s); length += s.length;
    }
    if (sentences.length >= 3 || length > 200) break;
  }
  const summary = sentences.join(' ').replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
  if (!summary) return 'Respondi no chat.';
  return plain.replace(/\s+/g, ' ').length - summary.length > 160 ? `${summary} Os detalhes estão no chat.` : summary;
}

function collectSpokenReplies(session) {
  if (state.historyThreadId !== session.thread) return;
  for (const sent of [...session.waiting]) {
    const turn = state.historyTurns.find((candidate) => sent.id ? candidate.id === sent.id :
      !sent.existing.has(candidate.id) && !session.handled.has(candidate.id) && candidate.items?.some((item) =>
        item.type === 'userMessage' && item.content?.some((part) => part.text?.trim() === sent.text)));
    const status = typeof turn?.status === 'string' ? turn.status : turn?.status?.type;
    if (!['completed', 'failed', 'interrupted', 'cancelled'].includes(status)) continue;
    const answer = status === 'completed' && turn.items?.findLast((item) => item.type === 'agentMessage' && item.text?.trim());
    if (status === 'completed' && !answer && !session.handled.has(turn.id)) continue;
    session.waiting.delete(sent);
    if (session.handled.has(turn.id)) continue;
    session.handled.add(turn.id);
    if (session.handled.size > 128) session.handled.delete(session.handled.values().next().value);
    if (answer) session.replies.push(spokenSummary(answer.text));
    else if (status === 'failed') session.replies.push('A execução falhou. Veja os detalhes no chat.');
  }
}

function turnCue() {
  try {
    const ctx = new AudioContext(); const osc = ctx.createOscillator(); const gain = ctx.createGain();
    osc.frequency.value = 880; gain.gain.setValueAtTime(0.08, ctx.currentTime); gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
    osc.connect(gain).connect(ctx.destination); osc.start(); osc.stop(ctx.currentTime + 0.13);
    setTimeout(() => ctx.close().catch(() => {}), 400);
  } catch { /* sem áudio */ }
  navigator.vibrate?.(30);
}

async function transcribeSpokenTurn(session, wavBlob) {
  const upload = voiceSession();
  session.upload = upload;
  session.transcribing = true;
  showConversationVoice();
  try {
    upload.send(0, wavBlob, true);
    await upload.queue;
    const deadline = Date.now() + 45_000;
    let result;
    while (currentVoiceConversation(session) && Date.now() < deadline) {
      if (upload.error) throw new Error(upload.error);
      result = await upload.poll();
      if (result?.finished && result.pending === 0) break;
      await sleep(300);
    }
    if (!currentVoiceConversation(session)) return;
    if (!result?.finished || result.pending !== 0) throw new Error('A transcrição demorou demais.');
    const text = result.text?.trim();
    if (!text && result.errors?.length) throw new Error(result.errors.join('\n'));
    session.transcribing = false;
    if (!text) { session.caption = 'Não entendi. Pode repetir?'; return; }
    const bare = text.toLowerCase().replace(/[^\p{L} ]/gu, '').trim();
    if (STOP_WORDS.has(bare)) { session.caption = ''; return; }
    session.caption = `Você: ${text}`;
    const sent = { text, id: '', existing: new Set(state.historyTurns.map((turn) => turn.id)) };
    session.sending = true;
    showConversationVoice();
    const options = {
      textOverride: text, filesOverride: [], preserveComposer: true, focusComposer: false,
      canApplyResult: () => session.draft === state.draftQueueGroupId &&
        (!session.thread || session.thread === state.selectedThreadId),
      onAccepted(result) {
        session.thread = result.threadId || session.thread;
        sent.id = result.turnId || result.turn?.id || '';
        session.waiting.add(sent);
        if (session.waiting.size > 64) session.waiting.delete(session.waiting.values().next().value);
        if (result.queued) session.caption = 'Na fila: entra quando a execução atual terminar.';
        session.progressAt = Date.now(); session.progressKey = '';
      },
    };
    const active = state.historyTurns.findLast((turn) => turn.id === state.activeTurnId);
    const activeAccount = active?.account?.id || (session.thread?.startsWith('ext-') ? state.selectedThread?.accountId : 'codex');
    const steer = session.thread && state.busy && activeAccount === state.chatAccountId;
    const ok = steer ? await steerMessage(undefined, { ...options, fallbackToTurn: true })
      : await submitMessage(undefined, { ...options, allowVoice: true });
    if (ok && steer && !session.caption.startsWith('Na fila')) session.caption = 'Orientação enviada à execução atual.';
    if (!ok && liveConversation === session) {
      stopConversationVoice();
      const { el, body } = dialog('Não consegui enviar a fala');
      const transcript = document.createElement('textarea');
      transcript.readOnly = true;
      transcript.value = text;
      transcript.setAttribute('aria-label', 'Transcrição');
      body.append(transcript, button('Fechar', () => el.close()));
    }
  } catch (error) {
    if (liveConversation === session) { stopConversationVoice(); toast(error.message, 'error'); }
  } finally {
    upload.close();
    session.sending = false;
    session.transcribing = false;
    session.upload = null;
  }
}

function speakInConversation(session, text) {
  session.speaking = true;
  session.caption = text;
  if (session.recorder) session.recorder.strict = true;
  const generation = ++session.playback;
  showConversationVoice();
  speak(text, null).catch((error) => toast(error.message, 'error')).finally(() => {
    if (liveConversation !== session || generation !== session.playback) return;
    session.speaking = false;
    if (session.recorder) session.recorder.strict = false;
    maintainVoiceConversation(session);
  });
}

function interruptVoiceReply(session) {
  session.replies = [];
  session.playback += 1;
  if (session.speaking) { stopSpeaking(); session.speaking = false; }
  if (session.recorder) session.recorder.strict = false;
  maintainVoiceConversation(session);
}

/** While the agent works, say briefly what it is doing. */
function maybeSpeakProgress(session) {
  if (!state.busy || session.speaking || session.transcribing || session.sending || session.paused) return;
  if (!session.waiting.size || session.recorder?.heard || session.replies.length) return;
  const now = Date.now();
  const turn = state.historyTurns.at(-1);
  const step = turn?.items?.findLast((item) => !['userMessage', 'agentMessage'].includes(item.type));
  const key = step ? `${step.type}:${step.id}` : '';
  const since = now - (session.progressAt || 0);
  if (since < 18_000 || (key === session.progressKey && since < 60_000)) return;
  const file = step?.changes?.[0]?.path?.split('/').pop()?.replace(/\.[^.]+$/, '');
  const phrase = {
    commandExecution: 'Estou rodando um comando.', fileChange: file ? `Estou editando ${file}.` : 'Estou editando arquivos.',
    webSearch: 'Estou pesquisando.', mcpToolCall: 'Estou usando uma ferramenta.', plan: 'Estou planejando os passos.', reasoning: 'Ainda analisando.',
  }[step?.type] || 'Ainda trabalhando.';
  session.progressAt = now; session.progressKey = key;
  speakInConversation(session, phrase);
}

function maintainVoiceConversation(session) {
  if (!currentVoiceConversation(session)) {
    if (liveConversation === session) stopConversationVoice();
    return;
  }
  collectSpokenReplies(session);
  if (session.upload) { showConversationVoice(); return; }
  if (!session.speaking && session.replies.length && !session.recorder?.heard) speakInConversation(session, session.replies.shift());
  maybeSpeakProgress(session);
  if (!session.recorder && !session.paused) startConversationRecorder(session);
  showConversationVoice();
}

function startConversationRecorder(session) {
  session.starting = true;
  const recorder = new StreamRecorder({
    turnPause: 1300, maxSeconds: 40,
    onLevel(level) { if (session.recorder === recorder) session.level = level; },
    onSpeech() {
      if (session.recorder !== recorder) return;
      if (session.speaking) { // barge-in
        session.replies = []; session.playback += 1; stopSpeaking(); session.speaking = false; recorder.strict = false;
        navigator.vibrate?.(20);
      }
      session.caption = '';
      showConversationVoice();
    },
    onChunk(_sequence, wavBlob) {
      if (!currentVoiceConversation(session) || session.recorder !== recorder) return;
      session.recorder = null;
      if (recorder.heard || recorder.sendNow) { turnCue(); void transcribeSpokenTurn(session, wavBlob); }
      else maintainVoiceConversation(session);
    },
  });
  recorder.strict = session.speaking;
  session.recorder = recorder;
  recorder.start().then(() => {
    if (session.recorder !== recorder || liveConversation !== session) { recorder.cancel(); return; }
    session.starting = false;
    showConversationVoice();
  }).catch((error) => {
    if (session.recorder !== recorder || liveConversation !== session) return;
    stopConversationVoice();
    toast(`Microfone indisponível. ${error.message}`, 'error');
  });
}

function bindVoiceConversation() {
  const start = $('#conversationVoiceStart');
  if (!start) return;
  start.addEventListener('click', () => {
    if (liveConversation) return;
    if (recording.phase !== 'idle' || dictation.active || state.sending) { toast('Aguarde a gravação ou o envio atual terminar.'); return; }
    stopSpeaking();
    document.activeElement?.blur?.();
    const session = {
      thread: state.selectedThreadId, draft: state.draftQueueGroupId, cwd: state.cwd, playback: 0,
      waiting: new Set(), handled: new Set(), replies: [], caption: '', progressAt: Date.now(), progressKey: '',
    };
    liveConversation = session;
    session.timer = setInterval(() => maintainVoiceConversation(session), 350);
    maintainVoiceConversation(session);
    drawWave(session);
  });
  $('#conversationVoiceEnd').addEventListener('click', stopConversationVoice);
  $('#conversationVoiceType').addEventListener('click', () => { stopConversationVoice(); $('#messageInput').focus(); });
  $('#conversationVoiceSend').addEventListener('click', () => {
    const recorder = liveConversation?.recorder;
    if (!recorder || recorder.elapsed < 300) return;
    recorder.sendNow = true;
    recorder.stop();
  });
  $('#conversationVoiceSpeak').addEventListener('click', () => { if (liveConversation) interruptVoiceReply(liveConversation); });
  $('#conversationVoicePause').addEventListener('click', () => {
    const session = liveConversation;
    if (!session) return;
    session.paused = !session.paused;
    if (session.paused) { session.recorder?.cancel(); session.recorder = null; }
    maintainVoiceConversation(session);
  });
  $('#voiceInput').addEventListener('click', (event) => {
    if (!liveConversation) return;
    event.stopImmediatePropagation();
    toast('Encerre a conversa por voz antes de gravar um áudio.');
  }, { capture: true });
  window.addEventListener('pagehide', stopConversationVoice);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopConversationVoice(); });
  document.addEventListener('harness-conversation-change', ({ detail }) => {
    if (liveConversation && (!detail || detail !== liveConversation.thread)) stopConversationVoice();
  });
}

// ───────────────────────── Live dictation (Whisper + instant browser preview) ─────────────────────────
const dictation = { active: false };

function setShimmer(on) { $('#composerForm')?.classList.toggle('lt-shimmer', on); }

async function startDictation(btn) {
  if (liveConversation) { toast('Encerre a conversa por voz para usar o ditado.'); return; }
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
  btn.classList.add('recording'); dictLabel(btn, 'stop', 'Concluir');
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
    btn.disabled = true; dictLabel(btn, 'wave', 'Transcrevendo…');
    let data = null; let shimmer = false;
    const deadline = Date.now() + 150_000; // refine + cleanup can take ~1 min on a cold start
    while (Date.now() < deadline) {
      await sleep(700);
      data = await session.poll().catch(() => null);
      if (session.error) break;
      if (edited) break; // the user typed or sent: stop refining, keep their text
      if (data?.finished && !data.pending) {
        // Keep the instant browser preview on screen while the accurate pass runs (the quick pass is worse).
        if (!shimmer) { if (!(preview && data.refining)) put(data.text); btn.disabled = false; dictLabel(btn, 'wave', 'Ditar'); btn.classList.remove('recording'); dictation.active = false; }
        if (!data.refining) break;
        if (!shimmer) { shimmer = true; setShimmer(true); }
      }
    }
    if (data?.text && !edited && !data.refining) put(data.text);
    setShimmer(false); session.close();
    btn.disabled = false; dictLabel(btn, 'wave', 'Ditar'); btn.classList.remove('recording');
    Object.assign(dictation, { active: false, finishing: false, preview: null });
    if (session.error) toast(`Transcrição: ${session.error}`, 'error');
  };
}
function finishDictation() { dictation.finish?.(); }
function dictLabel(btn, icon, label) { btn.innerHTML = `<span class="icon" data-icon="${icon}"></span><span>${label}</span>`; installIcons(btn); }

// ───────────────────────── Engine status strip (load progress of the voice models) ─────────────────────────
const engines = { timer: null, data: null };
const ENGINE_LABELS = { fast: 'Ao vivo', best: 'Refino forte' };

function renderEngines() {
  const strip = $('#ltEngines'); const data = engines.data;
  if (!strip || !data) return;
  strip.innerHTML = '';
  for (const key of ['fast', 'best']) {
    const e = data[key] || { state: 'off' };
    const chip = document.createElement('button'); chip.type = 'button'; chip.className = `lt-engine lt-engine-${e.state}`;
    let st = ''; let pct = '';
    if (e.state === 'loading') {
      const p = Math.min(95, Math.round((e.elapsedMs / Math.max(1, e.expectedMs)) * 100));
      chip.style.setProperty('--p', `${p}%`);
      st = ` · carregando ${p}%`; pct = ` ${p}%`;
      chip.title = 'Carregando o modelo na VPS (estimativa pelo último carregamento).';
    } else if (e.state === 'ready') {
      st = e.busy ? ' · trabalhando' : ' · pronto';
      chip.title = 'Modelo carregado. Fica pronto por 1 h sem uso.';
    } else {
      st = ' · em espera';
      chip.title = 'Toque para carregar agora (o ditado também carrega sozinho).';
    }
    chip.setAttribute('aria-label', ENGINE_LABELS[key] + st);
    chip.innerHTML = `<span class="lt-engine-dot"></span><span class="lt-engine-text">${ENGINE_LABELS[key]}<span class="lt-engine-st">${st}</span><span class="lt-engine-pct">${pct}</span></span><span class="lt-engine-bar"></span>`;
    chip.addEventListener('click', warmEngines);
    strip.append(chip);
  }
  $('#composerForm')?.classList.toggle('lt-engines-loading', ['fast', 'best'].some((k) => data[k]?.state === 'loading'));
}

async function pollEngines() {
  clearTimeout(engines.timer);
  if (document.hidden) { engines.timer = setTimeout(pollEngines, 30_000); return; }
  try { engines.data = await api('/api/voice/engines'); renderEngines(); } catch { /* offline */ }
  const loading = engines.data && ['fast', 'best'].some((k) => engines.data[k]?.state === 'loading');
  engines.timer = setTimeout(pollEngines, loading ? 1000 : 15_000);
}

export async function warmEngines() {
  try { engines.data = await api('/api/voice/warm', { method: 'POST' }); renderEngines(); } catch { /* */ }
  setTimeout(pollEngines, 600);
}

// ───────────────────────── Typed text review (spelling/grammar by the local assistant) ─────────────────────────
const textReview = { busy: false, undo: null, undoTimer: null };

function updateReviewButton() {
  const btn = $('#ltReview'); const input = $('#messageInput');
  if (!btn || !input || textReview.busy) return;
  if (textReview.undo != null) return;
  btn.disabled = input.value.trim().length < 3;
}

function setReviewLabel(btn, icon, label) { btn.innerHTML = `<span class="icon" data-icon="${icon}"></span><span>${label}</span>`; installIcons(btn); }

function clearUndo(btn) {
  clearTimeout(textReview.undoTimer); textReview.undo = null;
  btn.classList.remove('lt-review-undo'); setReviewLabel(btn, 'spellcheck', 'Revisar'); updateReviewButton();
}

async function reviewText(btn) {
  const input = $('#messageInput'); if (!input) return;
  if (textReview.undo != null) { // second tap = undo
    input.value = textReview.undo; input.dispatchEvent(new Event('input', { bubbles: true })); clearUndo(btn); toast('Texto original restaurado.'); return;
  }
  const source = input.value;
  if (source.trim().length < 3 || textReview.busy) return;
  textReview.busy = true; btn.disabled = true; btn.classList.add('lt-busy'); setReviewLabel(btn, 'spellcheck', 'Revisando…'); setShimmer(true);
  try {
    const data = await api('/api/local-tools/refine-text', { method: 'POST', body: JSON.stringify({ text: source }) });
    if (input.value !== source) { toast('Você editou o texto durante a revisão; mantive a sua versão.'); return; }
    if (!data.changed) { toast('Nenhuma correção necessária.'); return; }
    input.value = data.text; input.dispatchEvent(new Event('input', { bubbles: true }));
    textReview.undo = source;
    btn.classList.add('lt-review-undo'); setReviewLabel(btn, 'refresh', 'Desfazer');
    textReview.undoTimer = setTimeout(() => clearUndo(btn), 15_000);
    toast('Texto revisado. Toque em Desfazer para voltar ao original.');
  } catch (error) {
    toast(`Revisão: ${error.message}`, 'error');
  } finally {
    textReview.busy = false; btn.classList.remove('lt-busy'); setShimmer(false);
    if (textReview.undo == null) setReviewLabel(btn, 'spellcheck', 'Revisar');
    btn.disabled = false; updateReviewButton();
  }
}

// ───────────────────────── Meeting minutes ─────────────────────────
async function minutesRecorder() {
  if (liveConversation) { toast('Encerre a conversa por voz antes de gravar uma ata.'); return; }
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
  bindVoiceConversation();
  // Tools center entry: a card at the top of the inspector.
  const inspector = $('#inspectorSummary');
  if (inspector && !$('#ltCenterCard')) {
    const card = document.createElement('section'); card.className = 'inspector-card lt-center-card'; card.id = 'ltCenterCard';
    card.append(button('✦ Ferramentas locais', center, { primary: true }), button('📄 Resumo', () => summaryDialog(), { small: true }), button('🧩 Skills', () => skillsManager(), { small: true }), button('🎙 Ata', minutesRecorder, { small: true }), button('✦ Imagem', generateDialog, { small: true }));
    inspector.after(card);
  }
  // Voice controls grouped in one segmented pill: Conversar | Ditar | Gravar.
  const voiceInput = $('#voiceInput');
  if (voiceInput && !$('#ltDictate')) {
    const dict = document.createElement('button'); dict.type = 'button'; dict.id = 'ltDictate'; dict.className = 'composer-tool lt-dictate'; dictLabel(dict, 'wave', 'Ditar');
    dict.title = 'Ditado ao vivo: as palavras aparecem enquanto você fala; o refino forte corrige ao terminar';
    dict.addEventListener('click', () => startDictation(dict));
    const group = document.createElement('div'); group.className = 'lt-voice-group'; group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Voz');
    const talk = $('#conversationVoiceStart');
    voiceInput.before(group);
    if (talk) group.append(talk);
    group.append(dict, voiceInput);
    const reviewBtn = document.createElement('button'); reviewBtn.type = 'button'; reviewBtn.id = 'ltReview'; reviewBtn.className = 'composer-tool lt-review';
    reviewBtn.title = 'Revisar ortografia e pontuação do texto digitado (assistente local, sem custo)';
    setReviewLabel(reviewBtn, 'spellcheck', 'Revisar'); reviewBtn.disabled = true;
    reviewBtn.addEventListener('click', () => reviewText(reviewBtn));
    group.after(reviewBtn);
    $('#messageInput')?.addEventListener('input', () => { if (textReview.undo != null && !textReview.busy && $('#messageInput').value !== textReview.undo) { /* keep undo available */ } updateReviewButton(); });
    $('#composerForm')?.addEventListener('submit', () => { if (textReview.undo != null) clearUndo(reviewBtn); });
  }
  // Load status of the voice models, shown in the composer's top line.
  const topline = $('#composerForm .composer-topline');
  if (topline && !$('#ltEngines')) {
    const strip = document.createElement('div'); strip.id = 'ltEngines'; strip.className = 'lt-engines'; strip.setAttribute('aria-live', 'polite');
    $('#composerHint')?.after(strip);
    pollEngines();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) pollEngines(); });
    $('#ltDictate')?.addEventListener('click', () => setTimeout(pollEngines, 800));
    $('#conversationVoiceStart')?.addEventListener('click', () => setTimeout(pollEngines, 800));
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
