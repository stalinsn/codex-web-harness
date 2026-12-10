// Harness Desktop: computer status in the sidebar footer, the web control switch (password
// required), the "Computadores" panel (pairing, audit, download) and the active model/effort line.
import { api } from './api.js';
import { PREFIX } from './config.js';
import { $, escapeHtml as esc, toast } from './dom.js';

const STATE = {
  offline: ['Offline', 'off'], off: ['Controle desligado', 'off'], 'waiting-web': ['Falta ligar aqui', 'wait'],
  'waiting-desktop': ['Falta ligar no PC', 'wait'], ready: ['Controlável', 'ok'], busy: ['Em uso', 'busy'],
};
const KIND = { paired: 'Pareado', online: 'Ficou online', offline: 'Ficou offline', switch: 'Chave', panic: 'Pânico', command: 'Comando', result: 'Resultado', timeout: 'Sem resposta', revoked: 'Revogado' };
const devices = { list: [], panel: null, ownId: '' };
const desktop = () => window.harnessDesktop || null;

function dialog(title, wide = false) {
  const el = document.createElement('dialog');
  el.className = `lt-dialog${wide ? ' wide' : ''}`;
  el.innerHTML = '<div class="lt-dialog-head"><strong></strong><button type="button" class="lt-close" aria-label="Fechar">×</button></div><div class="lt-dialog-body"></div>';
  el.querySelector('strong').textContent = title;
  el.querySelector('.lt-close').addEventListener('click', () => el.close());
  el.addEventListener('close', () => el.remove());
  el.addEventListener('click', (event) => { if (event.target === el) el.close(); });
  document.body.append(el);
  el.showModal();
  return { el, body: el.querySelector('.lt-dialog-body') };
}

/** Asks the login password before changing a control switch. Resolves the password or null. */
export function askPassword(message) {
  return new Promise((resolve) => {
    const { el, body } = dialog('Confirme com sua senha');
    let done = false;
    const finish = (value) => { if (done) return; done = true; resolve(value); el.close(); };
    body.innerHTML = `<p>${esc(message)}</p><form class="pc-pass"><input type="password" autocomplete="current-password" placeholder="Senha de login" required maxlength="128"><div class="lt-row" style="justify-content:flex-end"><button type="button" class="lt-btn" data-cancel>Cancelar</button><button type="submit" class="lt-btn primary">Confirmar</button></div></form>`;
    const input = body.querySelector('input');
    body.querySelector('[data-cancel]').addEventListener('click', () => finish(null));
    body.querySelector('form').addEventListener('submit', (event) => { event.preventDefault(); if (input.value) finish(input.value); });
    el.addEventListener('close', () => { if (!done) { done = true; resolve(null); } });
    setTimeout(() => input.focus(), 30);
  });
}

async function toggleWeb(device, enabled) {
  const password = await askPassword(`${enabled ? 'Ligar' : 'Desligar'} o controle de "${device.name}" pelo Web Harness. ${enabled ? 'O agente só age quando a chave do app desktop também estiver ligada.' : ''}`);
  if (!password) { render(); return; }
  try {
    const { device: updated } = await api(`/api/devices/${device.id}/control`, { method: 'POST', body: JSON.stringify({ enabled, password }) });
    apply(devices.list.map((d) => (d.id === updated.id ? updated : d)));
    toast(enabled ? 'Controle ligado no Web Harness.' : 'Controle desligado.');
  } catch (error) { toast(error.message, 'error'); render(); }
}

function primary() {
  const own = devices.ownId;
  return devices.list.find((d) => d.id === own) || devices.list.find((d) => d.state === 'busy' || d.state === 'ready') || devices.list.find((d) => d.online) || devices.list[0] || null;
}

