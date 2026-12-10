// Workspace panel (right side): tabs for Overview, Browser, Terminal and Files.
// - Browser: inside Harness Desktop the agent browser (Chromium) is docked right here, live;
//   on the plain web it shows the last screenshot taken on the computer.
// - Terminal: live feed of what the agent runs on the computer, plus the VPS shell.
// - Files: browse the project folders on the VPS with previews.
// "Seguir o agente" switches to the tab where the agent is acting.
import { api } from './api.js';
import { PREFIX } from './config.js';
import { $, $$, escapeHtml as esc, toast } from './dom.js';
import { showInspector } from './layout.js';

const VIEW_KEY = 'harness-panel-view';
const FOLLOW_KEY = 'harness-follow-agent';
const desktop = () => window.harnessDesktop || null;
const hasDock = () => typeof desktop()?.browserDock === 'function';
const LAYOUT_KEY = 'harness-panel-layout';
const VIEWS = ['overview', 'browser', 'terminal', 'computer', 'files'];
const VIEW_NAME = { overview: 'Visão geral', browser: 'Navegador', terminal: 'Terminal', computer: 'Computador', files: 'Arquivos' };
// Snap-style layouts: grid areas a..d are filled in order by the chosen views.
const LAYOUTS = {
  single: { n: 1, label: 'Tela cheia', cols: '1fr', rows: '1fr', areas: ['a'], handles: [] },
  cols2: { n: 2, label: 'Duas colunas', cols: '1fr 1fr', rows: '1fr', areas: ['a b'], handles: [{ d: 'col', i: 0, from: 0, to: 0 }] },
  wideLeft: { n: 2, label: 'Principal + lateral', cols: '2fr 1fr', rows: '1fr', areas: ['a b'], handles: [{ d: 'col', i: 0, from: 0, to: 0 }] },
  rows2: { n: 2, label: 'Duas linhas', cols: '1fr', rows: '1fr 1fr', areas: ['a', 'b'], handles: [{ d: 'row', i: 0, from: 0, to: 0 }] },
  leftStack: { n: 3, label: 'Esquerda + duas à direita', cols: '1fr 1fr', rows: '1fr 1fr', areas: ['a b', 'a c'], handles: [{ d: 'col', i: 0, from: 0, to: 1 }, { d: 'row', i: 0, from: 1, to: 1 }] },
  topStack: { n: 3, label: 'Cima + duas embaixo', cols: '1fr 1fr', rows: '1fr 1fr', areas: ['a a', 'b c'], handles: [{ d: 'row', i: 0, from: 0, to: 1 }, { d: 'col', i: 0, from: 1, to: 1 }] },
  cols3: { n: 3, label: 'Três colunas', cols: '1fr 1fr 1fr', rows: '1fr', areas: ['a b c'], handles: [{ d: 'col', i: 0, from: 0, to: 0 }, { d: 'col', i: 1, from: 0, to: 0 }] },
  grid4: { n: 4, label: 'Quatro quadros', cols: '1fr 1fr', rows: '1fr 1fr', areas: ['a b', 'c d'], handles: [{ d: 'col', i: 0, from: 0, to: 1 }, { d: 'row', i: 0, from: 0, to: 1 }] },
};
const defaultTracks = (def) => ({ cols: def.cols.split(' ').map(parseFloat), rows: def.rows.split(' ').map(parseFloat) });
function trackSizes(id) {
  const def = LAYOUTS[id];
  const base = defaultTracks(def);
  const saved = ws.layout.sizes?.[id];
  const ok = (list, n) => Array.isArray(list) && list.length === n && list.every((v) => Number.isFinite(v) && v > 0);
  return { cols: ok(saved?.cols, base.cols.length) ? saved.cols : base.cols, rows: ok(saved?.rows, base.rows.length) ? saved.rows : base.rows };
}
const loadLayout = () => {
  try {
    const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
    if (v && LAYOUTS[v.id] && Array.isArray(v.cells)) return { id: v.id, cells: v.cells.filter((c) => VIEWS.includes(c)), sizes: v.sizes && typeof v.sizes === 'object' ? v.sizes : {} };
  } catch { /* ignore */ }
  return { id: 'single', cells: [], sizes: {} };
};
const ws = { view: 'overview', layout: loadLayout(), focus: 0, follow: localStorage.getItem(FOLLOW_KEY) !== '0', seq: 0, feed: [], frameAt: '', filesPath: null, browser: null, timer: null };

const TOOL_LABEL = { pc_shell: 'Terminal', pc_arquivo: 'Arquivo', pc_tela: 'Tela', pc_mouse: 'Mouse', pc_teclado: 'Teclado', pc_abrir: 'Abrir', pc_janelas: 'Janelas', pc_navegador: 'Navegador' };
const TOOL_VIEW = { pc_navegador: 'browser', pc_tela: 'browser', pc_mouse: 'browser', pc_shell: 'terminal', pc_arquivo: 'terminal', pc_teclado: 'terminal', pc_abrir: 'terminal', pc_janelas: 'terminal' };

