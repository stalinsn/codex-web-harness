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
// The Harness serves everything under its public prefix, the bridge included.
const BASE_PATH = `${process.env.CODEX_UI_PREFIX || '/codex-agent'}/api/local-bridge`;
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


const PC_HINT = 'Controle do computador do usuário (Harness Desktop, Windows). Só funciona quando ele ligou as duas chaves de controle (web e desktop); se falhar por isso, explique e peça para ligar. Tudo fica registrado na auditoria. Parâmetro opcional computador: nome do PC (padrão: o primeiro controlável).';
const PC = { computador: { type: 'string', description: 'Nome do computador pareado (opcional).' } };
const PC_TOOLS = [
  { name: 'pc_status', description: `${PC_HINT} Lista os computadores pareados, se estão online e o estado das chaves. Consulte antes de usar as outras ferramentas pc_*.`, inputSchema: { type: 'object', properties: {} }, annotations: { title: 'Status dos computadores', readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
  { name: 'pc_shell', description: `${PC_HINT} Executa um comando no computador e devolve a saída. shell: powershell, cmd, bash (Git Bash) ou wsl (shell padrão da distro, ex.: zsh); bash e wsl carregam o perfil do usuário (.bashrc/.zshrc, aliases, ssh-agent, git), então use-os quando ele pedir os aliases ou o ssh dele. Sem shell, usa o padrão escolhido no app. shell=listar mostra os shells disponíveis. distro escolhe a distro do WSL. Para comandos longos aumente timeout_s (máx. 220).`, inputSchema: { type: 'object', properties: { ...PC, comando: { type: 'string' }, shell: { type: 'string', enum: ['powershell', 'cmd', 'bash', 'wsl', 'listar'] }, distro: { type: 'string', description: 'Distro do WSL (opcional).' }, pasta: { type: 'string', description: 'Pasta de trabalho (padrão: pasta do usuário).' }, timeout_s: { type: 'integer' } }, required: ['comando'] } },
  { name: 'pc_arquivo', description: `${PC_HINT} Arquivos no computador: acao ler (texto, até 2 MB), escrever (cria/substitui; acrescentar=true adiciona ao fim), listar (pasta), info, apagar (vai para a Lixeira).`, inputSchema: { type: 'object', properties: { ...PC, acao: { type: 'string', enum: ['ler', 'escrever', 'listar', 'info', 'apagar'] }, caminho: { type: 'string' }, conteudo: { type: 'string' }, acrescentar: { type: 'boolean' } }, required: ['acao', 'caminho'] } },
  { name: 'pc_tela', description: `${PC_HINT} Captura a tela (screenshot) do computador. Devolve a imagem e a escala para converter as coordenadas da imagem em coordenadas reais de pc_mouse.`, inputSchema: { type: 'object', properties: { ...PC, monitor: { type: 'integer', description: 'Índice do monitor (padrão 0 = principal).' } } } },
  { name: 'pc_mouse', description: `${PC_HINT} Mouse: acao mover, clicar, duplo, direito ou rolar, nas coordenadas x,y REAIS da tela (use a escala devolvida por pc_tela). rolar usa quantidade (positivo = para cima).`, inputSchema: { type: 'object', properties: { ...PC, acao: { type: 'string', enum: ['mover', 'clicar', 'duplo', 'direito', 'rolar'] }, x: { type: 'integer' }, y: { type: 'integer' }, quantidade: { type: 'integer' } }, required: ['acao'] } },
  { name: 'pc_teclado', description: `${PC_HINT} Teclado: texto digita o texto na janela em foco; teclas envia atalhos no formato SendKeys do Windows (ex.: "^c" Ctrl+C, "%{F4}" Alt+F4, "{ENTER}", "^{ESC}").`, inputSchema: { type: 'object', properties: { ...PC, texto: { type: 'string' }, teclas: { type: 'string' } } } },
  { name: 'pc_abrir', description: `${PC_HINT} Abre um arquivo, pasta, programa ou URL no computador com o aplicativo padrão do Windows.`, inputSchema: { type: 'object', properties: { ...PC, alvo: { type: 'string' } }, required: ['alvo'] } },
  { name: 'pc_janelas', description: `${PC_HINT} Lista as janelas abertas (título, processo) ou traz uma para frente (acao focar com titulo parcial).`, inputSchema: { type: 'object', properties: { ...PC, acao: { type: 'string', enum: ['listar', 'focar'] }, titulo: { type: 'string' } } } },
  { name: 'pc_navegador', description: `${PC_HINT} Navegador integrado do Harness Desktop (perfil próprio e persistente; o usuário vê e pode assumir). Ações: abrir (url, em nova aba se nova_aba=true), ler (texto da página e elementos interativos numerados), clicar (indice ou seletor CSS), digitar (texto em indice/seletor; enviar=true aperta Enter), screenshot, js (executa codigo e devolve o resultado), abas (lista), aba (troca para aba), voltar, recarregar, fechar_aba, favoritos (favoritos do Chrome/Edge do usuário, para achar os sites dele). O navegador aparece na aba Navegador do Harness enquanto você age; se o usuário clicar em Assumir, espere ele devolver. Prefira ler a screenshot.`, inputSchema: { type: 'object', properties: { ...PC, acao: { type: 'string', enum: ['abrir', 'ler', 'clicar', 'digitar', 'screenshot', 'js', 'abas', 'aba', 'voltar', 'recarregar', 'fechar_aba', 'favoritos'] }, url: { type: 'string' }, nova_aba: { type: 'boolean' }, indice: { type: 'integer' }, seletor: { type: 'string' }, texto: { type: 'string' }, enviar: { type: 'boolean' }, codigo: { type: 'string' }, aba: { type: 'integer' } }, required: ['acao'] } },
];
TOOLS.push(...PC_TOOLS);

async function callPcTool(name, args) {
  if (name === 'pc_status') {
    const { devices } = await bridge('pc/status');
    if (!devices.length) return 'Nenhum computador pareado. O usuário precisa instalar o Harness Desktop e parear em Computadores, no Web Harness.';
    const label = { offline: 'offline', off: 'chaves desligadas', 'waiting-web': 'falta ligar no Web Harness', 'waiting-desktop': 'falta ligar no app desktop', ready: 'controlável', busy: 'controlável (em uso)' };
    return devices.map((d) => `- ${d.name} (${d.platform || 'desktop'}${d.version ? `, app ${d.version}` : ''}): ${label[d.state] || d.state}`).join('\n');
  }
  const { computador, timeout_s: timeoutS, ...rest } = args;
  const timeoutMs = name === 'pc_shell' ? Math.min(Math.max(Number(timeoutS) || 120, 5), 220) * 1000 : 120_000;
  const result = await bridge('pc/invoke', { tool: name, args: rest, device: computador || '', timeoutMs });
  const content = [];
  if (result.text) content.push({ type: 'text', text: String(result.text) });
  for (const image of result.images || []) content.push({ type: 'image', data: image.data, mimeType: image.mimeType || 'image/png' });
  if (!content.length) content.push({ type: 'text', text: 'Feito.' });
  return content;
}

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
  if (name.startsWith('pc_')) return callPcTool(name, args);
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
        const output = await callTool(params?.name, params?.arguments || {});
        return send({ jsonrpc: '2.0', id, result: { content: Array.isArray(output) ? output : [{ type: 'text', text: output }] } });
      } catch (error) {
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `${String(params?.name || '').startsWith('pc_') ? 'Falha no computador' : 'Falha na ferramenta local'}: ${error.message}` }], isError: true } });
      }
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Método não suportado: ${method}` } });
  } catch (error) {
    return send({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } });
  }
});
