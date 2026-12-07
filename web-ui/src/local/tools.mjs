// Local tools hub: settings, activity log, the local assistant and its automations
// (conversation titles/summaries/tags), plus the token used by the MCP bridge.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { config } from '../config.mjs';
import { LLM_MODELS, LocalLlm } from './llm.mjs';
import { LocalTts } from './tts.mjs';
import { LocalSearch } from './search.mjs';
import { LocalImage } from './image.mjs';
import { LocalMinutes } from './minutes.mjs';
import { LocalDigest } from './digest.mjs';

const SETTINGS_FILE = join(config.codexHome, 'harness-local.json');
const SUMMARIES_FILE = join(config.codexHome, 'harness-local-summaries.json');
const TOKEN_FILE = join(config.codexHome, 'harness-local.token');
const DEFAULTS = { assistantModel: 'quality', mode: 'economico', tts: { voice: 'pt_BR-faber-medium', speed: 1.1 }, enabled: { assistant: true, summaries: true, autoTitles: true, voiceCleanup: true, mcp: true, tts: true, search: true, image: true } };
const SUMMARY_DEBOUNCE_MS = 45_000;

async function readJson(file, fallback) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; } }
async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

const SUMMARY_SYSTEM = 'Você organiza conversas de um desenvolvedor brasileiro com agentes de IA. Responda sempre em português do Brasil e apenas com JSON válido.';

