#!/usr/bin/env node
// MCP server (stdio) "harness-local": exposes the Harness local tools to Claude Code and Codex.
// It only talks to the Harness over loopback with the token in ~/.codex/harness-local.token.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';

const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');
// The Harness writes its listen address next to the token (it may not be 127.0.0.1).
const endpoint = () => { try { return readFileSync(join(CODEX_HOME, 'harness-local.endpoint'), 'utf8').trim(); } catch { return `127.0.0.1:${process.env.CODEX_UI_PORT || 7682}`; } };
const BASE_PATH = '/api/local-bridge';
const token = () => readFileSync(join(CODEX_HOME, 'harness-local.token'), 'utf8').trim();

const MODE_HINT = 'Ferramenta local do Harness: roda na VPS do usuário, é gratuita e não gasta créditos de IA, mas tem qualidade inferior à sua.';
const TOOLS = [
  {
    name: 'assistente_local',
    description: `${MODE_HINT} Use para tarefas de texto simples quando o usuário pedir economia ("usa o local", "modo econômico") ou quando status_ferramentas_locais indicar o modo econômico: resumir, reescrever, traduzir, classificar, extrair itens, gerar rascunhos curtos ou listas. Não use para código complexo, raciocínio longo, decisões importantes ou quando o usuário pedir qualidade ("capricha"). Revise o resultado antes de entregar.`,
    inputSchema: {
      type: 'object',
      properties: {
        pedido: { type: 'string', description: 'O pedido completo para o modelo local, com todo o texto necessário (ele não vê a conversa).' },
        instrucoes: { type: 'string', description: 'Instruções de sistema opcionais (tom, formato, idioma).' },
        max_tokens: { type: 'integer', description: 'Tamanho máximo da resposta (padrão 600, máximo 1500).' },
      },
      required: ['pedido'],
    },
  },
  {
    name: 'remover_fundo',
    description: `${MODE_HINT} Remove o fundo de uma imagem (foto, logo, produto) e devolve o caminho de um PNG transparente, recortado no objeto. Use quando pedirem para remover/apagar o fundo, recortar ou deixar transparente. qualidade "fina" é mais precisa nas bordas (cabelo, detalhes) e mais lenta.`,
    inputSchema: { type: 'object', properties: { caminho: { type: 'string', description: 'Caminho absoluto da imagem na VPS.' }, qualidade: { type: 'string', enum: ['rapida', 'fina'] } }, required: ['caminho'] },
  },
  {
    name: 'ampliar_imagem',
    description: `${MODE_HINT} Amplia uma imagem 4× com IA (super-resolução Swin2SR), recuperando nitidez. Aceita imagens de até 640 px no lado maior; leva de segundos a cerca de 1–2 min. Devolve o caminho do PNG ampliado.`,
    inputSchema: { type: 'object', properties: { caminho: { type: 'string', description: 'Caminho absoluto da imagem na VPS.' } }, required: ['caminho'] },
  },
  {
    name: 'gerar_imagem_rascunho',
    description: `${MODE_HINT} Gera uma imagem simples a partir de uma descrição (SD-Turbo, ~30 s, 512 px): rascunhos de ícones, ilustrações, ideias visuais e mockups rápidos. A qualidade é de rascunho; para algo caprichado (logo final, arte detalhada) faça você mesmo (ex.: SVG) ou diga a limitação. Devolve o caminho do PNG.`,
    inputSchema: { type: 'object', properties: { descricao: { type: 'string', description: 'O que desenhar (pode ser em português).' }, tamanho: { type: 'integer', enum: [384, 512, 640] } }, required: ['descricao'] },
  },
  {
    name: 'ler_texto_imagem',
    description: `${MODE_HINT} Extrai o texto de uma imagem (OCR com Tesseract, português e inglês): prints, documentos, fotos de telas. Use para obter o texto exato ou quando a imagem tiver muito texto; você ainda pode olhar a imagem para entender o layout.`,
    inputSchema: { type: 'object', properties: { caminho: { type: 'string', description: 'Caminho absoluto da imagem na VPS.' } }, required: ['caminho'] },
  },
  {
    name: 'buscar_conversas',
    description: 'Busca nas conversas anteriores do usuário no Harness pelo significado (não só por palavras exatas). Use quando o usuário mencionar algo já discutido ("aquela vez que…", "como fizemos o deploy…") ou quando contexto de conversas passadas ajudar. Devolve título, trecho e id de cada conversa encontrada. Gratuito: roda na VPS.',
    inputSchema: { type: 'object', properties: { consulta: { type: 'string', description: 'O que procurar, em linguagem natural.' }, limite: { type: 'integer', description: 'Quantas conversas (padrão 6, máximo 12).' } }, required: ['consulta'] },
  },
  {
    name: 'listar_skills',
    description: 'Lista as skills (instruções especializadas) que o usuário aprovou no Harness, com nome e descrição. Consulte no início de tarefas para ver se alguma se aplica.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'carregar_skill',
    description: 'Carrega as instruções completas (SKILL.md) de uma skill aprovada no Harness e o caminho da pasta com os arquivos de apoio. Use quando uma skill de listar_skills combinar com a tarefa, e siga as instruções.',
    inputSchema: { type: 'object', properties: { nome: { type: 'string', description: 'Nome da skill (de listar_skills).' } }, required: ['nome'] },
  },
  {
    name: 'status_ferramentas_locais',
    description: `${MODE_HINT} Mostra quais ferramentas locais existem, se estão disponíveis e a preferência do usuário (modo econômico ou qualidade). Consulte quando estiver em dúvida entre fazer você mesmo ou usar uma ferramenta local.`,
    inputSchema: { type: 'object', properties: {} },
  },
];

