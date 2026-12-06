// Discover model and reasoning choices using each provider's installed CLI/API.
// Provider credentials remain in their isolated account directories.
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { config } from '../config.mjs';
import { accountEnv, commandFor } from './cli-runner.mjs';
import { ANTIGRAVITY_ENCODED_EFFORT } from './providers.mjs';

const execFileAsync = promisify(execFile);
const CLAUDE_MODELS = ['best', 'fable', 'opus', 'sonnet', 'haiku'];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i;
const MODEL_CATALOG_TTL_MS = 60_000;
const modelCatalogCache = new Map();
const modelCatalogRequests = new Map();

function parseJsonOutput(output) {
  const value = String(output || '').trim();
  try { return JSON.parse(value); } catch { /* CLI may include a short preamble. */ }
  const openers = [value.indexOf('['), value.indexOf('{')].filter((index) => index >= 0);
  const first = openers.length ? Math.min(...openers) : -1;
  const last = Math.max(value.lastIndexOf(']'), value.lastIndexOf('}'));
  if (first >= 0 && last > first) {
    try { return JSON.parse(value.slice(first, last + 1)); } catch { /* return null below */ }
  }
  return null;
}

function normalizeEfforts(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => typeof item === 'string' ? item : item?.reasoningEffort || item?.id || item?.name || item?.value).filter((item) => typeof item === 'string' && item))];
}