const letters = ['a', 'b', 'c', 'd'];
const effectiveId = () => (window.innerWidth <= 980 ? 'single' : ws.layout.id);
const shownViews = () => ws.layout.cells.slice(0, LAYOUTS[effectiveId()].n);
const isShown = (view) => shownViews().includes(view);

function fillCells(preferred) {
  const n = LAYOUTS[ws.layout.id].n;
  const cells = [];
  for (const v of [...preferred, ...ws.layout.cells, 'overview', 'browser', 'terminal', 'files', 'computer']) {
    if (cells.length < n && VIEWS.includes(v) && !cells.includes(v)) cells.push(v);
  }
  ws.layout.cells = cells;
  ws.focus = Math.min(ws.focus, n - 1);
}

function saveLayout() {
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(ws.layout));
  localStorage.setItem(VIEW_KEY, ws.view);
}

function applyLayout() {
  const def = LAYOUTS[effectiveId()];
  const box = $('#panelViews');
  const cells = shownViews();
  const split = def.n > 1;
  ws.view = cells[Math.min(ws.focus, cells.length - 1)] || cells[0];
  box.dataset.layout = effectiveId();
  const tracks = trackSizes(effectiveId());
  box.style.gridTemplateColumns = tracks.cols.map((n) => `minmax(0, ${n}fr)`).join(' ');
  box.style.gridTemplateRows = tracks.rows.map((n) => `minmax(0, ${n}fr)`).join(' ');
  box.style.gridTemplateAreas = def.areas.map((row) => `"${row}"`).join(' ');
  for (const pane of $$('.panel-view')) {
    const index = cells.indexOf(pane.dataset.view);
    pane.hidden = index < 0;
    pane.style.gridArea = index < 0 ? '' : letters[index];
    pane.classList.toggle('split', split);
    pane.classList.toggle('focused', split && pane.dataset.view === ws.view);
  }
  for (const tab of $$('#panelTabs [role="tab"]')) {
    const shown = cells.includes(tab.dataset.view);
    tab.setAttribute('aria-selected', String(shown));
    tab.classList.toggle('focused', shown && tab.dataset.view === ws.view);
  }
  renderHeads(cells, split);
  renderHandles();
  $('#inspector').dataset.view = ws.view;
  $('#inspector').classList.toggle('is-split', split);
  $('#panelLayout').classList.toggle('active', split);
  if (isShown('files') && ws.filesPath === null) loadDir('');
  if (isShown('browser')) renderBrowserEmpty();
  autoWiden(isShown('browser') || split);
  syncDock();
}

// Pane headers: title, buttons to swap places with another pane, and a drag handle for the same.
function renderHeads(cells, split) {
  for (const pane of $$('.panel-view')) {
    const head = $('.pv-head', pane);
    if (!head) continue;
    head.draggable = split;
    const signature = `${split}|${cells.join(',')}`;
    if (head.dataset.sig === signature) continue; // keep the buttons stable between clicks
    head.dataset.sig = signature;
    head.replaceChildren();
    const title = document.createElement('span');
    title.className = 'pv-title';
    title.textContent = VIEW_NAME[pane.dataset.view];
    head.append(title);
    if (!split) continue;
    const swaps = document.createElement('span');
    swaps.className = 'pv-swaps';
    for (const other of cells) {
      if (other === pane.dataset.view) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pv-swap';
      button.dataset.swap = other;
      button.title = `Trocar de lugar com ${VIEW_NAME[other]}`;
      button.setAttribute('aria-label', button.title);
      const icon = $(`#panelTabs [data-view="${other}"] > span:first-child`)?.cloneNode(true);
      button.append(icon || document.createTextNode('⇄'));
      swaps.append(button);
    }
    if (swaps.children.length) { const hint = document.createElement('i'); hint.textContent = '⇄'; swaps.prepend(hint); head.append(swaps); }
  }
}

function swapViews(a, b) {
  const cells = ws.layout.cells;
  const i = cells.indexOf(a);
  const j = cells.indexOf(b);
  if (i < 0 || j < 0 || i === j) return;
  [cells[i], cells[j]] = [cells[j], cells[i]];
  if (ws.focus === i) ws.focus = j; else if (ws.focus === j) ws.focus = i;
  applyLayout();
  saveLayout();
}

