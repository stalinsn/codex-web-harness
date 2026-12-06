// /api/skills: skills library with mandatory review (quarantine) before any agent sees a skill.
import { json, readBody } from '../http/respond.mjs';

const ID = '([a-z0-9-]{1,80})';
export function registerSkillRoutes(router, { localTools }) {
  const skills = localTools?.skills;
  if (!skills) return;
  router.get('/api/skills', async ({ res }) => json(res, 200, { skills: await skills.list() }));
  router.get('/api/skills/discover', async ({ res }) => json(res, 200, await skills.discover()));
  router.post('/api/skills/import', async ({ req, res }) => json(res, 201, { skills: await skills.import(await readBody(req, 8 * 1024 * 1024)) }));
  router.post('/api/skills/sync', async ({ res }) => { await skills.sync(); return json(res, 200, { ok: true }); });
  router.get(new RegExp(`^/api/skills/${ID}$`), async ({ res, params: [id] }) => json(res, 200, { skill: await skills.get(id) }));
  router.delete(new RegExp(`^/api/skills/${ID}$`), async ({ res, params: [id] }) => json(res, 200, await skills.remove(id)));
  router.post(new RegExp(`^/api/skills/${ID}/approve$`), async ({ req, res, params: [id] }) => json(res, 200, { skill: await skills.approve(id, (await readBody(req)).targets || {}) }));
  router.post(new RegExp(`^/api/skills/${ID}/status$`), async ({ req, res, params: [id] }) => json(res, 200, { skill: await skills.setStatus(id, String((await readBody(req)).status || '')) }));
  router.post(new RegExp(`^/api/skills/${ID}/check-update$`), async ({ res, params: [id] }) => json(res, 200, await skills.checkUpdate(id)));
  router.get(new RegExp(`^/api/skills/${ID}/update$`), async ({ res, params: [id] }) => json(res, 200, { update: await skills.updateDiff(id) }));
  router.post(new RegExp(`^/api/skills/${ID}/apply-update$`), async ({ res, params: [id] }) => json(res, 200, { skill: await skills.applyUpdate(id) }));
}
