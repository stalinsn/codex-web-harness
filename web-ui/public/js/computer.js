// Computador tab: the control of this computer (Harness Desktop) integrated in the Harness,
// replacing the separate control window. On the plain web it shows the paired computers.
// Also the update indicator in the sidebar footer (new Harness build / desktop app update).
import { PREFIX } from './config.js';
import { $, escapeHtml as esc, toast } from './dom.js';
import { askPassword, openPanel } from './devices.js';
import { setPanelView } from './workspace.js';

const ctl = () => window.harnessDesktop?.control || null;
const cx = { state: null, log: [], shells: null };
const LABEL = { offline: ['Offline', ''], off: ['Controle desligado', ''], 'waiting-web': ['Falta ligar no Web Harness', 'wait'], 'waiting-desktop': ['Falta ligar neste PC', 'wait'], ready: ['Controle LIGADO', 'ok'], busy: ['Agente em ação', 'busy'] };

function render() {
  const box = $('#computerView');
  if (!box) return;
  if (!ctl()) {
    box.innerHTML = window.harnessDesktop
      ? '<div class="cx-card"><strong>Atualize o app desktop</strong><p>O controle integrado chega na versão 0.1.5. Enquanto isso, use a janela de controle.</p><button type="button" class="cx-btn" data-act="legacy">Abrir controle</button></div>'
      : '<div class="cx-card"><strong>Computadores</strong><p>O controle completo (chave deste PC, pânico, shell padrão, atividade) aparece aqui dentro do app <b>Harness Desktop</b>. No navegador, você liga a chave da web e vê os computadores pareados.</p><button type="button" class="cx-btn primary" data-act="devices">Abrir Computadores</button></div>';
    return;
  }
  const s = cx.state;
  if (!s) { box.innerHTML = '<div class="skeleton-line"></div>'; return; }
  const d = s.device;
  const key = !s.paired ? null : !s.online ? 'offline' : d?.state;
  const [label, tone] = !s.paired ? ['Não pareado', ''] : LABEL[key] || ['…', ''];
  const u = s.update || {};
  const updateText = { idle: `Versão ${s.version}, a mais recente.`, checking: 'Verificando…', downloading: `Baixando a versão ${u.available}…`, ready: `Versão ${u.available} pronta. Reinicie para aplicar (a chave deste PC volta a desligada).`, error: `Não consegui atualizar: ${u.error}` }[u.status] || `Versão ${s.version}.`;
  const shellOptions = cx.shells ? [['powershell', 'PowerShell'], ['cmd', 'cmd'], ...(cx.shells.list.some((l) => l.startsWith('bash')) ? [['bash', 'Git Bash (seus aliases)']] : []), ...cx.shells.list.filter((l) => l.startsWith('wsl')).map((l) => { const n = (l.match(/distro "([^"]+)"/) || [])[1]; return [`wsl|${n}`, `WSL · ${n}`]; })] : [];
  const shellValue = cx.shells ? (cx.shells.shell === 'wsl' ? `wsl|${cx.shells.distro}` : cx.shells.shell) : '';
  box.innerHTML = `
    <div class="cx-card cx-status ${tone}">
      <div class="cx-row"><span class="cx-dot"></span><strong>${esc(label)}</strong><label class="pc-switch" title="Chave deste PC (pede senha)"><input type="checkbox" data-act="switch" ${d?.desktop ? 'checked' : ''} ${!s.paired || !s.online ? 'disabled' : ''}><span></span></label></div>
      <dl><dt>Chave deste PC</dt><dd>${d ? (d.desktop ? 'ligada' : 'desligada') : '—'}</dd><dt>Chave no Web Harness</dt><dd>${d ? (d.web ? 'ligada' : 'desligada') : '—'}</dd><dt>Conexão</dt><dd>${!s.paired ? 'não pareado' : s.online ? 'conectado' : 'tentando conectar…'}</dd><dt>Computador</dt><dd>${esc(d?.name || s.name || '—')}</dd><dt>Agora</dt><dd>${d?.activity ? `usando ${esc(d.activity.tool)}` : 'nada'}</dd></dl>
      <p class="cx-note">O agente só age com as duas chaves ligadas. Ao fechar ou reiniciar o app, a chave deste PC volta a desligada.</p>
    </div>
    <button type="button" class="cx-panic" data-act="panic">⛔ Cortar controle agora</button>
    <p class="cx-note">Atalho global: ${esc((s.panicKey || '').replace('Control', 'Ctrl'))}. Funciona sem senha.</p>
    <div class="cx-card"><div class="cx-row"><strong>Shell padrão do agente</strong><select data-act="shell">${shellOptions.map(([v, t]) => `<option value="${esc(v)}" ${v === shellValue ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></div><p class="cx-note">Bash e WSL carregam seu perfil (.bashrc/.zshrc, aliases, ssh).</p></div>
    <div class="cx-card"><div class="cx-row"><strong>Atualização do app</strong><button type="button" class="cx-btn${u.status === 'ready' ? ' primary' : ''}" data-act="${u.status === 'ready' ? 'restart' : 'check'}">${u.status === 'ready' ? 'Reiniciar e atualizar' : 'Verificar'}</button></div><p class="cx-note">${esc(updateText)}</p></div>
    <div class="cx-card"><div class="cx-row"><strong>Atividade neste PC</strong><button type="button" class="cx-btn" data-act="browser">Navegador</button></div><div class="cx-log">${cx.log.slice().reverse().map((e) => `<div class="cx-${esc(e.kind)}"><time>${new Date(e.at).toLocaleTimeString('pt-BR')}</time> ${e.tool ? `<b>${esc(e.tool)}</b> ` : ''}${esc(e.text || e.kind)}</div>`).join('') || '<p class="cx-note">Nada ainda.</p>'}</div></div>
    <details class="cx-card"><summary>Avançado</summary><p class="cx-note">Servidor: ${esc(s.serverUrl || '')} · app ${esc(s.version || '')}</p><div class="cx-row"><button type="button" class="cx-btn" data-act="devices">Computadores e auditoria</button><button type="button" class="cx-btn" data-act="advanced">Trocar servidor</button><button type="button" class="cx-btn danger" data-act="unpair">Desfazer pareamento</button></div></details>`;
}

async function onAction(event) {
  const el = event.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  try {
    if (act === 'devices') openPanel();
    else if (act === 'legacy') window.harnessDesktop?.openControl();
    else if (act === 'panic') { await ctl().panic(); toast('Controle cortado.'); }
    else if (act === 'check') { await ctl().updateCheck(); toast('Verificando atualização…'); }
    else if (act === 'restart') await ctl().updateRestart();
    else if (act === 'browser') setPanelView('browser');
    else if (act === 'advanced') await ctl().advanced();
    else if (act === 'unpair') { if (!(await askPassword('Desfazer o pareamento deste computador? Ele precisará ser pareado de novo.'))) return; cx.state = await ctl().unpair(); render(); }
  } catch (error) { toast(error.message, 'error'); }
}

async function onChange(event) {
  const el = event.target;
  try {
    if (el.dataset.act === 'switch') {
      const enabled = el.checked;
      el.checked = !enabled;
      const password = await askPassword(`${enabled ? 'Ligar' : 'Desligar'} o controle deste computador. ${enabled ? 'O agente só age quando a chave do Web Harness também estiver ligada.' : ''}`);
      if (!password) return;
      await ctl().set(enabled, password);
      toast(enabled ? 'Chave deste PC ligada.' : 'Chave deste PC desligada.');
    }
    if (el.dataset.act === 'shell') {
      const [shell, distro] = el.value.split('|');
      await ctl().setShell(shell, distro || '');
      cx.shells = { ...cx.shells, shell, distro: distro || '' };
      toast(`Shell padrão: ${el.selectedOptions[0].textContent}`);
    }
  } catch (error) { toast(error.message, 'error'); }
}

// ── Update indicator (sidebar footer) ──
const upd = { build: '', newBuild: false };
async function serverBuild() {
  const text = await fetch(`${PREFIX}/service-worker.js`, { cache: 'no-store' }).then((r) => r.text());
  return (text.match(/const BUILD = '([^']+)'/) || [])[1] || '';
}
function renderPills() {
  const box = $('#updatePills');
  if (!box) return;
  const u = cx.state?.update;
  const pills = [];
  if (upd.newBuild) pills.push('<button type="button" class="update-pill" data-pill="reload"><span class="up-dot"></span>Nova versão do Harness · <b>recarregar</b></button>');
  if (u?.status === 'ready') pills.push(`<button type="button" class="update-pill" data-pill="restart"><span class="up-dot"></span>App ${esc(u.available)} pronto · <b>reiniciar</b></button>`);
  else if (u?.status === 'downloading') pills.push(`<div class="update-pill muted"><span class="up-dot"></span>Baixando app ${esc(u.available)}…</div>`);
  box.innerHTML = pills.join('');
}
async function checkBuild() {
  try {
    const build = await serverBuild();
    if (!upd.build) upd.build = build; else if (build && build !== upd.build) upd.newBuild = true;
    renderPills();
  } catch { /* offline */ }
}

export function bindComputer() {
  $('#computerView').addEventListener('click', onAction);
  $('#computerView').addEventListener('change', onChange);
  $('#updatePills').addEventListener('click', (event) => {
    const pill = event.target.closest('[data-pill]')?.dataset.pill;
    if (pill === 'reload') location.reload();
    if (pill === 'restart') ctl()?.updateRestart();
  });
  window.harnessDesktop?.onOpenPanel?.((view) => setPanelView(view || 'computer', { reveal: true }));
  if (ctl()) {
    ctl().onState((state) => { cx.state = state; render(); renderPills(); });
    ctl().onLog((entry) => { cx.log.push(entry); if (cx.log.length > 150) cx.log.shift(); render(); });
    ctl().state().then((state) => { cx.state = state; render(); renderPills(); });
    ctl().log().then((entries) => { cx.log = entries || []; render(); });
    ctl().shells().then((shells) => { cx.shells = shells; render(); }).catch(() => {});
  }
  render();
  checkBuild();
  setInterval(checkBuild, 5 * 60_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkBuild(); });
}