// Draggable dividers between panes: they change the proportions of the chosen layout (remembered per layout).
function renderHandles() {
  const box = $('#panelViews');
  const id = effectiveId();
  const def = LAYOUTS[id];
  // Keep the same elements while dragging (pointer capture), only rebuild when the layout changes.
  if (box.dataset.handlesFor !== id) {
    $$('.pv-handle', box).forEach((node) => node.remove());
    box.dataset.handlesFor = id;
    def.handles.forEach((spec, index) => {
      const node = document.createElement('div');
      node.className = `pv-handle ${spec.d}`;
      node.dataset.handle = String(index);
      node.tabIndex = 0;
      node.setAttribute('role', 'separator');
      node.setAttribute('aria-orientation', spec.d === 'col' ? 'vertical' : 'horizontal');
      node.title = 'Arraste para redimensionar · duplo clique restaura';
      box.append(node);
    });
  }
  if (!def.handles.length) return;
  const cs = getComputedStyle(box);
  const cols = cs.gridTemplateColumns.split(' ').map(parseFloat);
  const rows = cs.gridTemplateRows.split(' ').map(parseFloat);
  if (cols.some(Number.isNaN) || rows.some(Number.isNaN)) return;
  const gap = Number.parseFloat(cs.columnGap) || 0;
  const padL = Number.parseFloat(cs.paddingLeft) || 0;
  const padT = Number.parseFloat(cs.paddingTop) || 0;
  const sum = (list, to) => list.slice(0, to + 1).reduce((a, b) => a + b, 0);
  def.handles.forEach((spec, index) => {
    const node = $(`.pv-handle[data-handle="${index}"]`, box);
    if (!node) return;
    if (spec.d === 'col') {
      const x = padL + sum(cols, spec.i) + gap * spec.i + gap / 2;
      const y0 = padT + (spec.from ? sum(rows, spec.from - 1) : 0) + gap * spec.from;
      const y1 = padT + sum(rows, spec.to) + gap * spec.to;
      Object.assign(node.style, { left: `${x - 5}px`, top: `${y0}px`, width: '10px', height: `${y1 - y0}px` });
    } else {
      const y = padT + sum(rows, spec.i) + gap * spec.i + gap / 2;
      const x0 = padL + (spec.from ? sum(cols, spec.from - 1) : 0) + gap * spec.from;
      const x1 = padL + sum(cols, spec.to) + gap * spec.to;
      Object.assign(node.style, { top: `${y - 5}px`, left: `${x0}px`, height: '10px', width: `${x1 - x0}px` });
    }
  });
}

function resizeTracks(spec, delta, startSizes, startPx) {
  const key = spec.d === 'col' ? 'cols' : 'rows';
  const sizes = startSizes[key].slice();
  const px = startPx[key];
  const pairFr = sizes[spec.i] + sizes[spec.i + 1];
  const pairPx = px[spec.i] + px[spec.i + 1];
  const min = Math.min(120, pairPx / 3);
  const first = Math.min(pairPx - min, Math.max(min, px[spec.i] + delta));
  sizes[spec.i] = pairFr * first / pairPx;
  sizes[spec.i + 1] = pairFr - sizes[spec.i];
  return { ...startSizes, [key]: sizes };
}

function applySizes(id, sizes, save) {
  ws.layout.sizes = { ...ws.layout.sizes, [id]: sizes };
  const box = $('#panelViews');
  box.style.gridTemplateColumns = sizes.cols.map((n) => `minmax(0, ${n}fr)`).join(' ');
  box.style.gridTemplateRows = sizes.rows.map((n) => `minmax(0, ${n}fr)`).join(' ');
  renderHandles();
  syncDock();
  if (save) saveLayout();
}