function findArray(payload, keys, depth = 0) {
  if (!payload || typeof payload !== 'object' || depth > 7) return null;
  if (Array.isArray(payload)) return payload;
  for (const key of keys) if (Array.isArray(payload[key])) return payload[key];
  for (const value of Object.values(payload)) {
    const found = findArray(value, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

function explicitToolSupport(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'unknown';
  const fields = ['supportsTools', 'supports_tools', 'supports_tool_use', 'toolUse', 'tool_use', 'toolCalling', 'tool_calling', 'functionCalling', 'function_calling', 'tools'];
  const sources = [item, item.capabilities, item.features].filter((value) => value && typeof value === 'object' && !Array.isArray(value));
  for (const source of sources) {
    for (const field of fields) {
      if (typeof source[field] === 'boolean') return source[field] ? 'supported' : 'unsupported';
      if (typeof source[field] === 'string' && /^(supported|available|enabled)$/i.test(source[field])) return 'supported';
      if (typeof source[field] === 'string' && /^(unsupported|unavailable|disabled|none)$/i.test(source[field])) return 'unsupported';
    }
  }
  const lists = [item.capabilities, item.supportedCapabilities, item.supported_capabilities, item.features, item.tools].filter(Array.isArray);
  if (lists.some((list) => list.some((value) => typeof value === 'string' && /^(tools?|tool[-_ ]?(use|calling)|function[-_ ]?calling|agent[-_ ]?tools?)$/i.test(value.trim())))) return 'supported';
  return 'unknown';
}

function normalizeModels(payload) {
  const items = findArray(payload, ['models', 'availableModels', 'available_models', 'data', 'items']);
  if (!items) return [];
  const seen = new Set();
  const models = items.map((item) => {
    if (typeof item === 'string') return { id: item, label: item, efforts: [], defaultEffort: '', toolSupport: 'unknown' };
    const id = item?.id || item?.model || item?.slug || item?.name;
    if (typeof id !== 'string' || !id || seen.has(id)) return null;
    seen.add(id);
    return {
      id,
      label: item.displayName || item.display_name || item.label || item.name || id,
      isDefault: Boolean(item.isDefault || item.default || item.is_default),
      efforts: normalizeEfforts(item.supportedReasoningEfforts || item.supported_reasoning_efforts || item.reasoningEfforts || item.efforts),
      defaultEffort: item.defaultReasoningEffort || item.default_reasoning_effort || '',
      toolSupport: explicitToolSupport(item),
    };
  }).filter(Boolean);
  return inferModelEfforts(models);
}

function inferModelEfforts(models) {
  const groups = new Map();
  const effortFor = (model) => model.id.match(MODEL_EFFORT_SUFFIX)?.[1]?.toLowerCase()
    || model.label.match(/\((low|medium|high|xhigh|max)\)\s*$/i)?.[1]?.toLowerCase()
    || '';
  for (const model of models) {
    const effort = effortFor(model);
    if (!effort) continue;
    const family = model.id.replace(MODEL_EFFORT_SUFFIX, '');
    groups.set(family, [...(groups.get(family) || []), effort]);
  }
  return models.map((model) => {
    const effort = effortFor(model);
    const family = model.id.replace(MODEL_EFFORT_SUFFIX, '');
    const inferred = EFFORT_ORDER.filter((item) => (groups.get(family) || []).includes(item));
    return {
      ...model,
      efforts: model.efforts.length ? model.efforts : inferred,
      defaultEffort: model.defaultEffort || effort,
    };
  });
}

function parseTextModels(output) {
  const models = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.trim().match(/^([a-z0-9][a-z0-9._-]*[._-][a-z0-9._-]*)[\t ]+(.+?)\s*$/i);
    if (!match) continue;
    models.push({ id: match[1], label: match[2], isDefault: false, efforts: [], defaultEffort: '', toolSupport: 'unknown' });
  }
  return inferModelEfforts(models);
}

function normalizeEffortPayload(payload) {
  const direct = normalizeEfforts(payload?.supportedReasoningEfforts || payload?.supported_reasoning_efforts || payload?.availableEfforts || payload?.available_efforts || payload?.efforts);
  if (direct.length) return direct;
  const nested = findArray(payload, ['supportedReasoningEfforts', 'supported_reasoning_efforts', 'availableEfforts', 'available_efforts', 'efforts']);
  const normalized = normalizeEfforts(nested);
  if (normalized.length) return normalized;
  const text = [payload?.response, payload?.text, payload?.message, payload?.result].filter((value) => typeof value === 'string').join('\n');
  const available = text.match(/available(?:\s+(?:effort|reasoning)?\s*(?:levels|tiers))?\s*[:(]\s*([^\n)]+)/i)?.[1];
  return available ? [...new Set([...available.matchAll(/\b(low|medium|high|xhigh|max)\b/gi)].map((match) => match[1].toLowerCase()))] : [];
}

async function runText(account, args, timeout = 12000) {
  const { stdout } = await execFileAsync(commandFor(account), args, {
    cwd: config.homeDir,
    env: accountEnv(account),
    timeout,
    maxBuffer: 512 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function codexCatalog(account, accounts) {
  const server = accounts.codexServerFor(account);
  const deadline = Date.now() + 20000;
  while (!server.ready && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!server.ready) throw new Error('O app-server do Codex ainda está iniciando.');
  await server.refreshAccountData(true);
  const defaultId = server.defaultModelId();
  const models = (server.models || []).map((item) => ({
    id: item.id || item.model,
    label: item.displayName || item.model || item.id,
    isDefault: (item.id || item.model) === defaultId,
    efforts: normalizeEfforts(item.supportedReasoningEfforts),
    defaultEffort: item.defaultReasoningEffort || '',
    toolSupport: explicitToolSupport(item),
  })).filter((item) => item.id);
  return { models, source: 'Codex app-server', note: models.length ? 'Catálogo do cliente Codex. Ele pode não refletir o acesso liberado para a conta; o Codex confirma isso ao iniciar uma tarefa. Suporte a ferramentas só é marcado quando o catálogo o declara.' : 'O Codex não informou modelos nesta sessão; você pode usar o padrão da CLI.' };
}

async function antigravityCatalog(account) {
  let models = [];
  try {
    const output = await runText(account, ['models']);
    models = normalizeModels(parseJsonOutput(output)) || [];
    if (!models.length) models = parseTextModels(output);
  } catch { /* Keep the safe CLI default if this version cannot list models. */ }

  // Antigravity exposes Gemini effort tiers as distinct model IDs. Passing both
  // the tiered model (for example, gemini-3.8-flash-high) and --effort is invalid.
  models = models.map((model) => {
    const encoded = ANTIGRAVITY_ENCODED_EFFORT.test(model.id)
      || /\((low|medium|high|xhigh|max)\)\s*$/i.test(model.label || '');
    return encoded ? { ...model, effortEncoded: true, efforts: [], defaultEffort: '' } : model;
  });

  return {
    models,
    source: 'Antigravity CLI',
    note: models.length
      ? 'Modelos detectados pelo comando agy models. As variantes de esforço listadas foram identificadas na própria saída da CLI. Esta versão não informa compatibilidade de ferramentas por modelo; ela permanece não confirmada.'
      : 'Esta versão do agy não retornou uma lista legível. Você pode usar o padrão da CLI; nenhuma opção foi presumida.',
  };
}

function readClaudeModels(account) {
  return new Promise((resolve, reject) => {
    const child = spawn(commandFor(account), [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--tools', '', '--no-session-persistence',
    ], { cwd: config.homeDir, env: accountEnv(account), stdio: ['pipe', 'pipe', 'ignore'] });
    const requestId = 'harness-model-catalog';
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(new Error('Tempo excedido ao consultar o catálogo do Claude.')), 12000);
    let finished = false;
    function finish(error, models) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.kill();
      if (error) reject(error);
      else resolve(models);
    }
    child.once('error', (error) => finish(error));
    child.once('close', () => finish(new Error('O Claude encerrou a consulta ao catálogo.')));
    child.stdin.once('error', (error) => finish(error));
    lines.on('line', (line) => {
      const message = parseJsonOutput(line);
      if (message?.type !== 'control_response' || message.response?.request_id !== requestId) return;
      const { response } = message;
      if (response.subtype !== 'success' || !Array.isArray(response.response?.models)) {
        finish(new Error('O Claude não retornou um catálogo de modelos.'));
        return;
      }
      finish(null, response.response.models);
    });
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } }) + '\n');
  });
}

