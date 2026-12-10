import { createReadStream } from 'node:fs';
import { stat as statFile } from 'node:fs/promises';
import { join as joinPath } from 'node:path';
import { config as appConfig } from './config.mjs';
// HTTP request handling: auth API, session gate, JSON API routes, SSE and static files.
import { registerSkillRoutes } from './routes/skills.mjs';
import { registerLocalToolRoutes, handleLocalBridge, LOCAL_BRIDGE_PREFIX } from './routes/local-tools.mjs';
import { AuthError } from './auth/auth-manager.mjs';
import { getPublicPath, isAllowedOrigin, isSafeMethod } from './http/request.mjs';
import { fail } from './http/respond.mjs';
import { Router } from './http/router.mjs';
import { applySecurityHeaders } from './http/security.mjs';
import { registerAccountRoutes } from './routes/accounts.mjs';
import { handleAuthApi } from './routes/auth.mjs';
import { registerLocalFileRoutes } from './routes/local-files.mjs';
import { handleIntegrationApi, INTEGRATION_PATHS, registerIntegrationRoutes } from './routes/integrations.mjs';
import { registerLocalThreadRoutes } from './routes/local-threads.mjs';
import { registerProjectRoutes } from './routes/projects.mjs';
import { registerSystemRoutes } from './routes/system.mjs';
import { registerTaskRoutes } from './routes/tasks.mjs';
import { registerTerminalRoutes } from './routes/terminal.mjs';
import { registerThreadRoutes } from './routes/threads.mjs';
import { registerTurnRoutes } from './routes/turns.mjs';
import { DEVICE_LINK_PREFIX, handleDeviceBridge, handleDeviceLink, registerDeviceRoutes } from './routes/devices.mjs';
import { bridgeAllowed } from './routes/local-tools.mjs';

export function createRequestHandler({ auth, codex, events, assets, accounts, orchestrator, logins, terminal, localThreads, providerChat, integrations, localTools, devices }) {
  const router = new Router();
  const deps = { codex, events, accounts, orchestrator, logins, terminal, localThreads, providerChat, integrations, localTools, devices };
  registerSystemRoutes(router, deps);
  registerLocalFileRoutes(router);
  // Harness-held conversations first: their /api/threads/ext-… routes shadow the Codex ones.
  registerLocalThreadRoutes(router, deps);
  registerProjectRoutes(router, deps);
  registerThreadRoutes(router, deps);
  registerTurnRoutes(router, deps);
  registerAccountRoutes(router, deps);
  registerTaskRoutes(router, deps);
  registerTerminalRoutes(router, deps);
  registerIntegrationRoutes(router, deps);
  registerLocalToolRoutes(router, deps);
  registerSkillRoutes(router, deps);
  registerDeviceRoutes(router, deps);

  async function handleRequest(req, res) {
    applySecurityHeaders(res);
    let url;
    let pathName;
    try {
      url = new URL(req.url || '/', 'http://localhost');
      pathName = getPublicPath(decodeURIComponent(url.pathname));
    } catch {
      return fail(res, 400, 'Endereço inválido.');
    }
    if (pathName === null) return fail(res, 404, 'Rota não encontrada.');
    // Android release files are read from disk on every request, so a new APK is live as soon
    // as it is published (the static asset cache would otherwise need a service restart).
    const release = /^\/(android-release\.json|android\.html|Codex-Harness-Android-[0-9.]{1,12}\.apk|desktop-release\.json|Harness-Desktop-[0-9.]{1,12}-(?:win-x64|app)\.zip|Harness-Desktop-Setup-[0-9.]{1,12}\.exe)$/u.exec(pathName);
    if (release && (req.method === 'GET' || req.method === 'HEAD')) {
      const file = joinPath(appConfig.publicDir, release[1]);
      const info = await statFile(file).catch(() => null);
      if (!info?.isFile()) return fail(res, 404, 'Arquivo não encontrado.');
      const type = release[1].endsWith('.json') ? 'application/json; charset=utf-8' : release[1].endsWith('.html') ? 'text/html; charset=utf-8' : release[1].endsWith('.zip') ? 'application/zip' : release[1].endsWith('.exe') ? 'application/vnd.microsoft.portable-executable' : 'application/vnd.android.package-archive';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size, 'Cache-Control': /\.(apk|zip|exe)$/u.test(release[1]) ? 'public, max-age=86400' : 'no-cache', 'X-Content-Type-Options': 'nosniff', ...(release[1].endsWith('.exe') ? { 'Content-Disposition': `attachment; filename="${release[1]}"` } : {}) });
      if (req.method === 'HEAD') return res.end();
      return createReadStream(file).pipe(res);
    }
    if (!pathName.startsWith('/api/')) return assets.serve(req, res, pathName, url, applySecurityHeaders);

    if (pathName.startsWith('/api/auth/')) {
      try { return await handleAuthApi(auth, req, res, pathName); }
      catch (error) {
        if (error instanceof AuthError) return fail(res, error.statusCode, error.message);
        console.error('Falha interna no fluxo de autenticação do Codex.');
        return fail(res, 500, 'Não foi possível concluir a autenticação. Tente novamente.');
      }
    }
    // Harness Desktop app channel: device token, outbound long-poll from the computer.
    if (devices && pathName.startsWith(DEVICE_LINK_PREFIX)) return handleDeviceLink(devices, req, res, pathName);
    // Computer-control tools for the MCP process: same loopback + token gate as the local tools.
    if (devices && localTools && pathName.startsWith(`${LOCAL_BRIDGE_PREFIX}pc/`)) {
      const denied = bridgeAllowed(localTools, req);
      if (denied) return fail(res, denied.status, denied.message);
      return handleDeviceBridge(devices, req, res, pathName.slice(`${LOCAL_BRIDGE_PREFIX}pc/`.length));
    }
    // Local tools bridge for the MCP process (loopback + bearer token, no browser session).
    if (localTools && pathName.startsWith(LOCAL_BRIDGE_PREFIX)) return handleLocalBridge(localTools, req, res, pathName);
    // Server-to-server integration routes: own auth (password + code, then bearer token).
    if (integrations && INTEGRATION_PATHS.has(pathName)) return handleIntegrationApi(integrations, req, res, pathName);
    if (req.headers.origin && !isAllowedOrigin(req)) return fail(res, 403, 'Origem não autorizada.');
    if (!isSafeMethod(req.method) && !isAllowedOrigin(req, true)) return fail(res, 403, 'Origem não autorizada.');
    if (!auth.getSession(req.headers.cookie)) return fail(res, 401, 'Entre para usar o Codex.');
    if (!codex.ready) return fail(res, 503, 'O Codex está iniciando. Aguarde alguns segundos e tente novamente.');
    if (req.method === 'GET' && pathName === '/api/events') return events.attach(req, res);

    const route = router.match(req.method, pathName);
    if (!route) return fail(res, 404, 'Rota não encontrada.');
    try { return await route.handler({ req, res, url, params: route.params }); }
    catch (error) {
      const status = error.statusCode || (error.message?.includes('not a directory') ? 400 : 500);
      return fail(res, status, error.message || 'Erro interno do harness.');
    }
  }

  // Never let one bad request take the process down.
  return (req, res) => handleRequest(req, res).catch((error) => {
    console.error('Falha inesperada ao responder', req.method, error?.message);
    if (!res.headersSent) fail(res, 500, 'Erro interno do harness.');
    else res.destroy();
  });
}