function bindPaneTools() {
  const box = $('#panelViews');
  new ResizeObserver(() => renderHandles()).observe(box);
  box.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('.pv-handle');
    if (!handle || event.button !== 0) return;
    const id = effectiveId();
    const spec = LAYOUTS[id].handles[Number(handle.dataset.handle)];
    const cs = getComputedStyle(box);
    const startPx = { cols: cs.gridTemplateColumns.split(' ').map(parseFloat), rows: cs.gridTemplateRows.split(' ').map(parseFloat) };
    const startSizes = trackSizes(id);
    const origin = spec.d === 'col' ? event.clientX : event.clientY;
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('resizing-panes', spec.d);
    handle.classList.add('active');
    const move = (e) => applySizes(id, resizeTracks(spec, (spec.d === 'col' ? e.clientX : e.clientY) - origin, startSizes, startPx), false);
    const done = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', done);
      handle.removeEventListener('pointercancel', done);
      document.body.classList.remove('resizing-panes', 'col', 'row');
      saveLayout();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', done);
    handle.addEventListener('pointercancel', done);
    event.preventDefault();
  });
  box.addEventListener('dblclick', (event) => {
    if (!event.target.closest('.pv-handle')) return;
    const id = effectiveId();
    const next = { ...ws.layout.sizes };
    delete next[id];
    ws.layout.sizes = next;
    applyLayout();
    saveLayout();
  });
  box.addEventListener('keydown', (event) => {
    const handle = event.target.closest?.('.pv-handle');
    const step = { ArrowLeft: -24, ArrowUp: -24, ArrowRight: 24, ArrowDown: 24 }[event.key];
    if (!handle || !step) return;
    const id = effectiveId();
    const spec = LAYOUTS[id].handles[Number(handle.dataset.handle)];
    if ((event.key.endsWith('Left') || event.key.endsWith('Right')) !== (spec.d === 'col')) return;
    const cs = getComputedStyle(box);
    const px = { cols: cs.gridTemplateColumns.split(' ').map(parseFloat), rows: cs.gridTemplateRows.split(' ').map(parseFloat) };
    applySizes(id, resizeTracks(spec, step, trackSizes(id), px), true);
    $(`.pv-handle[data-handle="${handle.dataset.handle}"]`, box)?.focus();
    event.preventDefault();
  });
  // Swap places: click a swap button in a pane header, or drag a header onto another pane.
  let dragged = null;
  const clearSwap = () => $$('.swap-target').forEach((node) => node.classList.remove('swap-target'));
  box.addEventListener('click', (event) => {
    const button = event.target.closest('.pv-swap');
    if (button) swapViews(button.closest('.panel-view').dataset.view, button.dataset.swap);
  });
  box.addEventListener('dragstart', (event) => {
    const head = event.target.closest?.('.pv-head');
    if (!head?.draggable) return;
    dragged = head.closest('.panel-view').dataset.view;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', dragged);
  });
  box.addEventListener('dragover', (event) => {
    const pane = event.target.closest?.('.panel-view.split');
    clearSwap();
    if (!dragged || !pane || pane.dataset.view === dragged) return;
    event.preventDefault();
    pane.classList.add('swap-target');
  });
  box.addEventListener('drop', (event) => {
    const pane = event.target.closest?.('.panel-view.split');
    clearSwap();
    if (!dragged || !pane) return;
    event.preventDefault();
    const from = dragged;
    dragged = null;
    swapViews(from, pane.dataset.view);
  });
  box.addEventListener('dragend', () => { dragged = null; clearSwap(); });
}

export function setPanelView(view, { reveal = false } = {}) {
  if (!VIEWS.includes(view)) return;
  const n = LAYOUTS[ws.layout.id].n;
  const index = ws.layout.cells.slice(0, n).indexOf(view);
  if (index >= 0) ws.focus = index;
  else {
    ws.layout.cells[ws.focus] = view;
    const other = ws.layout.cells.findIndex((c, i) => c === view && i !== ws.focus); // never show a view twice
    if (other >= 0) ws.layout.cells.splice(other, 1);
    fillCells([]);
  }
  if (reveal && window.innerWidth <= 980) showInspector(true);
  applyLayout();
  saveLayout();
}

function setLayout(id) {
  if (!LAYOUTS[id]) return;
  ws.layout.id = id;
  fillCells([ws.view]);
  closeLayoutPop();
  applyLayout();
  saveLayout();
}

function layoutPreview(id) {
  const def = LAYOUTS[id];
  const cells = letters.slice(0, def.n).map((l) => `<i style="grid-area:${l}"></i>`).join('');
  return `<span class="lp-grid" style="grid-template-columns:${def.cols};grid-template-rows:${def.rows};grid-template-areas:${def.areas.map((r) => `'${r}'`).join(' ')}">${cells}</span>`;
}

function closeLayoutPop() {
  $('#layoutPop').hidden = true;
  $('#panelLayout').setAttribute('aria-expanded', 'false');
  syncDock();
}

function toggleLayoutPop(force) {
  const pop = $('#layoutPop');
  const open = force ?? pop.hidden;
  if (open) {
    pop.innerHTML = `<small>Dividir o painel</small><div class="lp-list">${Object.entries(LAYOUTS).map(([id, def]) => `<button type="button" role="menuitem" class="lp-item${id === ws.layout.id ? ' on' : ''}" data-layout="${id}" title="${esc(def.label)}" aria-label="${esc(def.label)}">${layoutPreview(id)}</button>`).join('')}</div><p>Clique numa aba para trocar o conteúdo do quadro em foco. Ctrl+Shift+L abre este menu.</p>`;
  }
  pop.hidden = !open;
  $('#panelLayout').setAttribute('aria-expanded', String(open));
  syncDock();
}

// ── Browser ─────────────────────────────────────────────────────────────

function dockVisible() {
  const stage = $('#wbStage');
  if (!stage || !isShown('browser') || stage.offsetParent === null) return false;
  if (!$('#layoutPop').hidden) { // the native view would cover the menu: hide it only where they overlap
    const a = $('#layoutPop').getBoundingClientRect();
    const b = stage.getBoundingClientRect();
    if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) return false;
  }
  if (document.querySelector('dialog[open]')) return false; // native view would cover the dialog
  if (window.innerWidth <= 980 && !$('#inspector').classList.contains('open')) return false;
  return true;
}

