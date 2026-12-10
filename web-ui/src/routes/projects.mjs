// /api/projects and thread ↔ project association.
import { randomUUID } from 'node:crypto';
import { rmdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fail, json, readBody } from '../http/respond.mjs';
import { LABEL_COLORS, getLabelColors, migrateLabelColors, setLabelColor } from '../labels.mjs';
import { cleanPcPath, createProjectDirectory, findProjectForCwd, getProjectGroups, getProjects, saveProjects, validateCwd } from '../projects.mjs';

const MAX_PROJECTS = 100;
const MAX_GROUPS = 30;
const ID = /^[a-zA-Z0-9_-]{1,100}$/;

export function registerProjectRoutes(router, { codex }) {
  router.get('/api/projects', async ({ res }) => json(res, 200, { projects: await getProjects(), groups: await getProjectGroups() }));

  // Folders (companies/areas) for the sidebar. Deleting a folder keeps its projects, which become unfiled.
  router.post('/api/project-groups', async ({ req, res }) => {
    const body = await readBody(req, 4096);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 40) return fail(res, 400, 'Informe um nome de pasta com até 40 caracteres.');
    const groups = await getProjectGroups();
    if (groups.length >= MAX_GROUPS) return fail(res, 400, 'O limite de pastas foi atingido.');
    if (groups.some((group) => group.name.toLowerCase() === name.toLowerCase())) return fail(res, 409, 'Já existe uma pasta com esse nome.');
    const group = { id: randomUUID(), name };
    const updated = [...groups, group];
    await saveProjects(await getProjects(), updated);
    return json(res, 201, { group, groups: updated, projects: await getProjects() });
  });

  router.put('/api/project-groups/order', async ({ req, res }) => {
    const body = await readBody(req, 8192);
    const groups = await getProjectGroups();
    const ids = Array.isArray(body?.ids) ? body.ids.filter((id) => typeof id === 'string') : [];
    const byId = new Map(groups.map((group) => [group.id, group]));
    const ordered = [...new Set(ids)].filter((id) => byId.has(id)).map((id) => byId.get(id));
    for (const group of groups) if (!ordered.includes(group)) ordered.push(group);
    await saveProjects(await getProjects(), ordered);
    return json(res, 200, { groups: ordered });
  });

  router.put(/^\/api\/project-groups\/([a-zA-Z0-9_-]{1,100})$/, async ({ req, res, params: [id] }) => {
    const body = await readBody(req, 4096);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 40) return fail(res, 400, 'Informe um nome de pasta com até 40 caracteres.');
    const groups = await getProjectGroups();
    const group = groups.find((item) => item.id === id);
    if (!group) return fail(res, 404, 'Pasta não encontrada.');
    if (groups.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) return fail(res, 409, 'Já existe uma pasta com esse nome.');
    group.name = name;
    await saveProjects(await getProjects(), groups);
    return json(res, 200, { groups });
  });

  router.delete(/^\/api\/project-groups\/([a-zA-Z0-9_-]{1,100})$/, async ({ res, params: [id] }) => {
    const groups = await getProjectGroups();
    if (!groups.some((item) => item.id === id)) return fail(res, 404, 'Pasta não encontrada.');
    const remaining = groups.filter((item) => item.id !== id);
    await saveProjects(await getProjects(), remaining); // projects of the deleted folder lose their groupId
    return json(res, 200, { groups: remaining, projects: await getProjects() });
  });

  // Link (or unlink, with an empty path) a folder on the user's computer to an existing project.
  router.put(/^\/api\/projects\/([a-zA-Z0-9_-]{1,100})\/pc-folder$/, async ({ req, res, params: [id] }) => {
    const body = await readBody(req, 4096);
    const pcPath = cleanPcPath(body?.pcPath);
    const projects = await getProjects();
    const project = projects.find((item) => item.id === id);
    if (!project) return fail(res, 404, 'Projeto não encontrado.');
    if (pcPath) { project.pcPath = pcPath; project.pcDevice = typeof body.pcDevice === 'string' ? body.pcDevice.trim().slice(0, 80) : ''; }
    else { delete project.pcPath; delete project.pcDevice; }
    await saveProjects(projects);
    return json(res, 200, { project, projects });
  });

  // Move a project into a folder ('' = no folder) and optionally before another project (drag and drop order).
  router.put(/^\/api\/projects\/([a-zA-Z0-9_-]{1,100})\/move$/, async ({ req, res, params: [id] }) => {
    const body = await readBody(req, 4096);
    const groupId = typeof body?.groupId === 'string' ? body.groupId : '';
    const beforeId = typeof body?.beforeId === 'string' && ID.test(body.beforeId) ? body.beforeId : '';
    const groups = await getProjectGroups();
    if (groupId && !groups.some((group) => group.id === groupId)) return fail(res, 400, 'Pasta inválida.');
    const projects = await getProjects();
    const index = projects.findIndex((project) => project.id === id);
    if (index < 0) return fail(res, 404, 'Projeto não encontrado.');
    const [project] = projects.splice(index, 1);
    if (groupId) project.groupId = groupId; else delete project.groupId;
    const target = beforeId ? projects.findIndex((item) => item.id === beforeId) : -1;
    if (target >= 0) projects.splice(target, 0, project); else projects.push(project);
    await saveProjects(projects, groups);
    return json(res, 200, { projects, groups });
  });

  router.get('/api/labels', async ({ res }) => json(res, 200, await getLabelColors()));

  router.post('/api/labels/migrate', async ({ req, res }) => {
    const body = await readBody(req, 256 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'Dados das etiquetas inválidos.');
    const labels = await migrateLabelColors(body.projectColors, body.threadColors);
    return json(res, 200, labels);
  });

  router.put(/^\/api\/labels\/(project|thread)\/([a-zA-Z0-9_-]{1,100})$/, async ({ req, res, params: [scope, id] }) => {
    const body = await readBody(req, 4096);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'Dados da etiqueta inválidos.');
    const color = body.color;
    if (color !== '' && color !== null && !LABEL_COLORS.has(color)) return fail(res, 400, 'A cor selecionada não é válida.');
    await setLabelColor(scope, id, color || '');
    return json(res, 200, { ok: true });
  });

  router.post('/api/projects', async ({ req, res }) => {
    const body = await readBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) return fail(res, 400, 'Informe um nome de projeto com até 80 caracteres.');
    const projects = await getProjects();
    if (projects.length >= MAX_PROJECTS) return fail(res, 400, 'O limite de projetos foi atingido.');
    const createDirectory = body.createDirectory === true;
    const requestedPath = typeof body.cwd === 'string' ? resolve(body.cwd) : '';
    if (projects.some((project) => resolve(project.cwd) === requestedPath)) return fail(res, 409, 'Já existe um projeto para essa pasta.');
    const cwd = createDirectory ? await createProjectDirectory(body.cwd) : await validateCwd(body.cwd);
    if (projects.some((project) => resolve(project.cwd) === resolve(cwd))) {
      if (createDirectory) await rmdir(cwd).catch(() => {});
      return fail(res, 409, 'Já existe um projeto para essa pasta.');
    }
    const groupId = typeof body.groupId === 'string' && (await getProjectGroups()).some((group) => group.id === body.groupId) ? body.groupId : '';
    const pcPath = cleanPcPath(body.pcPath);
    const pcDevice = typeof body.pcDevice === 'string' ? body.pcDevice.trim().slice(0, 80) : '';
    const project = { id: randomUUID(), name, cwd, threadIds: [], ...(groupId ? { groupId } : {}), ...(pcPath ? { pcPath, pcDevice } : {}) };
    const updated = [...projects, project];
    try { await saveProjects(updated); }
    catch (error) { if (createDirectory) await rmdir(cwd).catch(() => {}); throw error; }
    return json(res, 201, { project, projects: updated });
  });

  router.post(/^\/api\/threads\/([a-zA-Z0-9_-]{1,100})\/project-association$/, async ({ res, params: [threadId] }) => {
    const result = await codex.rpc('thread/read', { threadId });
    const threadCwd = typeof result.thread?.cwd === 'string' ? result.thread.cwd : '';
    const projects = await getProjects();
    const project = findProjectForCwd(projects, threadCwd) || projects.find((item) => item.threadIds.includes(threadId)) || null;
    if (project) {
      let changed = false;
      for (const item of projects) {
        const hasThread = item.threadIds.includes(threadId);
        if (item.id === project.id && !hasThread) {
          item.threadIds.push(threadId);
          changed = true;
        } else if (item.id !== project.id && hasThread) {
          item.threadIds = item.threadIds.filter((id) => id !== threadId);
          changed = true;
        }
      }
      if (changed) await saveProjects(projects);
    }
    return json(res, 200, { projectId: project?.id || '', projects });
  });
}
