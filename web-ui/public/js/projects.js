// Projects, working directory and colour tagging in the sidebar tree.
import { api } from './api.js';
import { PINNED_THREAD_SECTION_ID, PROJECT_COLOR_OPTIONS } from './config.js';
import { newChat } from './conversation.js';
import { $, $$, installIcons, toast } from './dom.js';
import { setCardSummary } from './inspector-layout.js';
import { state } from './state.js';
import { ask } from './local-tools.js';
import { createThreadRow, renderThreads } from './thread-list.js';

let pendingProjectRevealId = '';
let pendingThreadRevealId = '';

export function pathIsWithin(path, root) {
  const base = String(root || '').replace(/\/+$/, '');
  const target = String(path || '');
  return Boolean(base && target && (target === base || target.startsWith(base + '/')));
}

export function projectForThread(thread) {
  if (!thread) return null;
  const cwd = thread.cwd || thread.workingDirectory || thread.workspace?.cwd || '';
  const cwdProject = state.projects
    .filter((project) => pathIsWithin(cwd, project.cwd))
    .sort((left, right) => right.cwd.length - left.cwd.length)[0];
  return cwdProject || state.projects.find((project) => (project.threadIds || []).includes(thread.id)) || null;
}

export function threadBelongsToProject(thread, project) {
  return projectForThread(thread)?.id === project.id;
}