let dockFrame = 0;
function syncDock() {
  if (!hasDock()) return;
  cancelAnimationFrame(dockFrame);
  dockFrame = requestAnimationFrame(() => {
    const visible = dockVisible();
    const rect = $('#wbStage').getBoundingClientRect();
    desktop().browserDock({ visible, x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) });
  });
}

function renderBrowserState(state) {
  ws.browser = state;
  const tabs = state?.tabs || [];
  const active = tabs[state?.active] || null;
  if (document.activeElement !== $('#wbUrl')) $('#wbUrl').value = active?.url && active.url !== 'about:blank' ? active.url : '';
  const shown = new Set(state?.split?.tabs || []);
  $('#wbTabs').innerHTML = tabs.map((tab, i) => `<button type="button" class="wb-tab${i === state.active ? ' active' : ''}${shown.has(i) ? ' shown' : ''}" data-tab="${i}" title="${esc(tab.url)}"><span>${esc(tab.title || 'Nova aba')}</span><i data-close="${i}" title="Fechar aba" aria-label="Fechar aba">×</i></button>`).join('');
  // Always offer the close button, even with a single page (a lone blank tab has nothing to close).
  $('#wbTabs').hidden = !tabs.length || (tabs.length === 1 && (!tabs[0].url || tabs[0].url === 'about:blank'));
  const canSplit = state && 'split' in state; // older desktop apps do not know the split
  $('#wbSplit').hidden = !canSplit;
  $('#wbSplit').setAttribute('aria-pressed', String(Boolean(state?.split)));
  $('#wbSplit').title = !state?.split ? 'Dividir o navegador: duas páginas lado a lado' : state.split.dir === 'cols' ? 'Passar para uma em cima da outra' : 'Voltar a uma página só';
  $('#wbSwap').hidden = !state?.split;
  $('#wbZoom').hidden = !(state && 'zoom' in state); // older desktop apps do not report the zoom
  $('#wbZoomLabel').textContent = `${state?.zoom ?? 100}%`;
  const agent = state?.agent;
  $('#wbAgent').hidden = !agent && !state?.hold;
  $('#wbAgent').classList.toggle('hold', Boolean(state?.hold));
  $('#wbAgentText').textContent = state?.hold ? 'Você assumiu o navegador. O agente está pausado aqui.' : `Agente no controle${agent?.text ? ` · ${agent.text}` : ''}`;
  $('#wbTakeover').textContent = state?.hold ? 'Devolver ao agente' : 'Assumir (Esc)';
  $('.panel-tabs [data-view="browser"] .pt-live').hidden = !agent;
  $('#wbEmpty').hidden = Boolean(tabs.length && active?.url && active.url !== 'about:blank');
  if (state?.request === 'show' && ws.follow) setPanelView('browser', { reveal: true });
  syncDock();
}

async function renderBrowserEmpty() {
  const empty = $('#wbEmpty');
  if (hasDock()) {
    $('#wbEmptyTitle').textContent = 'Navegador do agente';
    $('#wbEmptyText').textContent = 'Chromium com perfil próprio: o login que você fizer aqui fica salvo. Quando o agente navegar, você vê cada passo e pode assumir a qualquer momento.';
    if (!ws.bookmarksLoaded) {
      ws.bookmarksLoaded = true;
      try {
        const marks = await desktop().browserBookmarks();
        $('#wbBookmarks').innerHTML = marks.length ? `<small>Favoritos do ${esc(marks[0].source || 'Chrome')}</small>${marks.slice(0, 24).map((m) => `<button type="button" data-url="${esc(m.url)}" title="${esc(m.url)}">${esc(m.name || m.url)}</button>`).join('')}` : '';
      } catch { /* no Chrome profile */ }
    }
    return;
  }
  for (const b of $$('.wb-bar button, .wb-bar input')) b.disabled = true;
  $('#wbEmptyTitle').textContent = ws.frameAt ? '' : 'Navegador do agente';
  $('#wbEmptyText').innerHTML = ws.frameAt ? '' : 'Ao vivo e interativo no app <strong>Harness Desktop</strong>. Aqui no navegador aparece a última captura que o agente fez no seu computador.';
  empty.hidden = Boolean(ws.frameAt);
}

function showFrame(at) {
  if (hasDock() || !at || at === ws.frameAt) return;
  ws.frameAt = at;
  const img = $('#wbFrame');
  img.src = `${PREFIX}/api/devices/frame?t=${encodeURIComponent(at)}`;
  img.hidden = false;
  $('#wbEmpty').hidden = true;
}