function render() {
  const box = $('#pcStatus');
  if (!box) return;
  const device = primary();
  if (desktop() && !devices.ownId) {
    box.innerHTML = `<button type="button" class="pc-row pc-empty" data-open><span class="pc-icon">🖥</span><span class="pc-text"><strong>Este PC não está pareado</strong><small>${devices.pairing ? 'Pareando…' : 'Toque para parear'}</small></span></button>`;
    box.querySelector('[data-open]').addEventListener('click', () => pairThisComputer());
    return;
  }
  if (!device) {
    box.innerHTML = `<button type="button" class="pc-row pc-empty" data-open><span class="pc-icon">🖥</span><span class="pc-text"><strong>${desktop() ? 'Parear este computador' : 'Harness Desktop'}</strong><small>${desktop() ? 'Toque para parear' : 'Baixar o app Windows'}</small></span></button>`;
  } else {
    const [label, tone] = STATE[device.state] || [device.state, 'off'];
    const ownWaiting = desktop() && device.id === devices.ownId && device.online && !device.desktop;
    const activity = device.activity ? `em uso: ${esc(device.activity.tool)}` : ownWaiting ? 'Toque para ligar no PC' : label;
    box.innerHTML = `<div class="pc-row pc-${tone}"><button type="button" class="pc-open" data-open title="Computadores"><span class="pc-dot"></span><span class="pc-text"><strong>${esc(device.name)}</strong><small>${activity}${devices.list.length > 1 ? ` · +${devices.list.length - 1}` : ''}</small></span></button><label class="pc-switch" title="Controle pelo Web Harness (pede senha)"><input type="checkbox" ${device.web ? 'checked' : ''}><span></span></label></div>`;
    box.querySelector('input').addEventListener('change', (event) => toggleWeb(device, event.target.checked));
  }
  // Inside the desktop app, this computer's card opens the app's control window (the desktop switch lives there).
  const ownCard = desktop() && device && device.id === devices.ownId;
  box.querySelector('[data-open]').addEventListener('click', () => (ownCard ? desktop().openControl() : openPanel()));
  if (devices.panel?.isConnected) renderPanel();
}

function apply(list) { devices.list = Array.isArray(list) ? list : []; render(); }

async function pairThisComputer({ quiet = false } = {}) {
  const host = desktop();
  if (!host || devices.pairing) return;
  devices.pairing = true;
  try {
    const info = await host.info();
    const result = await api('/api/devices/register', { method: 'POST', body: JSON.stringify({ name: info.name, platform: info.platform, version: info.version }) });
    await host.pair({ token: result.token, deviceId: result.device.id, name: result.device.name });
    toast('Este computador foi pareado. Para o agente usar, ligue as duas chaves (pedem a senha).');
    await refreshDevices();
  } catch (error) { if (!quiet) toast(error.message, 'error'); } finally { devices.pairing = false; }
}

/** Inside the desktop app, an unpaired computer pairs itself (control still needs both switches). */
async function autoPair() {
  const host = desktop();
  if (!host || devices.autoPaired) return;
  const info = await host.info().catch(() => null);
  if (!info || info.deviceId) return;
  devices.autoPaired = true;
  await pairThisComputer({ quiet: true });
}