async function claudeCatalog(account) {
  try {
    const items = await readClaudeModels(account);
    const models = items.map((item) => ({
      id: typeof item?.value === 'string' ? item.value : '',
      label: item?.displayName || item?.value || '',
      isDefault: item?.value === 'default',
      efforts: normalizeEfforts(item?.supportedEffortLevels),
      defaultEffort: '',
      toolSupport: explicitToolSupport(item),
    })).filter((item) => item.id);
    if (models.length) return {
      models, source: 'Claude Code CLI',
      note: 'Modelos e níveis de raciocínio informados pela CLI desta conta.',
    };
  } catch { /* Older clients can still resolve the documented aliases. */ }

  return {
    models: CLAUDE_MODELS.map((id) => ({ id, label: ({ best: 'Best (melhor disponível)', fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' })[id], efforts: CLAUDE_EFFORTS, defaultEffort: '' })),
    source: 'Opções documentadas da Claude Code CLI',
    note: 'Não foi possível consultar a CLI. As opções abaixo são aliases de compatibilidade, com acesso e esforço sujeitos à confirmação pelo Claude.',
  };
}

export async function getAccountModelCatalog(account, accounts, { refresh = false } = {}) {
  const key = `${account.provider}:${account.id}:${account.bin || ''}`;
  const cached = modelCatalogCache.get(key);
  if (!refresh && cached && cached.expiresAt > Date.now()) return cached.catalog;
  if (!refresh && modelCatalogRequests.has(key)) return modelCatalogRequests.get(key);
  const request = (async () => {
    let catalog;
    if (account.provider === 'codex') catalog = await codexCatalog(account, accounts);
    else if (account.provider === 'antigravity') catalog = await antigravityCatalog(account);
    else if (account.provider === 'claude-code') catalog = await claudeCatalog(account);
    else catalog = {
      models: [],
      source: 'Padrão da CLI',
      note: 'Esta CLI não fornece uma lista de modelos ao harness. Deixe os campos no padrão para usar as escolhas definidas por ela; compatibilidade por modelo não é presumida.',
    };
    modelCatalogCache.set(key, { catalog, expiresAt: Date.now() + MODEL_CATALOG_TTL_MS });
    return catalog;
  })();
  modelCatalogRequests.set(key, request);
  try { return await request; }
  finally { if (modelCatalogRequests.get(key) === request) modelCatalogRequests.delete(key); }
}

export { normalizeEffortPayload, normalizeModels, parseTextModels };