function bindBrowser() {
  $('.wb-bar').addEventListener('click', (event) => {
    const action = event.target.closest('[data-wb]')?.dataset.wb;
    if (action === 'split' && hasDock()) { const dir = ws.browser?.split?.dir; desktop().browserAction('split', !dir ? 'cols' : dir === 'cols' ? 'rows' : 'off'); return; }
    if (action && hasDock()) desktop().browserAction(action);
  });
  $('#wbUrlForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $('#wbUrl').value.trim();
    if (value && hasDock()) { desktop().browserAction('go', value); $('#wbUrl').blur(); }
  });
  $('#wbTabs').addEventListener('click', (event) => {
    const close = event.target.closest('[data-close]');
    if (close) { desktop()?.browserAction('close', Number(close.dataset.close)); return; }
    const tab = event.target.closest('[data-tab]');
    if (tab) desktop()?.browserAction('select', Number(tab.dataset.tab));
  });
  $('#wbBookmarks').addEventListener('click', (event) => {
    const url = event.target.closest('[data-url]')?.dataset.url;
    if (url) desktop()?.browserAction('go', url);
  });
  $('#wbTakeover').addEventListener('click', () => desktop()?.browserAction(ws.browser?.hold ? 'release' : 'takeover'));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('#layoutPop').hidden) closeLayoutPop();
    else if (event.key === 'Escape' && ws.browser?.agent && isShown('browser')) desktop()?.browserAction('takeover');
  });
  if (hasDock()) {
    desktop().onBrowserState(renderBrowserState);
    desktop().browserAction('state');
    new ResizeObserver(syncDock).observe($('#wbStage'));
    window.addEventListener('resize', syncDock);
    // Dialogs and sheets must not end up under the native browser view.
    new MutationObserver(syncDock).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open', 'class', 'hidden'], childList: true });
  }
}

// ── Terminal: live feed of computer actions ─────────────────────────────

function describe(entry) {
  const a = entry.args || {};
  if (entry.tool === 'pc_shell') return { cmd: a.comando || '', shell: a.shell || 'powershell' };
  if (entry.tool === 'pc_navegador') return { cmd: [a.acao, a.url || a.seletor || (a.indice !== undefined ? `#${a.indice}` : '') || ''].filter(Boolean).join(' ') };
  if (entry.tool === 'pc_arquivo') return { cmd: `${a.acao || ''} ${a.caminho || ''}` };
  const rest = Object.entries(a).filter(([k]) => k !== 'computador').map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
  return { cmd: rest };
}