async function renderPanel() {
  const body = devices.panel?.querySelector('.lt-dialog-body');
  if (!body) return;
  const host = desktop();
  const own = host ? await host.info().catch(() => null) : null;
  const rows = devices.list.map((d) => {
    const [label, tone] = STATE[d.state] || [d.state, 'off'];
    return `<div class="pc-card pc-${tone}" data-id="${d.id}">
      <div class="pc-card-head"><span class="pc-dot"></span><strong>${esc(d.name)}</strong>${own?.deviceId === d.id ? '<em>este PC</em>' : ''}<small>${esc(label)}${d.activity ? ` · ${esc(d.activity.tool)}` : ''}</small></div>
      <div class="pc-card-grid"><span>Web Harness</span><label class="pc-switch"><input type="checkbox" data-web ${d.web ? 'checked' : ''}><span></span></label>
      <span>App desktop</span><b>${d.desktop ? 'ligado' : 'desligado'}</b>
      <span>Visto</span><b>${d.online ? 'agora' : d.lastSeen ? new Date(d.lastSeen).toLocaleString() : '—'}</b>
      <span>App</span><b>${esc(d.platform || '')} ${esc(d.version || '')}</b></div>
      <div class="lt-row"><button type="button" class="lt-btn small" data-rename>Renomear</button><button type="button" class="lt-btn small" data-revoke>Revogar</button></div></div>`;
  }).join('');
  body.innerHTML = `<p class="pc-note">O agente só controla um computador quando as <b>duas chaves</b> estão ligadas: aqui no Web Harness e no app Harness Desktop. Ligar ou desligar pede a senha de login. No PC, <b>Ctrl+Alt+End</b> corta o controle na hora.</p>
    <div class="pc-download" data-download>Procurando a versão do app…</div>
    ${host && !own?.deviceId ? '<div class="lt-row"><button type="button" class="lt-btn primary" data-pair>Parear este computador</button></div>' : ''}
    ${rows || '<p class="pc-note">Nenhum computador pareado ainda.</p>'}
    <details class="pc-audit"><summary>Registro de auditoria</summary><div data-audit>Carregando…</div></details>`;
  body.querySelector('[data-pair]')?.addEventListener('click', pairThisComputer);
  for (const card of body.querySelectorAll('.pc-card')) {
    const device = devices.list.find((d) => d.id === card.dataset.id);
    card.querySelector('[data-web]').addEventListener('change', (event) => toggleWeb(device, event.target.checked));
    card.querySelector('[data-revoke]').addEventListener('click', async () => {
      const password = await askPassword(`Revogar "${device.name}"? O app desse computador perde o acesso e precisa ser pareado de novo.`);
      if (!password) return;
      try { await api(`/api/devices/${device.id}/control`, { method: 'POST', body: JSON.stringify({ enabled: false, password }) }); await api(`/api/devices/${device.id}`, { method: 'DELETE' }); toast('Computador revogado.'); refreshDevices(); } catch (error) { toast(error.message, 'error'); }
    });
    card.querySelector('[data-rename]').addEventListener('click', () => {
      const { el, body: b } = dialog('Renomear computador');
      b.innerHTML = '<form><input maxlength="60" required><div class="lt-row" style="justify-content:flex-end"><button class="lt-btn primary">Salvar</button></div></form>';
      const input = b.querySelector('input'); input.value = device.name;
      b.querySelector('form').addEventListener('submit', async (event) => { event.preventDefault(); try { await api(`/api/devices/${device.id}/rename`, { method: 'POST', body: JSON.stringify({ name: input.value }) }); el.close(); refreshDevices(); } catch (error) { toast(error.message, 'error'); } });
    });
  }
  fetch(`${PREFIX}/desktop-release.json`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((release) => {
    const box = body.querySelector('[data-download]');
    if (!box) return;
    box.innerHTML = release
      ? (release.setupFile
        ? `<a class="lt-btn primary" href="${PREFIX}/${esc(release.setupFile)}" download>⬇ Instalar Harness Desktop ${esc(release.versionName)} para Windows</a><small>${esc(release.setupSizeLabel || '')} · Instalador: avance e conclua (não pede administrador; cria atalho e aparece em Adicionar ou remover programas). Depois o app se atualiza sozinho. SHA-256 <code>${esc(release.setupSha256.slice(0, 16))}…</code> · <a href="${PREFIX}/${esc(release.file)}" download>versão ZIP</a></small>`
        : `<a class="lt-btn primary" href="${PREFIX}/${esc(release.file)}" download>⬇ Baixar Harness Desktop ${esc(release.versionName)} para Windows</a><small>${esc(release.sizeLabel || '')} · ZIP: extraia e abra <code>HarnessDesktop.exe</code>. A partir da 0.1.3 o app se atualiza sozinho. SHA-256 <code>${esc(release.sha256.slice(0, 16))}…</code></small>`)
      : '<small>O app desktop ainda não foi publicado.</small>';
  }).catch(() => {});
  api('/api/devices/audit?limit=60').then(({ entries }) => {
    const box = body.querySelector('[data-audit]');
    if (!box) return;
    box.innerHTML = entries.length ? entries.map((e) => `<div class="pc-log"><time>${new Date(e.at).toLocaleString()}</time><b>${esc(KIND[e.kind] || e.kind)}</b> ${esc(e.deviceName || '')} ${e.tool ? `<code>${esc(e.tool)}</code>` : ''} ${e.side ? `${esc(e.side)}: ${e.enabled ? 'ligada' : 'desligada'}` : ''} ${e.ok === false ? '⚠' : ''} <span>${esc(e.detail || '')}</span></div>`).join('') : 'Nada registrado ainda.';
  }).catch(() => {});
}

export function openPanel() {
  const { el } = dialog('Computadores', true);
  devices.panel = el;
  renderPanel();
}

export async function refreshDevices() {
  try { apply((await api('/api/devices')).devices); autoPair(); } catch { /* signed out or old server */ }
}

export function onDevicesEvent(event) {
  if (event.type === 'devices-changed') apply(event.data?.devices);
}

/** Mirrors the composer's account · model · effort summary into the sidebar footer. */
function mirrorModel() {
  const source = $('#composerOptionsSummary');
  const target = $('#footerModel');
  if (!source || !target) return;
  const sync = () => { const text = source.textContent.trim(); target.textContent = text; target.title = text ? `LLM e esforço: ${text}` : ''; target.hidden = !text; };
  new MutationObserver(sync).observe(source, { childList: true, characterData: true, subtree: true });
  sync();
}

export function initDevices() {
  const bottom = $('.sidebar-bottom');
  if (bottom && !$('#pcStatus')) {
    const status = $('.connection-status', bottom);
    status.insertAdjacentHTML('beforeend', '<span class="footer-model" id="footerModel" hidden></span>');
    status.insertAdjacentHTML('afterend', '<div class="pc-status" id="pcStatus"></div>');
  }
  mirrorModel();
  render();
  refreshDevices();
  const host = desktop();
  const learnOwn = () => host?.info().then((info) => { devices.ownId = info.deviceId || ''; render(); }).catch(() => {});
  learnOwn();
  host?.onChange?.(() => { learnOwn(); refreshDevices(); });
  // "Parear agora" in the desktop app's control window asks this page to pair.
  host?.onPairRequest?.(() => pairThisComputer());
}