async function bridge(path, body) {
  const response = await fetch(`http://${endpoint()}${BASE_PATH}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Harness respondeu HTTP ${response.status}.`);
  return data;
}

async function callTool(name, args = {}) {
  if (name === 'assistente_local') {
    const { text } = await bridge('ask', { prompt: String(args.pedido || ''), system: String(args.instrucoes || ''), maxTokens: args.max_tokens, task: 'pedido do agente' });
    return `${text}\n\n(gerado pelo assistente local do Harness)`;
  }
  if (name === 'gerar_imagem_rascunho') {
    const result = await bridge('image', { op: 'generate', prompt: String(args.descricao || ''), size: args.tamanho });
    return `Imagem gerada: ${result.path} (${result.width}×${result.height} px). Prompt usado: ${result.prompt}. Mostre ao usuário citando esse caminho.`;
  }
  if (['remover_fundo', 'ampliar_imagem', 'ler_texto_imagem'].includes(name)) {
    const op = { remover_fundo: 'remove-bg', ampliar_imagem: 'upscale', ler_texto_imagem: 'ocr' }[name];
    const result = await bridge('image', { op, path: String(args.caminho || ''), quality: args.qualidade === 'fina' ? 'fine' : 'fast' });
    if (op === 'ocr') return result.text ? `Texto encontrado:\n\n${result.text}` : 'Nenhum texto encontrado na imagem.';
    return `Imagem gerada: ${result.path} (${result.width}×${result.height} px, PNG). Mostre ao usuário citando esse caminho.`;
  }
  if (name === 'buscar_conversas') {
    const { results } = await bridge('search', { query: String(args.consulta || ''), limit: args.limite });
    if (!results.length) return 'Nenhuma conversa parecida encontrada.';
    return results.map((r, i) => `${i + 1}. ${r.title || 'Conversa sem título'} (id ${r.threadId}, relevância ${r.score})${r.summary ? `\n   Resumo: ${r.summary}` : ''}\n   Trecho: ${r.snippet}`).join('\n');
  }
  if (name === 'listar_skills') {
    const { skills } = await bridge('skills');
    return skills.length ? skills.map((s) => `- ${s.name}: ${s.description || 'sem descrição'}`).join('\n') : 'Nenhuma skill aprovada ainda.';
  }
  if (name === 'carregar_skill') {
    const skill = await bridge('skill', { name: String(args.nome || '') });
    return `Skill "${skill.name}" (arquivos de apoio em ${skill.path}: ${skill.files.join(', ')})\n\n${skill.text}`;
  }
  if (name === 'status_ferramentas_locais') {
    const status = await bridge('status');
    const mode = status.mode === 'qualidade' ? 'qualidade (prefira fazer você mesmo; use as locais só se pedirem)' : 'econômico (prefira as ferramentas locais para tarefas simples)';
    return [`Preferência do usuário: ${mode}.`, ...status.tools.map((tool) => `- ${tool.label}: ${tool.description}${tool.available === false ? ' (indisponível)' : ''}`)].join('\n');
  }
  throw new Error(`Ferramenta desconhecida: ${name}`);
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (id === undefined || id === null) return; // notifications
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'harness-local', version: '1.0.0' } } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      try {
        const text = await callTool(params?.name, params?.arguments || {});
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      } catch (error) {
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Falha na ferramenta local: ${error.message}` }], isError: true } });
      }
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Método não suportado: ${method}` } });
  } catch (error) {
    return send({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } });
  }
});