export function threadDisplayTitle(thread) {
  const name = String(thread?.name || '').trim();
  if (name && !/^#\s*Files mentioned by the user\s*:/i.test(name)) return name.split(/\r?\n/, 1)[0].trim().slice(0, 100) || 'Nova conversa';
  const preview = String(thread?.preview || '').trim();
  if (/^#\s*Files mentioned by the user\s*:/i.test(preview)) return 'Conversa com arquivo anexado';
  return preview.split(/\r?\n/, 1)[0].trim().slice(0, 100) || 'Nova conversa';
}

export function updateWorkingDirectory(path) {
  state.cwd = path;
  localStorage.setItem('codex-cwd', path);
  $('#cwdLabel').textContent = path;
  $('#inspectorCwd').textContent = path;
  setCardSummary('environment', path.split('/').filter(Boolean).pop() || '/');
  renderConversationContext();
}

export function renderConversationContext() {
  const badge = $('#conversationContext');
  const activeProjectId = state.selectedThreadId ? state.activeThreadProjectId : state.selectedProjectId;
  const project = state.projects.find((item) => item.id === activeProjectId) || null;
  if (badge) {
    badge.textContent = project ? `Projeto · ${project.name}` : 'Geral · sem projeto';
    badge.title = project ? `Esta conversa usa o projeto ${project.name} (${project.cwd})` : 'Esta conversa não está vinculada a um projeto.';
  }
  const select = $('#chatContextSelect');
  if (!select) return;
  const current = state.selectedProjectId;
  select.replaceChildren(new Option('Dúvida geral · sem projeto', ''));
  state.projects.forEach((item) => select.add(new Option(`Desenvolver em · ${item.name}`, item.id)));
  select.value = state.projects.some((item) => item.id === current) ? current : '';
}

export function associateThreadWithSelectedProject(threadId) {
  const project = state.projects.find((item) => item.id === state.selectedProjectId);
  if (!project || !threadId) return;
  if (!Array.isArray(project.threadIds)) project.threadIds = [];
  if (!project.threadIds.includes(threadId)) project.threadIds.push(threadId);
  renderProjects();
}

export function projectColor(project) {
  const color = state.projectColors[project?.id];
  return PROJECT_COLOR_OPTIONS.some((option) => option.color === color) ? color : '';
}

export function threadColor(thread) {
  const color = state.threadColors[thread?.id];
  return PROJECT_COLOR_OPTIONS.some((option) => option.color === color) ? color : '';
}

function cacheLabelColors() {
  try {
    localStorage.setItem('codex-project-colors', JSON.stringify(state.projectColors));
    localStorage.setItem('codex-thread-colors', JSON.stringify(state.threadColors));
  } catch { /* server storage remains authoritative if this browser cannot cache */ }
}

function closeProjectColorMenus() {
  $$('.project-color-popover').forEach((popover) => {
    if (popover.matches(':popover-open')) popover.hidePopover();
    popover.remove();
  });
}

function setProjectColor(projectId, color) {
  if (color) state.projectColors[projectId] = color;
  else delete state.projectColors[projectId];
  cacheLabelColors();
  renderThreads(state.threads, $('#threadSearch').value.trim());
  persistLabelColor('project', projectId, color);
}

function setThreadColor(threadId, color) {
  if (color) state.threadColors[threadId] = color;
  else delete state.threadColors[threadId];
  cacheLabelColors();
  renderThreads(state.threads, $('#threadSearch').value.trim());
  persistLabelColor('thread', threadId, color);
}

function persistLabelColor(scope, id, color) {
  api(`/api/labels/${scope}/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ color }),
  }).catch((error) => toast(`A cor foi aplicada neste navegador, mas não foi sincronizada com a VPS: ${error.message}`, 'error'));
}

export async function syncLabelColors() {
  const labels = await api('/api/labels/migrate', {
    method: 'POST',
    body: JSON.stringify({ projectColors: state.projectColors, threadColors: state.threadColors }),
  });
  const projectColors = labels.projectColors || {};
  const threadColors = labels.threadColors || {};
  const changed = JSON.stringify(state.projectColors) !== JSON.stringify(projectColors)
    || JSON.stringify(state.threadColors) !== JSON.stringify(threadColors);
  state.projectColors = projectColors;
  state.threadColors = threadColors;
  cacheLabelColors();
  if (changed) {
    renderProjects();
    renderThreads(state.threads, $('#threadSearch')?.value.trim() || '');
  }
}

function openProjectColorMenu(project, trigger) {
  closeProjectColorMenus();
  const popover = document.createElement('div');
  popover.className = 'project-color-popover';
  popover.setAttribute('popover', 'auto');
  popover.setAttribute('role', 'menu');
  popover.setAttribute('aria-label', `Cor das conversas de ${project.name}`);
  const title = document.createElement('strong');
  title.textContent = 'Etiqueta do projeto';
  popover.append(title);
  const choices = [{ color: '', label: 'Cor padrão' }, ...PROJECT_COLOR_OPTIONS];
  choices.forEach((option) => {
    const choice = document.createElement('button');
    choice.type = 'button';
    choice.className = 'project-color-choice';
    choice.setAttribute('role', 'menuitemradio');
    choice.setAttribute('aria-checked', String(projectColor(project) === option.color));
    const swatch = document.createElement('span');
    swatch.className = `project-color-swatch${option.color ? '' : ' default'}`;
    if (option.color) swatch.style.setProperty('--project-color', option.color);
    const label = document.createElement('span');
    label.textContent = option.label;
    choice.append(swatch, label);
    choice.addEventListener('click', () => { popover.hidePopover(); setProjectColor(project.id, option.color); });
    popover.append(choice);
  });
  document.body.append(popover);
  popover.showPopover();
  const rect = trigger.getBoundingClientRect();
  const height = popover.getBoundingClientRect().height;
  popover.style.left = `${Math.max(8, Math.min(innerWidth - 208, rect.right - 204))}px`;
  popover.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, rect.bottom + 5))}px`;
  popover.querySelector('button')?.focus();
}

export function openThreadColorMenu(thread, trigger) {
  closeProjectColorMenus();
  const color = threadColor(thread);
  const popover = document.createElement('div');
  popover.className = 'project-color-popover thread-color-popover';
  popover.setAttribute('popover', 'auto');
  popover.setAttribute('role', 'menu');
  popover.setAttribute('aria-label', `Cor da conversa ${threadDisplayTitle(thread)}`);
  const title = document.createElement('strong');
  title.textContent = 'Cor da conversa';
  popover.append(title);
  const choices = [{ color: '', label: 'Cor padrão' }, ...PROJECT_COLOR_OPTIONS];
  choices.forEach((option) => {
    const choice = document.createElement('button');
    choice.type = 'button';
    choice.className = 'project-color-choice';
    choice.setAttribute('role', 'menuitemradio');
    choice.setAttribute('aria-checked', String(color === option.color));
    const swatch = document.createElement('span');
    swatch.className = `project-color-swatch${option.color ? '' : ' default'}`;
    if (option.color) swatch.style.setProperty('--project-color', option.color);
    const label = document.createElement('span');
    label.textContent = option.label;
    choice.append(swatch, label);
    choice.addEventListener('click', () => { popover.hidePopover(); setThreadColor(thread.id, option.color); });
    popover.append(choice);
  });
  document.body.append(popover);
  popover.showPopover();
  const rect = trigger.getBoundingClientRect();
  const height = popover.getBoundingClientRect().height;
  popover.style.left = `${Math.max(8, Math.min(innerWidth - 208, rect.right - 204))}px`;
  popover.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, rect.bottom + 5))}px`;
  popover.querySelector('button')?.focus();
}

export function renderProjects() {
  const list = $('#projectList');
  if (!list) return;
  const navigation = $('#sidebarNavigation');
  const previousScrollTop = navigation?.scrollTop || 0;
  closeProjectColorMenus();
  $$('.project-tree-thread-actions-popover').forEach((popover) => popover.remove());
  list.replaceChildren();

  const all = document.createElement('button');
  all.type = 'button';
  all.className = 'project-item' + (state.selectedProjectId ? '' : ' active');
  all.innerHTML = '<span class="icon" data-icon="folder"></span>';
  const allLabel = document.createElement('span');
  allLabel.className = 'project-item-label';
  allLabel.textContent = 'Todas as conversas';
  all.append(allLabel);
  all.addEventListener('click', () => selectProject(''));
  list.append(all);

  const query = $('#threadSearch')?.value.trim() || '';
  if (!state.archivedView) {
    const unassignedThreads = state.threads.filter((thread) => !projectForThread(thread));
    const unassignedNode = document.createElement('div');
    unassignedNode.className = 'project-tree-node unassigned-tree-node';
    unassignedNode.dataset.projectId = 'unassigned';
    const unassignedRow = document.createElement('div');
    unassignedRow.className = 'project-tree-row';
    const unassignedToggle = document.createElement('button');
    unassignedToggle.type = 'button';
    unassignedToggle.className = 'project-tree-toggle';
    const isUnassignedExpanded = state.unassignedExpanded && !query;
    unassignedToggle.setAttribute('aria-expanded', String(isUnassignedExpanded));
    unassignedToggle.setAttribute('aria-label', `${isUnassignedExpanded ? 'Recolher' : 'Expandir'} conversas sem projeto`);
    unassignedToggle.innerHTML = '<span class="icon" data-icon="chevron"></span>';
    unassignedToggle.addEventListener('click', () => {
      state.unassignedExpanded = !state.unassignedExpanded;
      localStorage.setItem('codex-unassigned-expanded', String(state.unassignedExpanded));
      if (state.unassignedExpanded) pendingProjectRevealId = 'unassigned';
      renderThreads(state.threads, $('#threadSearch').value.trim());
    });
    const unassignedButton = document.createElement('button');
    unassignedButton.type = 'button';
    unassignedButton.className = 'project-item';
    unassignedButton.title = 'Conversas que não pertencem a nenhum projeto';
    unassignedButton.innerHTML = '<span class="icon" data-icon="folder"></span>';
    const unassignedLabel = document.createElement('span');
    unassignedLabel.className = 'project-item-label';
    unassignedLabel.textContent = 'Sem projeto';
    const unassignedCount = document.createElement('span');
    unassignedCount.className = 'project-count';
    unassignedCount.textContent = String(unassignedThreads.length);
    unassignedButton.append(unassignedLabel, unassignedCount);
    unassignedButton.addEventListener('click', () => {
      state.unassignedExpanded = true;
      localStorage.setItem('codex-unassigned-expanded', 'true');
      selectProject('');
    });
    unassignedRow.append(unassignedToggle, unassignedButton, newChatButton('Sem projeto', () => selectProject('')));
    unassignedNode.append(unassignedRow);
    const unassignedChildren = document.createElement('div');
    unassignedChildren.className = 'project-tree-children';
    unassignedChildren.hidden = !isUnassignedExpanded;
    if (isUnassignedExpanded) {
      const rows = unassignedThreads.filter((thread) => thread.section?.id !== PINNED_THREAD_SECTION_ID);
      if (!rows.length) {
        const empty = document.createElement('div');
        empty.className = 'project-tree-empty';
        empty.textContent = unassignedThreads.length ? 'As conversas fixadas aparecem na lista abaixo.' : 'Nenhuma conversa sem projeto.';
        unassignedChildren.append(empty);
      } else {
        rows.forEach((thread) => unassignedChildren.append(createThreadRow(thread, { nested: true, showUnassigned: true })));
      }
    }
    unassignedNode.append(unassignedChildren);
    list.append(unassignedNode);
  }

  const buildProjectNode = (project) => {
    const node = document.createElement('div');
    node.className = 'project-tree-node';
    node.dataset.projectId = project.id;
    const row = document.createElement('div');
    row.className = 'project-tree-row';
    row.dataset.projectId = project.id;
    row.draggable = true;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'project-tree-toggle';
    const isExpanded = project.id === state.selectedProjectId && project.id === state.expandedProjectId && !query && !state.archivedView;
    toggle.setAttribute('aria-expanded', String(isExpanded));
    toggle.setAttribute('aria-label', `${isExpanded ? 'Recolher' : 'Expandir'} conversas de ${project.name}`);
    toggle.innerHTML = '<span class="icon" data-icon="chevron"></span>';
    toggle.addEventListener('click', () => {
      if (isExpanded) {
        state.expandedProjectId = '';
        localStorage.removeItem('codex-expanded-project');
        renderThreads(state.threads, $('#threadSearch').value.trim());
      } else selectProject(project.id);
    });
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'project-item' + (project.id === state.selectedProjectId ? ' active' : '');
    button.title = project.pcPath ? `${project.cwd}\nNo computador${project.pcDevice ? ` (${project.pcDevice})` : ''}: ${project.pcPath}` : project.cwd;
    if (projectColor(project)) button.style.setProperty('--project-color', projectColor(project));
    button.innerHTML = '<span class="icon" data-icon="folder"></span>';
    const label = document.createElement('span');
    label.className = 'project-item-label';
    label.textContent = project.name;
    if (project.pcPath) { const pc = document.createElement('i'); pc.className = 'project-pc-mark'; pc.textContent = '🖥'; pc.title = `Pasta no computador: ${project.pcPath}`; label.append(pc); }
    const count = document.createElement('span');
    count.className = 'project-count';
    count.textContent = String(state.threads.filter((thread) => threadBelongsToProject(thread, project)).length);
    if (count.textContent === '0') button.classList.add('project-empty');
    button.append(label, count);
    button.addEventListener('click', () => selectProject(project.id));
    const colorButton = document.createElement('button');
    colorButton.type = 'button';
    colorButton.className = `project-color-trigger${projectColor(project) ? ' has-color' : ''}`;
    colorButton.setAttribute('aria-label', `Escolher cor das conversas de ${project.name}`);
    colorButton.title = 'Escolher cor das conversas deste projeto';
    const colorSwatch = document.createElement('span');
    colorSwatch.className = `project-color-swatch${projectColor(project) ? '' : ' default'}`;
    if (projectColor(project)) colorSwatch.style.setProperty('--project-color', projectColor(project));
    colorButton.append(colorSwatch);
    colorButton.addEventListener('click', () => openProjectColorMenu(project, colorButton));
    const moveButton = document.createElement('button');
    moveButton.type = 'button';
    moveButton.className = 'project-color-trigger project-move-trigger';
    moveButton.setAttribute('aria-label', `Mover ${project.name} para uma pasta`);
    moveButton.title = 'Mover para uma pasta';
    moveButton.textContent = '⋯';
    moveButton.addEventListener('click', () => openProjectMoveMenu(project, moveButton));
    row.append(toggle, button, newChatButton(project.name, () => selectProject(project.id)), colorButton);
    if (state.projectGroups.length || canPickPcFolder()) row.append(moveButton);
    node.append(row);

    const children = document.createElement('div');
    children.className = 'project-tree-children';
    children.hidden = !isExpanded;
    if (isExpanded) {
      const allProjectThreads = state.threads.filter((thread) => threadBelongsToProject(thread, project));
      const projectThreads = allProjectThreads.filter((thread) => thread.section?.id !== PINNED_THREAD_SECTION_ID);
      if (!projectThreads.length) {
        const empty = document.createElement('div');
        empty.className = 'project-tree-empty';
        empty.textContent = allProjectThreads.length ? 'As conversas fixadas aparecem na lista abaixo.' : 'Este projeto ainda não tem conversas.';
        children.append(empty);
      } else {
        const groupHeading = document.createElement('div');
        groupHeading.className = 'thread-group-heading project-tree-group-heading';
        groupHeading.textContent = 'Recentes';
        children.append(groupHeading);
        projectThreads.forEach((thread) => {
          children.append(createThreadRow(thread, { nested: true }));
        });
      }
    }
    node.append(children);
    return node;
  };
  renderProjectFolders(list, buildProjectNode);
  installIcons();
  renderConversationContext();
  if (navigation) {
    navigation.scrollTop = previousScrollTop;
    const projectNode = pendingProjectRevealId
      ? [...list.querySelectorAll('.project-tree-node')].find((node) => node.dataset.projectId === pendingProjectRevealId)
      : null;
    const threadRow = pendingThreadRevealId
      ? [...list.querySelectorAll('.project-thread-row')].find((row) => row.dataset.threadId === pendingThreadRevealId)
      : null;
    const target = threadRow
      || (projectNode?.querySelector('.project-tree-children .project-thread-row') || projectNode?.querySelector('.project-tree-row'));
    if (target) {
      const viewport = navigation.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      if (rect.top < viewport.top) navigation.scrollTop -= viewport.top - rect.top;
      else if (rect.bottom > viewport.bottom) navigation.scrollTop += rect.bottom - viewport.bottom;
    }
  }
  pendingProjectRevealId = '';
  if (!pendingThreadRevealId || [...list.querySelectorAll('.project-thread-row')].some((row) => row.dataset.threadId === pendingThreadRevealId)) pendingThreadRevealId = '';
}

export function revealProjectThread(threadId) {
  pendingThreadRevealId = threadId || '';
}

function newChatButton(name, onClick) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'project-new-chat';
  b.title = `Nova conversa em ${name}`; b.setAttribute('aria-label', b.title);
  b.innerHTML = '<span class="icon" data-icon="plus"></span>';
  b.addEventListener('click', (event) => { event.stopPropagation(); onClick(); newChat(); });
  return b;
}

export function selectProject(id, { folderPath = null, updateActiveThread = false } = {}) {
  const project = state.projects.find((item) => item.id === id) || null;
  state.selectedProjectId = project?.id || '';
  if (state.selectedProjectId) localStorage.setItem('codex-project', state.selectedProjectId);
  else {
    localStorage.removeItem('codex-project');
    state.expandedProjectId = '';
    localStorage.removeItem('codex-expanded-project');
  }
  if (project) {
    if (project.groupId && folderCollapsed(project.groupId)) setFolderCollapsed(project.groupId, false);
    state.expandedProjectId = project.id;
    localStorage.setItem('codex-expanded-project', project.id);
    pendingProjectRevealId = project.id;
  }
  if (folderPath) updateWorkingDirectory(folderPath);
  else if (!state.selectedThreadId) updateWorkingDirectory(project?.cwd || state.defaultCwd || state.cwd);
  if (updateActiveThread && state.selectedThreadId) state.activeThreadProjectId = project?.id || '';
  renderConversationContext();
  renderThreads(state.threads, $('#threadSearch').value.trim());
}

function projectSlug(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'novo-projeto';
}

export function updateProjectDirectoryField() {
  const createDirectory = $('#projectCreateDirectory').checked;
  const path = $('#projectPath');
  path.readOnly = createDirectory;
  $('#projectDialogCopy').textContent = createDirectory
    ? 'A pasta será criada dentro da área de projetos da VPS. O Codex começará uma conversa já vinculada a ela.'
    : 'Converse com o Codex dentro de uma pasta existente. As conversas iniciadas nela aparecem agrupadas no projeto.';
  $('#projectsRootLabel').textContent = state.projectsRoot || `${state.defaultCwd}/projects`;
  if (createDirectory) {
    const name = $('#projectName').value.trim();
    path.value = `${state.projectsRoot || `${state.defaultCwd}/projects`}/${projectSlug(name)}`;
  }
}

export function openProjectDialog(createDirectory = false) {
  pcChoice = null;
  renderPcChoice();
  $('#projectForm').reset();
  $('#projectName').value = '';
  $('#projectCreateDirectory').checked = createDirectory;
  $('#projectPath').value = createDirectory ? '' : state.cwd;
  updateProjectDirectoryField();
  $('#projectDialog').showModal();
  $('#projectName').focus();
}

export async function createProject(event) {
  event.preventDefault();
  const name = $('#projectName').value.trim();
  const cwd = $('#projectPath').value.trim();
  const createDirectory = $('#projectCreateDirectory').checked;
  try {
    const data = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, cwd, createDirectory, ...(pcChoice ? { pcPath: pcChoice.path, pcDevice: pcChoice.host } : {}) }) });
    state.projects = data.projects || [];
    $('#projectDialog').close();
    $('#projectForm').reset();
    selectProject(data.project.id);
    if (createDirectory) newChat();
    toast('Projeto criado.');
  } catch (error) {
    toast(error.message, 'error');
  }
}

// ── Projetos que vivem no computador do usuário (Harness Desktop) ───────
// The agent runs on the VPS, so such a project keeps a VPS folder for notes and remembers the PC folder;
// the first message of each conversation tells the agent to use pc_shell / pc_arquivo there.

let pcChoice = null; // { path, host } chosen in the new-project dialog
const canPickPcFolder = () => typeof window.harnessDesktop?.pickFolder === 'function';

function renderPcChoice() {
  const row = $('#projectPcRow');
  if (!row) return;
  row.hidden = !canPickPcFolder();
  $('#projectPcPath').textContent = pcChoice ? pcChoice.path : 'Opcional: use quando o código já está neste computador.';
  $('#projectPcClear').hidden = !pcChoice;
  $('#projectPcPick').textContent = pcChoice ? '🖥 Trocar a pasta…' : '🖥 Escolher uma pasta deste computador…';
  const box = $('#projectCreateDirectory');
  if (pcChoice) { box.checked = true; box.disabled = true; } else box.disabled = false;
  updateProjectDirectoryField();
}

async function pickPcFolder() {
  try {
    const picked = await window.harnessDesktop.pickFolder();
    if (!picked) return null;
    return picked;
  } catch (error) { toast(`Não foi possível abrir o seletor de pastas: ${error.message}`, 'error'); return null; }
}

const folderName = (path) => String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'projeto';

async function linkPcFolder(project, remove = false) {
  const picked = remove ? { path: '', host: '' } : await pickPcFolder();
  if (!picked) return;
  try {
    const data = await api(`/api/projects/${encodeURIComponent(project.id)}/pc-folder`, { method: 'PUT', body: JSON.stringify({ pcPath: picked.path, pcDevice: picked.host }) });
    state.projects = data.projects || state.projects;
    renderProjects();
    toast(remove ? 'Pasta do computador desvinculada.' : `Pasta vinculada: ${picked.path}`);
  } catch (error) { toast(error.message, 'error'); }
}

export function bindPcProjectDialog() {
  $('#projectPcPick')?.addEventListener('click', async () => {
    const picked = await pickPcFolder();
    if (!picked) return;
    pcChoice = picked;
    if (!$('#projectName').value.trim()) $('#projectName').value = folderName(picked.path);
    renderPcChoice();
  });
  $('#projectPcClear')?.addEventListener('click', () => { pcChoice = null; renderPcChoice(); });
}

// ── Pastas (empresas/áreas) ─────────────────────────────────────────────
// Folders group projects in the sidebar. Drag a project onto a folder (or between projects) to file it;
// the "⋯" menu does the same for touch screens. Without any folder the tree looks exactly as before.

const COLLAPSED_KEY = 'codex-folders-collapsed';
let drag = null; // { kind: 'project' | 'group', id }
let folderUiBound = false;

function folderState() {
  if (!state.foldersCollapsed) {
    try { state.foldersCollapsed = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '{}') || {}; } catch { state.foldersCollapsed = {}; }
  }
  return state.foldersCollapsed;
}
const folderCollapsed = (id) => Boolean(folderState()[id]);
function setFolderCollapsed(id, collapsed) {
  const map = folderState();
  if (collapsed) map[id] = true; else delete map[id];
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(map)); } catch { /* per-browser convenience */ }
}

function folderIcon() {
  return '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" opacity=".9"/></svg>';
}

function renderProjectFolders(list, buildProjectNode) {
  bindFolderUi(list);
  const groups = state.projectGroups || [];
  if (!groups.length) { state.projects.forEach((project) => list.append(buildProjectNode(project))); return; }
  const section = (group, projects) => {
    const collapsed = group ? folderCollapsed(group.id) : folderCollapsed('__none');
    const box = document.createElement('div');
    box.className = `project-group${group ? '' : ' unfiled'}`;
    box.dataset.groupId = group?.id || '';
    const head = document.createElement('div');
    head.className = 'project-group-head';
    head.dataset.groupId = group?.id || '';
    if (group) head.draggable = true;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'project-group-toggle';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = collapsed ? 'Expandir pasta' : 'Recolher pasta';
    toggle.innerHTML = `<span class="project-group-chevron">▾</span><span class="project-group-ico">${folderIcon()}</span><span class="project-group-name"></span><span class="project-count">${projects.length}</span>`;
    toggle.querySelector('.project-group-name').textContent = group?.name || 'Outros projetos';
    toggle.addEventListener('click', () => { setFolderCollapsed(group?.id || '__none', !collapsed); renderProjects(); });
    head.append(toggle);
    if (group) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'project-color-trigger project-group-more';
      more.setAttribute('aria-label', `Opções da pasta ${group.name}`);
      more.title = 'Opções da pasta';
      more.textContent = '⋯';
      more.addEventListener('click', () => openGroupMenu(group, more));
      head.append(more);
    }
    box.append(head);
    const body = document.createElement('div');
    body.className = 'project-group-body';
    body.hidden = collapsed;
    if (projects.length) projects.forEach((project) => body.append(buildProjectNode(project)));
    else {
      const empty = document.createElement('div');
      empty.className = 'project-tree-empty';
      empty.textContent = group ? 'Arraste projetos para esta pasta.' : 'Todos os projetos estão em pastas.';
      body.append(empty);
    }
    box.append(body);
    return box;
  };
  groups.forEach((group) => list.append(section(group, state.projects.filter((project) => project.groupId === group.id))));
  const loose = state.projects.filter((project) => !groups.some((group) => group.id === project.groupId));
  list.append(section(null, loose));
}

function clearDrop() {
  $$('.drop-target, .drop-before, .drop-after').forEach((node) => node.classList.remove('drop-target', 'drop-before', 'drop-after'));
}

function bindFolderUi(list) {
  if (folderUiBound) return;
  folderUiBound = true;
  $('#addGroup')?.addEventListener('click', () => openGroupDialog(null));
  $('#cancelGroup')?.addEventListener('click', () => $('#groupDialog').close());
  $('#groupForm')?.addEventListener('submit', submitGroupDialog);
  list.addEventListener('dragstart', (event) => {
    const row = event.target.closest?.('.project-tree-row[data-project-id]');
    const head = event.target.closest?.('.project-group-head[data-group-id]');
    if (row && !row.closest('.unassigned-tree-node')) drag = { kind: 'project', id: row.dataset.projectId };
    else if (head?.dataset.groupId) drag = { kind: 'group', id: head.dataset.groupId };
    else return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', `${drag.kind}:${drag.id}`);
    document.body.classList.add('dragging-folders');
  });
  list.addEventListener('dragover', (event) => {
    if (!drag) return;
    const target = dropTarget(event);
    clearDrop();
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    target.node.classList.add(target.cls);
  });
  list.addEventListener('dragleave', (event) => { if (!list.contains(event.relatedTarget)) clearDrop(); });
  list.addEventListener('drop', (event) => {
    if (!drag) return;
    const target = dropTarget(event);
    const current = drag;
    clearDrop();
    if (!target) return;
    event.preventDefault();
    drag = null;
    document.body.classList.remove('dragging-folders');
    if (current.kind === 'project') moveProject(current.id, target.groupId, target.beforeId || '');
    else reorderGroup(current.id, target.groupId);
  });
  list.addEventListener('dragend', () => { drag = null; clearDrop(); document.body.classList.remove('dragging-folders'); });
}

/** Where would the dragged item land? Returns the element to highlight and the target folder/position. */
function dropTarget(event) {
  const head = event.target.closest?.('.project-group-head');
  const row = event.target.closest?.('.project-tree-row[data-project-id]');
  const group = event.target.closest?.('.project-group');
  if (drag.kind === 'group') {
    if (!head?.dataset.groupId || head.dataset.groupId === drag.id) return null;
    return { node: head, cls: 'drop-before', groupId: head.dataset.groupId };
  }
  if (row && row.dataset.projectId !== drag.id && !row.closest('.unassigned-tree-node')) {
    const rect = row.getBoundingClientRect();
    const before = event.clientY < rect.top + rect.height / 2;
    const projects = state.projects;
    const targetProject = projects.find((project) => project.id === row.dataset.projectId);
    let beforeId = row.dataset.projectId;
    if (!before) {
      const next = projects.slice(projects.indexOf(targetProject) + 1).find((project) => (project.groupId || '') === (targetProject.groupId || '') && project.id !== drag.id);
      beforeId = next?.id || '';
    }
    return { node: row, cls: before ? 'drop-before' : 'drop-after', groupId: targetProject?.groupId || '', beforeId };
  }
  if (group) return { node: group.querySelector('.project-group-head'), cls: 'drop-target', groupId: group.dataset.groupId || '' };
  return null;
}

async function reloadProjects() {
  const data = await api('/api/projects');
  state.projects = data.projects || [];
  state.projectGroups = data.groups || [];
  renderProjects();
}

async function moveProject(projectId, groupId, beforeId) {
  const projects = state.projects;
  const index = projects.findIndex((project) => project.id === projectId);
  if (index < 0) return;
  const [project] = projects.splice(index, 1);
  if (groupId) project.groupId = groupId; else delete project.groupId;
  const at = beforeId ? projects.findIndex((item) => item.id === beforeId) : -1;
  if (at >= 0) projects.splice(at, 0, project); else projects.push(project);
  if (groupId) setFolderCollapsed(groupId, false);
  renderProjects();
  try {
    const data = await api(`/api/projects/${encodeURIComponent(projectId)}/move`, { method: 'PUT', body: JSON.stringify({ groupId, beforeId }) });
    state.projects = data.projects || state.projects;
    state.projectGroups = data.groups || state.projectGroups;
    renderProjects();
  } catch (error) {
    toast(`Não foi possível mover o projeto: ${error.message}`, 'error');
    reloadProjects().catch(() => {});
  }
}

async function reorderGroup(groupId, beforeGroupId) {
  const ids = state.projectGroups.map((group) => group.id).filter((id) => id !== groupId);
  const at = beforeGroupId ? ids.indexOf(beforeGroupId) : -1;
  if (at >= 0) ids.splice(at, 0, groupId); else ids.push(groupId);
  const byId = new Map(state.projectGroups.map((group) => [group.id, group]));
  state.projectGroups = ids.map((id) => byId.get(id));
  renderProjects();
  try { await api('/api/project-groups/order', { method: 'PUT', body: JSON.stringify({ ids }) }); }
  catch (error) { toast(`Não foi possível reordenar: ${error.message}`, 'error'); reloadProjects().catch(() => {}); }
}

let editingGroup = null;
function openGroupDialog(group) {
  editingGroup = group;
  $('#groupDialogTitle').textContent = group ? 'Renomear pasta' : 'Nova pasta';
  $('#groupName').value = group?.name || '';
  $('#groupDialog').showModal();
  $('#groupName').focus();
  $('#groupName').select();
}

async function submitGroupDialog(event) {
  event.preventDefault();
  const name = $('#groupName').value.trim();
  if (!name) { toast('Informe o nome da pasta.', 'error'); return; }
  try {
    if (editingGroup) {
      const data = await api(`/api/project-groups/${encodeURIComponent(editingGroup.id)}`, { method: 'PUT', body: JSON.stringify({ name }) });
      state.projectGroups = data.groups || state.projectGroups;
    } else {
      const data = await api('/api/project-groups', { method: 'POST', body: JSON.stringify({ name }) });
      state.projectGroups = data.groups || state.projectGroups;
      if (data.group) setFolderCollapsed(data.group.id, false);
    }
    $('#groupDialog').close();
    renderProjects();
  } catch (error) { toast(error.message, 'error'); }
}

function menuPopover(title, items, trigger) {
  closeProjectColorMenus();
  const popover = document.createElement('div');
  popover.className = 'project-color-popover project-folder-popover';
  popover.setAttribute('popover', 'auto');
  popover.setAttribute('role', 'menu');
  const heading = document.createElement('strong');
  heading.textContent = title;
  popover.append(heading);
  for (const item of items) {
    const choice = document.createElement('button');
    choice.type = 'button';
    choice.className = 'project-color-choice';
    choice.setAttribute('role', 'menuitem');
    if (item.checked) choice.setAttribute('aria-current', 'true');
    if (item.danger) choice.classList.add('danger');
    choice.textContent = `${item.checked ? '✓ ' : ''}${item.label}`;
    choice.addEventListener('click', () => { popover.hidePopover(); item.run(); });
    popover.append(choice);
  }
  document.body.append(popover);
  popover.showPopover();
  const rect = trigger.getBoundingClientRect();
  const height = popover.getBoundingClientRect().height;
  popover.style.left = `${Math.max(8, Math.min(innerWidth - 208, rect.right - 204))}px`;
  popover.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, rect.bottom + 5))}px`;
  popover.querySelector('button')?.focus();
}