function renderFeed() {
  const box = $('#pcFeed');
  if (!ws.feed.length) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.innerHTML = ws.feed.map((entry) => {
    const { cmd, shell } = describe(entry);
    const time = new Date(entry.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const status = entry.status === 'running' ? '<span class="pf-run">rodando…</span>' : entry.status === 'ok' ? `<span class="pf-ok">ok · ${entry.ms ?? 0} ms</span>` : '<span class="pf-err">falhou</span>';
    const out = entry.text ? `<pre class="pf-out">${esc(entry.text)}</pre>` : '';
    return `<div class="pf-entry pf-${entry.status}"><div class="pf-head"><span class="pf-tool">${esc(TOOL_LABEL[entry.tool] || entry.tool)}${shell ? ` · ${esc(shell)}` : ''}</span><span class="pf-dev">${esc(entry.device)}</span><time>${time}</time>${status}</div>${cmd ? `<pre class="pf-cmd"><b>❯</b> ${esc(cmd)}</pre>` : ''}${out}${entry.frame ? '<button type="button" class="pf-frame" data-frame>ver captura</button>' : ''}</div>`;
  }).join('');
  if (nearBottom || ws.feedJump) box.scrollTop = box.scrollHeight;
  ws.feedJump = false;
}

async function pollFeed() {
  clearTimeout(ws.timer);
  let delay = document.hidden ? 15_000 : 2_000;
  try {
    const data = await api(`/api/devices/feed?since=${ws.seq}`);
    if (data.seq < ws.seq) { ws.seq = 0; ws.feed = []; } // server restarted
    for (const entry of data.entries) {
      const index = ws.feed.findIndex((e) => e.id === entry.id);
      if (index >= 0) ws.feed[index] = entry; else {
        ws.feed.push(entry);
        if (entry.status === 'running' && ws.seq && ws.follow) followAgent(entry);
      }
    }
    if (ws.feed.length > 60) ws.feed.splice(0, ws.feed.length - 60);
    const running = ws.feed.some((e) => e.status === 'running');
    $('.panel-tabs [data-view="terminal"] .pt-live').hidden = !running;
    if (data.entries.length) { ws.feedJump = data.entries.some((e) => e.status === 'running'); renderFeed(); }
    if (data.frame) showFrame(data.frame.at);
    ws.seq = data.seq;
    if (!data.seq && !running) delay = document.hidden ? 30_000 : 6_000;
  } catch (error) {
    delay = error.status === 401 ? 20_000 : 10_000; // not logged in yet / offline
  }
  ws.timer = setTimeout(pollFeed, delay);
}

function followAgent(entry) {
  const view = TOOL_VIEW[entry.tool];
  if (!view) return;
  if (isShown(view)) { if (view === 'terminal') setTermPane('pc'); return; }
  if (view === 'browser' && entry.tool !== 'pc_navegador' && !hasDock()) { setPanelView('browser', { reveal: true }); return; }
  if (view === 'browser' && entry.tool === 'pc_navegador' && !hasDock()) { setPanelView('terminal', { reveal: true }); return; }
  if (view === 'terminal') setTermPane('pc');
  setPanelView(view, { reveal: true });
}

function setTermPane(which) {
  for (const b of $$('[data-term]')) b.setAttribute('aria-pressed', String(b.dataset.term === which));
  for (const p of $$('[data-term-pane]')) p.hidden = p.dataset.termPane !== which;
  localStorage.setItem('harness-term-pane', which);
}

// ── Files ───────────────────────────────────────────────────────────────

const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

async function loadDir(path) {
  const list = $('#fxList');
  list.innerHTML = '<div class="skeleton-line"></div><div class="skeleton-line short"></div>';
  try {
    const data = await api(`/api/local-dir?path=${encodeURIComponent(path)}`);
    ws.filesPath = data.path;
    ws.filesParent = data.parent;
    $('#fxPath').textContent = data.path || 'Pastas de projetos';
    $('#fxPath').title = data.path || '';
    $('#fxUp').disabled = !data.path;
    list.innerHTML = data.entries.length ? data.entries.map((e) => `<button type="button" class="fx-item${e.dir ? ' dir' : ''}" data-path="${esc(e.path)}" data-dir="${e.dir ? 1 : 0}"><span class="fx-ico">${e.dir ? '📁' : fileIcon(e.name)}</span><span class="fx-name">${esc(e.name)}</span><small>${e.dir ? '' : size(e.size)}</small></button>`).join('') : '<p class="muted-note">Pasta vazia.</p>';
  } catch (error) { list.innerHTML = `<p class="muted-note">${esc(error.message)}</p>`; }
}

function fileIcon(name) {
  const ext = name.split('.').pop().toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext)) return '🖼';
  if (['html', 'htm'].includes(ext)) return '🌐';
  if (['md', 'txt'].includes(ext)) return '📝';
  if (['js', 'mjs', 'ts', 'tsx', 'kt', 'py', 'sh', 'json', 'css', 'gradle', 'yml', 'yaml', 'toml'].includes(ext)) return '⌗';
  return '📄';
}

async function previewFile(path) {
  const name = path.split('/').pop();
  const url = `${PREFIX}/api/local-files?path=${encodeURIComponent(path)}`;
  $('#fxPreviewName').textContent = name;
  $('#fxPreviewOpen').href = url;
  const body = $('#fxPreviewBody');
  const ext = name.split('.').pop().toLowerCase();
  $('#fxPreview').hidden = false;
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext)) { body.innerHTML = `<img src="${url}&preview=1" alt="${esc(name)}">`; return; }
  if (['html', 'htm'].includes(ext)) { body.innerHTML = `<iframe sandbox="allow-scripts" src="${url}&preview=1" title="${esc(name)}"></iframe>`; return; }
  body.innerHTML = '<div class="skeleton-line"></div>';
  try {
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Não foi possível abrir.');
    if (!/^text\//.test(response.headers.get('content-type') || '')) { body.innerHTML = '<p class="muted-note">Arquivo binário. Use "Abrir" para baixar.</p>'; return; }
    const text = await response.text();
    body.innerHTML = `<pre>${esc(text.slice(0, 200_000))}${text.length > 200_000 ? '\n…' : ''}</pre>`;
  } catch (error) { body.innerHTML = `<p class="muted-note">${esc(error.message)}</p>`; }
}

function bindFiles() {
  $('#fxList').addEventListener('click', (event) => {
    const item = event.target.closest('.fx-item');
    if (!item) return;
    if (item.dataset.dir === '1') { $('#fxPreview').hidden = true; loadDir(item.dataset.path); } else previewFile(item.dataset.path);
  });
  $('#fxUp').addEventListener('click', () => { $('#fxPreview').hidden = true; loadDir(ws.filesParent || ''); });
  $('#fxRefresh').addEventListener('click', () => loadDir(ws.filesPath || ''));
  $('#fxPreviewClose').addEventListener('click', () => { $('#fxPreview').hidden = true; });
}

// ── Setup ───────────────────────────────────────────────────────────────

