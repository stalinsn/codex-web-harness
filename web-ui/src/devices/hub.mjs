// Paired computers (Harness Desktop) that the agents can control.
// A computer is controllable only when BOTH switches are on: the web switch (turned on in the
// Web Harness) and the desktop switch (turned on in the app on that computer). Each manual change
// requires the login password. The app reaches the server with outbound long-poll requests, so the
// computer never opens a port. Commands are queued per device and answered by POST /result.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.mjs';

const STATE_FILE = join(config.codexHome, 'harness-devices.json');
const AUDIT_FILE = join(config.codexHome, 'harness-devices-audit.jsonl');
const ONLINE_MS = 45_000;
const POLL_MS = 25_000;
const MAX_DEVICES = 10;
const AUDIT_KEEP = 300;

const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
function sameHash(a, b) {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}
const httpError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
// Typed text and file contents may hold secrets: the audit keeps only their size.
const SECRET_ARGS = ['texto', 'conteudo', 'codigo'];
const redact = (args) => Object.fromEntries(Object.entries(args || {}).map(([k, v]) => [k, SECRET_ARGS.includes(k) && typeof v === 'string' ? `<${v.length} caracteres>` : v]));
const clip = (value, max = 300) => { const text = typeof value === 'string' ? value : JSON.stringify(value ?? ''); return text.length > max ? `${text.slice(0, max)}…` : text; };

export class DeviceHub {
  #devices = new Map(); // id -> stored record
  #live = new Map(); // id -> { lastSeen, queue: [], waiter, pending: Map, activity }
  #audit = [];
  #feed = []; // in-memory live feed of agent actions (shown in the workspace panel)
  #feedSeq = 0;
  #frame = null; // last screenshot returned by a pc_* tool
  #attempts = new Map();

  constructor({ auth, emit }) { this.auth = auth; this.emit = emit; }