function openProjectMoveMenu(project, trigger) {
  const items = [];
  if ((state.projectGroups || []).length) {
    for (const group of state.projectGroups) items.push({ label: group.name, checked: project.groupId === group.id, run: () => moveProject(project.id, group.id, '') });
    items.push({ label: 'Outros projetos (sem pasta)', checked: !project.groupId, run: () => moveProject(project.id, '', '') });
  }
  if (canPickPcFolder()) {
    items.push({ label: project.pcPath ? `Trocar a pasta do computador (${project.pcPath})` : 'Vincular uma pasta do computador…', run: () => linkPcFolder(project) });
    if (project.pcPath) items.push({ label: 'Desvincular a pasta do computador', danger: true, run: () => linkPcFolder(project, true) });
  }
  menuPopover(`Mover “${project.name}” para`, items, trigger);
}

function openGroupMenu(group, trigger) {
  const ids = state.projectGroups.map((item) => item.id);
  const index = ids.indexOf(group.id);
  const items = [{ label: 'Renomear', run: () => openGroupDialog(group) }];
  if (index > 0) items.push({ label: 'Subir', run: () => reorderGroup(group.id, ids[index - 1]) });
  if (index < ids.length - 1) items.push({ label: 'Descer', run: () => reorderGroup(group.id, ids[index + 2] || '') });
  items.push({ label: 'Excluir pasta (mantém os projetos)', danger: true, run: () => deleteGroup(group) });
  menuPopover(group.name, items, trigger);
}

async function deleteGroup(group) {
  const count = state.projects.filter((project) => project.groupId === group.id).length;
  const ok = await ask(`Excluir a pasta “${group.name}”? ${count ? `Os ${count} projeto(s) dentro dela continuam existindo e ficam sem pasta.` : 'Ela está vazia.'} Nenhuma conversa ou arquivo é apagado.`, 'Excluir pasta');
  if (!ok) return;
  try {
    const data = await api(`/api/project-groups/${encodeURIComponent(group.id)}`, { method: 'DELETE' });
    state.projectGroups = data.groups || [];
    state.projects = data.projects || state.projects;
    renderProjects();
  } catch (error) { toast(error.message, 'error'); }
}