// Sites need room: opening the Navegador tab widens a narrow panel (remembered size per mode);
// leaving it restores the previous width. Dragging the edge while on the browser saves that width.
const BROWSER_WIDTH_KEY = 'harness-browser-panel-width';
function panelMax() {
  const side = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--side-width')) || 264;
  return Math.max(260, window.innerWidth - side - 420);
}
function autoWiden(on) {
  if (window.innerWidth <= 980 || document.body.classList.contains('panel-expanded')) return;
  const root = document.documentElement;
  const current = () => Number.parseFloat(getComputedStyle(root).getPropertyValue('--inspector-width')) || 300;
  if (on && !ws.widened) {
    ws.normalWidth = current();
    const wanted = Math.min(panelMax(), Number(localStorage.getItem(BROWSER_WIDTH_KEY)) || Math.max(760, Math.round(window.innerWidth * 0.45)));
    if (wanted > ws.normalWidth) { root.style.setProperty('--inspector-width', `${wanted}px`); ws.widened = true; }
  } else if (!on && ws.widened) {
    const now = current();
    if (Math.abs(now - (ws.lastAuto || now)) > 4) localStorage.setItem(BROWSER_WIDTH_KEY, String(Math.round(now)));
    root.style.setProperty('--inspector-width', `${ws.normalWidth}px`);
    ws.widened = false;
  }
  ws.lastAuto = on && ws.widened ? current() : 0;
}

function toggleExpand() {
  const root = document.documentElement;
  const expanded = document.body.classList.toggle('panel-expanded');
  if (expanded) {
    ws.prevWidth = getComputedStyle(root).getPropertyValue('--inspector-width');
    root.style.setProperty('--inspector-width', `${Math.round(Math.max(520, window.innerWidth * 0.52))}px`);
  } else if (ws.prevWidth) root.style.setProperty('--inspector-width', ws.prevWidth);
  syncDock();
}

export function bindWorkspace() {
  // The VPS terminal card moves into the Terminal tab.
  const card = $('#serverTerminalCard');
  if (card) { card.classList.remove('collapsed'); $('#serverTerminalSlot').append(card); }
  $('#panelTabs').addEventListener('click', (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (tab) setPanelView(tab.dataset.view);
  });
  $('#panelExpand').addEventListener('click', toggleExpand);
  $('#panelLayout').addEventListener('click', () => toggleLayoutPop());
  $('#layoutPop').addEventListener('click', (event) => { const id = event.target.closest('[data-layout]')?.dataset.layout; if (id) setLayout(id); });
  document.addEventListener('pointerdown', (event) => { if (!$('#layoutPop').hidden && !event.target.closest('#layoutPop, #panelLayout')) closeLayoutPop(); });
  $('#panelViews').addEventListener('pointerdown', (event) => {
    const pane = event.target.closest('.panel-view.split');
    if (pane && pane.dataset.view !== ws.view) { ws.focus = Math.max(0, shownViews().indexOf(pane.dataset.view)); applyLayout(); saveLayout(); }
  }, true);
  window.addEventListener('resize', () => applyLayout());
  for (const pane of $$('.panel-view')) {
    const head = document.createElement('div');
    head.className = 'pv-head';
    pane.prepend(head);
  }
  bindPaneTools();
  const follow = document.createElement('button');
  follow.type = 'button';
  follow.className = 'icon-button panel-follow';
  follow.title = 'Seguir o agente: abre a aba onde ele está agindo';
  follow.textContent = '◉';
  follow.setAttribute('aria-pressed', String(ws.follow));
  follow.addEventListener('click', () => {
    ws.follow = !ws.follow;
    localStorage.setItem(FOLLOW_KEY, ws.follow ? '1' : '0');
    follow.setAttribute('aria-pressed', String(ws.follow));
    toast(ws.follow ? 'O painel vai seguir o agente.' : 'O painel não muda mais sozinho.');
  });
  $('#panelExpand').before(follow);
  for (const b of $$('[data-term]')) b.addEventListener('click', () => setTermPane(b.dataset.term));
  setTermPane(localStorage.getItem('harness-term-pane') || 'pc');
  $('#pcFeed').addEventListener('click', (event) => { if (event.target.closest('[data-frame]')) setPanelView('browser'); });
  document.addEventListener('keydown', (event) => {
    if (!event.ctrlKey || event.altKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    const view = event.shiftKey ? { o: 'overview', b: 'browser', f: 'files', k: 'computer', l: 'layout' }[key] : key === '`' || key === "'" ? 'terminal' : null;
    if (!view) return;
    event.preventDefault();
    if (view === 'layout') toggleLayoutPop(); else setPanelView(view, { reveal: true });
  });
  bindBrowser();
  bindFiles();
  fillCells([localStorage.getItem(VIEW_KEY) || 'overview']);
  ws.focus = Math.max(0, ws.layout.cells.indexOf(localStorage.getItem(VIEW_KEY)));
  applyLayout();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollFeed(); });
  pollFeed();
}