  async load() {
    try {
      const data = JSON.parse(await readFile(STATE_FILE, 'utf8'));
      for (const device of data.devices || []) this.#devices.set(device.id, device);
    } catch { /* first run */ }
    try {
      const lines = (await readFile(AUDIT_FILE, 'utf8')).trim().split('\n').slice(-AUDIT_KEEP);
      this.#audit = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    } catch { /* no audit yet */ }
    setInterval(() => this.#sweep(), 15_000).unref();
    return this;
  }

  async #persist() {
    const temp = `${STATE_FILE}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify({ devices: [...this.#devices.values()] }, null, 2), { mode: 0o600 });
    await rename(temp, STATE_FILE);
  }

  #log(deviceId, kind, detail = {}) {
    const entry = { at: new Date().toISOString(), deviceId, deviceName: this.#devices.get(deviceId)?.name || '', kind, ...detail };
    this.#audit.push(entry);
    if (this.#audit.length > AUDIT_KEEP) this.#audit.shift();
    appendFile(AUDIT_FILE, `${JSON.stringify(entry)}\n`, { mode: 0o600 }).catch(() => {});
    this.emit('device-audit', entry, { replay: false });
  }

  #liveOf(id) {
    let live = this.#live.get(id);
    if (!live) { live = { lastSeen: 0, queue: [], waiter: null, pending: new Map(), activity: null }; this.#live.set(id, live); }
    return live;
  }

  online(id) { return Date.now() - (this.#live.get(id)?.lastSeen || 0) < ONLINE_MS; }

  #state(device) {
    const online = this.online(device.id);
    if (!online) return 'offline';
    if (device.web && device.desktop) return this.#live.get(device.id)?.activity ? 'busy' : 'ready';
    if (device.web) return 'waiting-desktop';
    if (device.desktop) return 'waiting-web';
    return 'off';
  }

  summary(device) {
    const live = this.#live.get(device.id);
    return {
      id: device.id, name: device.name, platform: device.platform, version: device.version || '',
      createdAt: device.createdAt, lastSeen: live?.lastSeen ? new Date(live.lastSeen).toISOString() : device.lastSeen || null,
      online: this.online(device.id), web: Boolean(device.web), desktop: Boolean(device.desktop),
      state: this.#state(device), activity: live?.activity || null,
    };
  }

  list() { return [...this.#devices.values()].map((d) => this.summary(d)); }
  #feedStart(id, device, tool, args) {
    this.#feed.push({ id, device: device.name, tool, args: redact(args), at: new Date().toISOString(), status: 'running', seq: ++this.#feedSeq });
    if (this.#feed.length > 60) this.#feed.shift();
  }

  #feedDone(id, ok, result, error) {
    const entry = this.#feed.find((e) => e.id === id);
    if (!entry || entry.status !== 'running') return;
    entry.status = ok ? 'ok' : 'error';
    entry.ms = Date.now() - Date.parse(entry.at);
    entry.text = ok ? String(result?.text || '').slice(0, 6000) : String(error || '').slice(0, 600);
    entry.seq = ++this.#feedSeq;
    const image = ok && result?.images?.[0];
    if (image?.data) { this.#frame = { at: new Date().toISOString(), tool: entry.tool, device: entry.device, data: image.data, mimeType: image.mimeType || 'image/png' }; entry.frame = true; }
  }

  /** Live feed for the workspace panel: recent agent actions (newest last) and the last screenshot time. */
  feed(since = 0) { return { entries: this.#feed.filter((e) => e.seq > since), seq: this.#feedSeq, frame: this.#frame ? { at: this.#frame.at, tool: this.#frame.tool, device: this.#frame.device } : null }; }

  frame() { return this.#frame; }

  audit(limit = 100) { return this.#audit.slice(-limit).reverse(); }
  #changed() { this.emit('devices-changed', { devices: this.list() }); }

  async #checkPassword(password, key) {
    const now = Date.now();
    const recent = (this.#attempts.get(key) || []).filter((t) => now - t < 10 * 60_000);
    if (recent.length >= 6) throw httpError('Muitas tentativas de senha. Aguarde alguns minutos.', 429);
    const ok = this.auth.state?.passwordHash && await this.auth.verifyPassword(String(password || ''), this.auth.state.passwordHash);
    if (!ok) { recent.push(now); this.#attempts.set(key, recent); throw httpError('Senha incorreta.', 403); }
    this.#attempts.delete(key);
  }

  /** Called from the Web Harness page running inside the desktop app (browser session). */
  async register({ name, platform, version }) {
    if (this.#devices.size >= MAX_DEVICES) throw httpError('Limite de computadores pareados atingido. Revogue um antes.', 409);
    // Re-pairing the same computer replaces its old, offline entry instead of piling up duplicates.
    for (const old of [...this.#devices.values()]) {
      if (old.name === String(name || '') && old.platform === String(platform || '') && !this.online(old.id)) await this.revoke(old.id);
    }
    const token = randomBytes(32).toString('base64url');
    const device = {
      id: randomUUID(), name: String(name || 'Computador').slice(0, 60), platform: String(platform || '').slice(0, 30),
      version: String(version || '').slice(0, 20), tokenHash: hashToken(token), createdAt: new Date().toISOString(), web: false, desktop: false,
    };
    this.#devices.set(device.id, device);
    await this.#persist();
    this.#log(device.id, 'paired', { platform: device.platform });
    this.#changed();
    return { device: this.summary(device), token };
  }

  authenticate(authorization) {
    const token = String(authorization || '').replace(/^Bearer\s+/iu, '');
    if (!token) return null;
    const hash = hashToken(token);
    for (const device of this.#devices.values()) if (sameHash(device.tokenHash, hash)) return device;
    return null;
  }

  async setSwitch(id, side, enabled, password, { panic = false, origin = '', reason = '' } = {}) {
    const device = this.#devices.get(id);
    if (!device) throw httpError('Computador não encontrado.', 404);
    if (!['web', 'desktop'].includes(side)) throw httpError('Chave inválida.');
    // Turning OFF from the panic button needs no password: it must work instantly.
    if (!(panic && !enabled)) await this.#checkPassword(password, 'control');
    device[side] = Boolean(enabled);
    await this.#persist();
    this.#log(id, panic && !reason ? 'panic' : 'switch', { side, enabled: Boolean(enabled), origin: reason ? `${origin} (${reason})` : origin });
    if (!(device.web && device.desktop)) this.#rejectAll(id, panic ? 'Controle cortado pelo botão de pânico no computador.' : 'O controle do computador foi desligado.');
    this.#changed();
    return this.summary(device);
  }

  async revoke(id) {
    if (!this.#devices.has(id)) throw httpError('Computador não encontrado.', 404);
    this.#rejectAll(id, 'Computador revogado.');
    this.#log(id, 'revoked');
    this.#devices.delete(id);
    this.#live.get(id)?.waiter?.(null);
    this.#live.delete(id);
    await this.#persist();
    this.#changed();
  }

  async rename(id, name) {
    const device = this.#devices.get(id);
    if (!device) throw httpError('Computador não encontrado.', 404);
    device.name = String(name || device.name).slice(0, 60);
    await this.#persist();
    this.#changed();
    return this.summary(device);
  }

  /** Long poll from the app: marks the device online and hands over queued commands. */
  async poll(device, { version } = {}) {
    const live = this.#liveOf(device.id);
    const wasOnline = this.online(device.id);
    live.lastSeen = Date.now();
    if (version && version !== device.version) { device.version = String(version).slice(0, 20); this.#persist().catch(() => {}); }
    if (!wasOnline) { this.#log(device.id, 'online'); this.#changed(); }
    const take = () => ({ commands: live.queue.splice(0), device: this.summary(device) });
    if (live.queue.length) return take();
    live.waiter?.(null);
    await new Promise((resolve) => {
      const timer = setTimeout(() => { if (live.waiter === done) live.waiter = null; resolve(); }, POLL_MS);
      const done = () => { clearTimeout(timer); if (live.waiter === done) live.waiter = null; resolve(); };
      live.waiter = done;
    });
    live.lastSeen = Date.now();
    return take();
  }

  result(device, { id, ok, result, error }) {
    const live = this.#live.get(device.id);
    const pending = live?.pending.get(id);
    if (!pending) return false;
    live.pending.delete(id);
    clearTimeout(pending.timer);
    live.activity = live.pending.size ? live.activity : null;
    this.#log(device.id, 'result', { tool: pending.tool, ok: Boolean(ok), detail: ok ? '' : clip(error, 200), ms: Date.now() - pending.started });
    this.#feedDone(id, ok, ok ? result : null, error);
    this.#changed();
    if (ok) pending.resolve(result || {}); else pending.reject(httpError(String(error || 'Falha no computador.'), 422));
    return true;
  }

  #rejectAll(id, message) {
    const live = this.#live.get(id);
    if (!live) return;
    live.queue.splice(0);
    for (const [key, pending] of live.pending) { clearTimeout(pending.timer); pending.reject(httpError(message, 409)); live.pending.delete(key); }
    live.activity = null;
  }

  #pick(name) {
    const all = [...this.#devices.values()];
    if (!all.length) throw httpError('Nenhum computador pareado. Instale o Harness Desktop e pareie em Computadores.', 409);
    const wanted = name ? all.filter((d) => d.name.toLowerCase() === String(name).toLowerCase() || d.id === name) : all;
    if (!wanted.length) throw httpError(`Computador "${name}" não encontrado. Pareados: ${all.map((d) => d.name).join(', ')}.`, 404);
    const ready = wanted.filter((d) => this.online(d.id) && d.web && d.desktop);
    if (ready.length) return ready[0];
    const d = wanted[0];
    const reason = !this.online(d.id) ? 'está offline (o app Harness Desktop não está aberto ou sem conexão)'
      : !d.web ? 'está com o controle desligado no Web Harness' : 'está com o controle desligado no app desktop';
    throw httpError(`O computador "${d.name}" ${reason}. Peça ao usuário para ligar as duas chaves de controle.`, 409);
  }

  /** Called by the MCP bridge: runs one tool on a controllable computer and waits for the answer. */
  invoke({ tool, args = {}, device: name = '', timeoutMs = 120_000 }) {
    const device = this.#pick(name);
    const live = this.#liveOf(device.id);
    const id = randomUUID();
    const limit = Math.min(Math.max(Number(timeoutMs) || 120_000, 5_000), 15 * 60_000);
    this.#log(device.id, 'command', { tool, detail: clip(redact(args), 300) });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        live.pending.delete(id);
        const queued = live.queue.findIndex((c) => c.id === id);
        if (queued >= 0) live.queue.splice(queued, 1);
        if (!live.pending.size) live.activity = null;
        this.#log(device.id, 'timeout', { tool });
        this.#feedDone(id, false, null, 'sem resposta do computador');
        this.#changed();
        reject(httpError(`O computador não respondeu em ${Math.round(limit / 1000)} s.`, 504));
      }, limit + 5_000);
      live.pending.set(id, { tool, resolve, reject, timer, started: Date.now() });
      this.#feedStart(id, device, tool, args);
      live.queue.push({ id, tool, args, timeoutMs: limit });
      live.activity = { tool, since: new Date().toISOString() };
      live.waiter?.();
      this.#changed();
    });
  }

  #sweep() {
    let changed = false;
    for (const [id, live] of this.#live) {
      const offline = Date.now() - live.lastSeen >= ONLINE_MS;
      if (offline && live.lastSeen && !live.wentOffline) {
        live.wentOffline = true; changed = true;
        const device = this.#devices.get(id);
        if (device) { device.lastSeen = new Date(live.lastSeen).toISOString(); this.#persist().catch(() => {}); }
        this.#rejectAll(id, 'O computador ficou offline.');
        this.#log(id, 'offline');
      } else if (!offline) live.wentOffline = false;
    }
    if (changed) this.#changed();
  }
}