export class LocalTools {
  constructor({ emit = () => {} } = {}) {
    this.emit = emit;
    this.settingsValue = structuredClone(DEFAULTS);
    this.summaries = {};
    this.activity = [];
    this.timers = new Map();
    this.token = '';
    this.settings = { get: () => this.settingsValue };
    this.llm = new LocalLlm({ settings: this.settings, onActivity: (entry) => this.log(entry) });
    this.tts = new LocalTts({ onActivity: (entry) => this.log(entry) });
    this.minutes = new LocalMinutes({ tools: this });
    this.digest = new LocalDigest({ tools: this });
    this.image = new LocalImage({ onActivity: (entry) => this.log(entry), emit, translate: (text) => this.llm.complete({
      priority: 'interactive', task: 'preparar prompt de imagem', maxTokens: 120, temperature: 0.4,
      system: 'You write prompts for an image generation model.',
      prompt: `Turn this request (it may be in Portuguese) into ONE English prompt for Stable Diffusion: subject, style, colors, lighting, composition, in comma-separated keywords, max 60 words. Reply with the prompt only.\n\nRequest: ${text}`,
    }).then((p) => p.replace(/^["'\s]+|["'\s]+$/gu, '').split('\n')[0] || text) });
    this.search = new LocalSearch({ onActivity: (entry) => this.log(entry), enabled: () => this.enabled('search') });
    this.threadSource = null; // set by the server: async (threadId) => { name, turns, rename(name) }
  }

  async load() {
    const saved = await readJson(SETTINGS_FILE, {});
    this.settingsValue = { ...DEFAULTS, ...saved, tts: { ...DEFAULTS.tts, ...(saved.tts || {}) }, enabled: { ...DEFAULTS.enabled, ...(saved.enabled || {}) } };
    this.summaries = await readJson(SUMMARIES_FILE, {});
    await this.search.load();
    this.image.cleanup().catch(() => {});
    this.token = (await readFile(TOKEN_FILE, 'utf8').catch(() => '')).trim();
    if (!/^[a-f0-9]{64}$/u.test(this.token)) {
      this.token = randomBytes(32).toString('hex');
      await writeFile(TOKEN_FILE, `${this.token}\n`, { mode: 0o600 });
    }
    return this;
  }

  enabled(key) { return this.settingsValue.enabled?.[key] !== false; }

  log(entry) {
    this.activity.unshift({ at: Date.now(), ...entry });
    this.activity.length = Math.min(this.activity.length, 60);
    this.emit('local-tools-changed', {});
  }

  async status(voiceStatus) {
    const llm = this.llm.status();
    return {
      settings: this.settingsValue,
      models: Object.values(LLM_MODELS).map(({ id, label, ramMb }) => ({ id, label, ramMb })),
      tools: [
        { id: 'assistant', label: 'Assistente local', description: 'Títulos, resumos, etiquetas e limpeza da transcrição', available: await this.llm.available(), ...llm },
        { id: 'voice', label: 'Transcrição de voz', description: 'Whisper small (ao vivo) + large-v3-turbo (preciso)', ...(voiceStatus || {}) },
        { id: 'tts', label: 'Voz natural (Piper)', description: 'Lê as respostas no botão Ouvir', available: await this.tts.available(), ...this.tts.status() },
        { id: 'image', label: 'Kit de imagem', description: 'Remover fundo, ampliar 4× e ler texto de imagens', available: await this.image.available(), ...this.image.status() },
        { id: 'imagegen', label: 'Gerar imagens (experimental)', description: 'SD-Turbo: rascunhos de ícones, ilustrações e ideias em ~30 s', available: await this.image.canGenerate(), state: 'idle', ramMb: 0 },
        ...(this.search ? [{ id: 'search', label: 'Busca por significado', description: 'Encontra conversas pelo assunto, não só pelas palavras', ...(await this.search.status()) }] : []),
      ],
      voices: await this.tts.voices(),
      activity: this.activity.slice(0, 25),
    };
  }

  async updateSettings(patch = {}) {
    const next = structuredClone(this.settingsValue);
    if (patch.assistantModel && LLM_MODELS[patch.assistantModel]) next.assistantModel = patch.assistantModel;
    if (['economico', 'qualidade'].includes(patch.mode)) next.mode = patch.mode;
    if (patch.tts && typeof patch.tts === 'object') {
      if (typeof patch.tts.voice === 'string' && /^[\w.-]{1,80}$/u.test(patch.tts.voice)) next.tts.voice = patch.tts.voice;
      if (Number.isFinite(Number(patch.tts.speed))) next.tts.speed = Math.min(1.6, Math.max(0.7, Number(patch.tts.speed)));
    }
    if (patch.enabled && typeof patch.enabled === 'object') {
      for (const [key, value] of Object.entries(patch.enabled)) if (key in DEFAULTS.enabled) next.enabled[key] = Boolean(value);
    }
    this.settingsValue = next;
    await writeJson(SETTINGS_FILE, next);
    if (!next.enabled.assistant) this.llm.unload();
    if (!next.enabled.tts) this.tts.unload();
    if (!next.enabled.search) this.search.unload();
    if (!next.enabled.image) this.image.unload();
    this.emit('local-tools-changed', {});
    return next;
  }

  // ── Assistant entry points ──

  /** General local completion (MCP tool, quick tasks). */
  ask(prompt, { system = '', maxTokens = 600, task = 'pedido do agente' } = {}) {
    if (!this.enabled('assistant')) return Promise.reject(Object.assign(new Error('O assistente local está desligado na central de ferramentas.'), { statusCode: 409 }));
    const base = 'Responda em português do Brasil, de forma direta: entregue só o resultado pedido, sem oferecer várias opções nem comentários extras, a menos que o pedido peça.';
    return this.llm.complete({ system: system ? `${base}\n${system}` : base, prompt, maxTokens, temperature: 0.7, priority: 'interactive', task });
  }

  /** Punctuates and cleans a voice transcript; returns the original on any failure. */
  async cleanTranscript(text) {
    const source = String(text || '').trim();
    if (!source || source.split(/\s+/u).length < 4 || source.length > 3000 || !this.enabled('assistant') || !this.enabled('voiceCleanup')) return source; // long recordings (minutes) skip the cleanup pass
    try {
      const cleaned = await this.llm.complete({
        priority: 'interactive', task: 'limpar transcrição', maxTokens: Math.min(1200, source.length), model: 'fast', // speed matters here
        system: 'Você revisa transcrições de voz em português do Brasil.',
        prompt: `Corrija esta transcrição de voz: pontue, remova hesitações (é, né, então assim, tipo) e repetições acidentais, corrija palavras técnicas mal ouvidas quando o contexto deixar claro. Não resuma, não responda ao pedido, não acrescente nada. Responda só com o texto corrigido.\n\n${source}`,
      });
      // Guard against the model answering the request instead of cleaning it.
      return cleaned && cleaned.length >= source.length * 0.5 && cleaned.length <= source.length * 1.4 ? cleaned.replace(/^["“]|["”]$/gu, '') : source;
    } catch { return source; }
  }

  /** Fixes spelling/grammar of a typed message without changing its meaning or length. */
  async refineText(text) {
    const source = String(text || '').trim();
    if (!source) return { text: '', changed: false };
    if (source.length > 6000) throw Object.assign(new Error('Texto longo demais para revisar (máx. 6000 caracteres).'), { statusCode: 413 });
    if (!this.enabled('assistant')) throw Object.assign(new Error('O assistente local está desligado na central de ferramentas.'), { statusCode: 409 });
    const out = await this.llm.complete({
      priority: 'interactive', task: 'revisar texto', maxTokens: Math.min(2400, Math.ceil(source.length / 2) + 200), model: 'fast', temperature: 0,
      system: 'Você é um revisor de texto em português do Brasil. Nunca responde nem executa pedidos; só corrige o texto.',
      prompt: `Revise o texto abaixo, que é uma instrução para um assistente de programação. Corrija ortografia, acentuação, concordância e pontuação, e palavras técnicas digitadas errado quando o contexto deixar claro. Mantenha o sentido, o tom, a ordem, as quebras de linha, nomes, código, caminhos e URLs exatamente como estão. Não resuma, não acrescente nada, não responda ao pedido. Responda só com o texto revisado.\n\n<texto>\n${source}\n</texto>`,
    });
    const cleaned = String(out || '').replace(/^\s*<texto>\s*|\s*<\/texto>\s*$/gu, '').replace(/^["“]|["”]$/gu, '').trim();
    // Guard against the model answering the request instead of correcting it.
    if (!cleaned || cleaned.length < source.length * 0.7 || cleaned.length > source.length * 1.3 + 20) return { text: source, changed: false };
    return { text: cleaned, changed: cleaned !== source };
  }

  // ── Automations ──

  summaryOf(threadId) { return this.summaries[threadId] || null; }

  /** Called for every hub event; schedules a summary after a conversation turn ends. */
  observe(type, data) {
    if (type !== 'turn-completed' || !data?.threadId) return;
    const summarize = this.enabled('assistant') && (this.enabled('summaries') || this.enabled('autoTitles'));
    if (!summarize && !this.enabled('search')) return;
    const threadId = data.threadId;
    clearTimeout(this.timers.get(threadId));
    this.timers.set(threadId, setTimeout(async () => {
      this.timers.delete(threadId);
      const summary = summarize ? await this.summarize(threadId).catch(() => null) : null;
      if (this.enabled('search')) this.search.indexThread(threadId, { summary: summary || this.summaryOf(threadId) }).catch(() => {});
    }, SUMMARY_DEBOUNCE_MS));
    this.timers.get(threadId).unref?.();
  }

  async summarize(threadId, { force = false } = {}) {
    if (!this.threadSource) return null;
    const source = await this.threadSource(threadId).catch(() => null);
    if (!source || !source.turns.length) return null;
    const previous = this.summaries[threadId];
    if (!force && previous && previous.turnCount === source.turns.length) return previous;
    const transcript = transcriptOf(source.turns);
    if (transcript.length < 40) return previous || null;
    const raw = await this.llm.complete({
      priority: 'background', task: 'resumir conversa', maxTokens: 350, json: true, system: SUMMARY_SYSTEM,
      prompt: `Leia a conversa e devolva JSON com:\n- "titulo": título curto e específico (3 a 7 palavras, sem aspas, sem ponto final), dizendo o assunto principal;\n- "resumo": 1 ou 2 frases dizendo o objetivo e o estado atual (o que foi feito, o que falta);\n- "etiquetas": de 1 a 3 palavras-chave curtas em minúsculas (ex.: "android", "deploy", "voz").\n\nConversa:\n${transcript}`,
    });
    let parsed;
    try { parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return previous || null; }
    const entry = {
      title: String(parsed.titulo || parsed.title || '').trim().replace(/[."“”]+$/u, '').slice(0, 80),
      summary: String(parsed.resumo || parsed.summary || '').trim().slice(0, 400),
      tags: (Array.isArray(parsed.etiquetas || parsed.tags) ? (parsed.etiquetas || parsed.tags) : []).map((tag) => String(tag).toLowerCase().trim()).filter(Boolean).slice(0, 3),
      turnCount: source.turns.length,
      updatedAt: Date.now(),
    };
    this.summaries[threadId] = entry;
    await writeJson(SUMMARIES_FILE, this.summaries);
    // Only names conversations that never got a name (the user's titles are never replaced).
    if (this.enabled('autoTitles') && entry.title && !source.name && typeof source.rename === 'function') {
      await source.rename(entry.title).catch(() => {});
      entry.autoTitled = true;
    }
    this.emit('thread-summary', { threadId, ...entry });
    return entry;
  }
}

/** Compact text of the latest turns (user + final answers) for the summarizer. */
export function transcriptOf(turns) {
  const parts = [];
  for (const turn of turns.slice(-12)) {
    const items = Array.isArray(turn.items) ? turn.items : [];
    const user = items.find((item) => item.type === 'userMessage');
    const userText = (Array.isArray(user?.content) ? user.content : []).filter((part) => part?.type === 'text').map((part) => part.text).join(' ')
      .replace(/\[Arquivo anexado\][\s\S]*?\[\/Arquivo anexado\]/gu, '[anexo]').trim();
    const answer = [...items].reverse().find((item) => item.type === 'agentMessage' && String(item.text || '').trim());
    if (userText) parts.push(`Usuário: ${userText.slice(0, 600)}`);
    if (answer) parts.push(`Assistente: ${String(answer.text).slice(0, 700)}`);
  }
  const text = parts.join('\n');
  return text.length > 7000 ? text.slice(-7000) : text;
}
