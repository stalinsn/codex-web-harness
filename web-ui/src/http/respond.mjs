import { createHash } from 'node:crypto';
// JSON responses, request bodies and HTTP-aware errors.
import { limits } from '../config.mjs';

export function httpError(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

export function json(res, status, data) {
  const body = JSON.stringify(data);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  // Conditional GET: clients that poll (the Android app) send If-None-Match and get an empty 304 when nothing changed.
  if (status === 200 && res.req?.method === 'GET') {
    const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
    headers.ETag = etag;
    if (String(res.req.headers['if-none-match'] || '').replace(/^W\//u, '') === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
  }
  res.writeHead(status, headers);
  res.end(body);
}

export function fail(res, status, message) { json(res, status, { error: message }); }

export function readBody(req, limit = limits.maxBody) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        rejectPromise(httpError(limit <= limits.maxAuthBody ? 'A solicitação de autenticação é muito grande.' : 'A solicitação ultrapassa o limite de 72 MB.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { rejectPromise(httpError('JSON inválido.', 400)); }
    });
    req.on('error', rejectPromise);
  });
}
