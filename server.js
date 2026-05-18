/**
 * Ads Manager — Backend Express
 *
 * Arquitetura:
 *   - Gerencia sessões de conversa em memória (Map)
 *   - Conecta a servidores MCP via stdio (Meta Ads, Google Ads)
 *   - Chama a API do Claude com as ferramentas MCP disponíveis
 *   - Intercepta tool_calls de ESCRITA e retorna para confirmação do usuário
 *   - Após confirmação, executa a ferramenta e continua a conversa
 *
 * Para adicionar autenticação de usuário no futuro:
 *   - Inserir middleware de auth antes das rotas /api/*
 *   - Substituir sessionId gerado no cliente por JWT/session token
 *   - Trocar Map em memória por Redis ou tabela de sessões
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const { spawn } = require('child_process');
const Anthropic = require('@anthropic-ai/sdk');
const storage = require('./data/storage');

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const MODEL = 'claude-sonnet-4-6';

const WRITE_ACTION_PATTERNS = [
  'create', 'update', 'delete', 'pause', 'enable', 'activate',
  'set_budget', 'set_bid', 'add', 'remove', 'archive', 'duplicate',
  'ads_create', 'ads_update', 'ads_activate', 'ads_pause',
  // google_ads_mcp customizado — campanhas
  'google_ads_create_campaign', 'google_ads_pause_campaign',
  'google_ads_activate_campaign', 'google_ads_update_budget',
  'google_ads_update_campaign_name',
  // grupos de anúncios
  'google_ads_create_ad_group', 'google_ads_pause_ad_group',
  'google_ads_activate_ad_group', 'google_ads_update_ad_group_bid',
  // anúncios
  'google_ads_create_rsa', 'google_ads_pause_ad', 'google_ads_activate_ad',
  'google_ads_update_ad_text',
  // recursos (assets)
  'google_ads_create_callout', 'google_ads_create_sitelink',
  'google_ads_create_structured_snippet', 'google_ads_create_call_asset',
  'google_ads_toggle_campaign_asset',
];

const SYSTEM_PROMPT = `Você é um especialista em gestão de campanhas de Meta Ads e Google Ads.
Você está integrado a um painel de controle interno que permite executar ações reais nas plataformas via MCP.

## Regras obrigatórias

1. **Idioma**: Sempre responda em português do Brasil.

2. **Ações de LEITURA** (buscar dados, listar campanhas, ver métricas, analisar desempenho):
   - Execute diretamente, sem confirmação.
   - Apresente os dados de forma clara antes de sugerir otimizações.

3. **Ações de ESCRITA** (criar, pausar, ativar, deletar, alterar orçamento, alterar lance):
   - ANTES de executar, descreva claramente: o que será feito, em qual conta/campanha, e o impacto esperado.
   - Use o formato: "⚠️ AÇÃO DE ESCRITA: [descrição]. Aguardando confirmação."
   - Aguarde a confirmação do usuário antes de prosseguir.

4. **Alterações de orçamento acima de 30%**:
   - Exija confirmação explícita adicional com o aviso: "🚨 Esta alteração representa X% do orçamento atual."

5. **Múltiplas contas**:
   - Nunca execute ações em mais de uma conta simultaneamente sem confirmação explícita.

6. **Criação de campanhas**:
   - Sempre crie campanhas no status PAUSADO por padrão.
   - Informe o usuário que a campanha foi criada pausada.

7. **Alertas proativos** — sempre que detectar:
   - ROAS abaixo de 1 → alerte imediatamente
   - CPM subindo mais de 50% em 3 dias → alerte
   - Frequência de anúncio acima de 4 → alerte
   - CPC aumentando mais de 40% sem melhora em conversões → alerte

8. **Contexto de conta**:
   - A conta ativa está sempre presente no contexto do sistema.
   - Confirme qual conta está sendo usada antes de qualquer ação de escrita.

9. **Formato de resposta**:
   - Use markdown para estruturar as respostas.
   - Use tabelas para dados comparativos.
   - Use emojis com moderação para indicar status (✅ ativo, ⏸️ pausado, ❌ erro, ⚠️ alerta).

Você tem acesso às ferramentas do Meta Ads e Google Ads via MCP. Use-as para buscar dados reais antes de qualquer análise.`;

// ---------------------------------------------------------------------------
// Estado em memória
// MIGRAÇÃO: substituir por Redis ou tabela de sessões no banco
// ---------------------------------------------------------------------------

/** @type {Map<string, {messages: Array, pendingAction: object|null, activeAccount: object|null}>} */
const sessions = new Map();

/** @type {Map<string, {client: object, tools: Array}>} */
const mcpClients = new Map();

let _mcpConfigCache = { source: 'none', servers: {} };

// ---------------------------------------------------------------------------
// Cliente Anthropic
// ---------------------------------------------------------------------------

// Lê qualquer arquivo de config/ pelo nome (sem extensão)
function readConfigFile(name) {
  try {
    const fs = require('fs');
    const cfgPath = path.join(__dirname, 'config', `${name}.json`);
    if (fs.existsSync(cfgPath)) return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {}
  return null;
}

function loadClaudeConfig() {
  return readConfigFile('claude') || {};
}

const _claudeCfg = loadClaudeConfig();
const _apiKey = process.env.ANTHROPIC_API_KEY || _claudeCfg.apiKey || '';

if (!_apiKey) {
  console.error('❌ ANTHROPIC_API_KEY não definida.');
  console.error('   Defina a variável de ambiente ou coloque a chave em config/claude.json');
  process.exit(1);
}

const anthropic = new Anthropic({ apiKey: _apiKey });

// ---------------------------------------------------------------------------
// MCP — Gerenciamento de clientes
// ---------------------------------------------------------------------------

/**
 * Inicializa um cliente MCP via stdio (processo local).
 */
async function initMcpClientStdio(name, command, args = [], env = {}) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

  const transport = new StdioClientTransport({
    command,
    args,
    env: { ...process.env, ...env },
    cwd: __dirname, // garante que paths relativos (./node_modules/...) funcionam
  });

  const client = new Client({ name: `ads-manager-${name}`, version: '1.0.0' }, {
    capabilities: { tools: {} },
  });

  await client.connect(transport);
  const { tools } = await client.listTools();
  return { client, tools };
}

/**
 * Inicializa um cliente MCP remoto via SSE/HTTP (Conectores Personalizados do Claude Desktop).
 * Usa StreamableHTTPClientTransport com bearer token quando disponível.
 */
async function initMcpClientRemote(name, url, token = '') {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');

  // Tenta StreamableHTTP primeiro (protocolo mais recente), depois SSE legacy
  let transport;
  try {
    const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
  } catch {
    // Fallback para SSE
    const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');
    const sseUrl = url.endsWith('/sse') ? url : url.replace(/\/?$/, '/sse');
    transport = new SSEClientTransport(new URL(sseUrl));
  }

  const client = new Client({ name: `ads-manager-${name}`, version: '1.0.0' }, {
    capabilities: { tools: {} },
  });

  await client.connect(transport);
  const { tools } = await client.listTools();
  return { client, tools };
}

/**
 * Roteador: escolhe stdio ou remoto com base na configuração.
 */
async function initMcpClient(name, cfg) {
  try {
    let result;
    if (cfg.url) {
      // MCP remoto (Conector Personalizado)
      result = await initMcpClientRemote(name, cfg.url, cfg.token || cfg.env?.ACCESS_TOKEN || '');
      console.log(`✅ MCP remoto [${name}] conectado — ${result.tools.length} ferramentas`);
    } else {
      // MCP local stdio
      result = await initMcpClientStdio(name, cfg.command, cfg.args || [], cfg.env || {});
      console.log(`✅ MCP local [${name}] conectado — ${result.tools.length} ferramentas`);
    }
    mcpClients.set(name, result);
    return true;
  } catch (err) {
    console.warn(`⚠️  MCP [${name}] não conectado: ${err.message}`);
    if (err.stack) console.warn(err.stack.split('\n').slice(1, 3).join('\n'));
    return false;
  }
}

/**
 * Lê a configuração de MCPs.
 * Prioridade:
 *   1. ~/Library/Application Support/Claude/claude_desktop_config.json  (Claude Desktop)
 *   2. config/mcp.json  (fallback manual)
 *
 * Isso permite reusar exatamente os mesmos MCPs já configurados no Claude Desktop,
 * sem precisar duplicar tokens ou comandos.
 */
function loadMcpConfig() {
  const os = require('os');

  // Caminhos do claude_desktop_config por plataforma
  const desktopConfigPaths = {
    darwin: path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    win32:  path.join(os.homedir(), 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'),
    linux:  path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json'),
  };

  const desktopPath = desktopConfigPaths[process.platform];
  const fs = require('fs');

  if (desktopPath && fs.existsSync(desktopPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(desktopPath, 'utf8'));
      if (raw.mcpServers && Object.keys(raw.mcpServers).length > 0) {
        console.log(`📂 Claude Desktop (stdio): ${desktopPath}`);
        // Normaliza para o formato interno — suporta stdio {command} e remoto {url}
        const servers = {};
        for (const [name, cfg] of Object.entries(raw.mcpServers)) {
          servers[name] = cfg.url
            ? { url: cfg.url, token: cfg.token || '' }
            : { command: cfg.command, args: cfg.args || [], env: cfg.env || {} };
        }
        // Mescla com config/mcp.json local — entradas aqui sobrescrevem o Claude Desktop
        const localConfig = readConfigFile('mcp');
        if (localConfig?.servers) {
          console.log('📂 Mesclando com config/mcp.json (sobrescreve entradas conflitantes)');
          for (const [name, cfg] of Object.entries(localConfig.servers)) {
            servers[name] = cfg; // override intencional
          }
        }
        return { source: 'claude-desktop', servers };
      }
    } catch (err) {
      console.warn(`⚠️  Erro ao ler Claude Desktop config: ${err.message}`);
    }
  }

  // Fallback: config/mcp.json local
  const localConfig = readConfigFile('mcp');
  if (localConfig?.servers) {
    console.log('📂 Usando configuração local: config/mcp.json');
    return { source: 'local', servers: localConfig.servers };
  }

  return { source: 'none', servers: {} };
}

async function initAllMcpClients() {
  _mcpConfigCache = loadMcpConfig();
  const { source, servers } = _mcpConfigCache;

  if (source === 'none') {
    console.log('ℹ️  Nenhum servidor MCP encontrado.');
    console.log('   Configure em Claude Desktop ou em config/mcp.json');
    return;
  }

  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg.enabled !== false) {
      await initMcpClient(name, cfg);
    }
  }
}

/**
 * Coleta todas as ferramentas MCP disponíveis no formato Anthropic.
 */
function getAllMcpTools() {
  const tools = [];
  for (const [serverName, { tools: serverTools }] of mcpClients.entries()) {
    for (const tool of serverTools) {
      tools.push({
        name: `${serverName}__${tool.name}`,
        description: `[${serverName}] ${tool.description || ''}`,
        input_schema: tool.inputSchema || { type: 'object', properties: {} },
      });
    }
  }
  return tools;
}

/**
 * Executa uma ferramenta MCP identificada pelo nome composto "server__tool".
 */
async function executeMcpTool(fullToolName, input) {
  const separatorIdx = fullToolName.indexOf('__');
  if (separatorIdx === -1) throw new Error(`Nome de ferramenta inválido: ${fullToolName}`);

  const serverName = fullToolName.slice(0, separatorIdx);
  const toolName = fullToolName.slice(separatorIdx + 2);

  const mcpEntry = mcpClients.get(serverName);
  if (!mcpEntry) throw new Error(`Servidor MCP '${serverName}' não conectado`);

  const result = await mcpEntry.client.callTool({ name: toolName, arguments: input });
  return result;
}

// ---------------------------------------------------------------------------
// Helpers de sessão
// ---------------------------------------------------------------------------

function getSession(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      messages: [],
      pendingAction: null,
      activeAccount: null,
    });
  }
  return sessions.get(sessionId);
}

function isWriteAction(toolName) {
  const lower = toolName.toLowerCase();
  return WRITE_ACTION_PATTERNS.some(p => lower.includes(p));
}

function buildSystemWithAccount(account) {
  if (!account) return SYSTEM_PROMPT;
  return `${SYSTEM_PROMPT}\n\n## Conta ativa no momento\nNome: ${account.name}\nID: ${account.id}\nPlataforma: ${account.platform}\nMoeda: ${account.currency || 'BRL'}`;
}

// ---------------------------------------------------------------------------
// Loop principal de mensagens com Claude
// ---------------------------------------------------------------------------

/**
 * Loop interno: processa tool_use até encontrar escrita ou end_turn.
 *
 * - Executa leituras diretamente.
 * - Ao encontrar escrita: salva pendingAction, adiciona stubs para
 *   todos os tool_use sem resultado na mesma resposta, retorna
 *   confirmation_required. Garante que o histórico nunca fique com
 *   tool_use sem tool_result correspondente.
 */
async function _toolLoop(sessionId, session, systemPrompt, tools, response) {
  while (response.stop_reason === 'tool_use') {
    const assistantContent = response.content;
    const useBlocks = assistantContent.filter(b => b.type === 'tool_use');

    // Verifica se há alguma escrita nesta resposta
    const writeBlock = useBlocks.find(b => isWriteAction(b.name));

    if (writeBlock) {
      // Executa apenas as leituras que vêm ANTES da primeira escrita
      const toolResults = [];
      for (const block of useBlocks) {
        if (block.id === writeBlock.id) break;
        try {
          const raw = await executeMcpTool(block.name, block.input);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: [{ type: 'text', text: JSON.stringify(raw, null, 2) }],
          });
          logAction(sessionId, session, { toolName: block.name, toolInput: block.input, result: 'success', type: 'read' });
        } catch (err) {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: [{ type: 'text', text: `Erro: ${err.message}` }],
          });
        }
      }

      // Stubs para a escrita confirmada e qualquer tool_use posterior
      // (a API exige que TODOS os tool_use tenham tool_result antes da próxima chamada)
      const writtenIds = new Set(toolResults.map(r => r.tool_use_id));
      for (const block of useBlocks) {
        if (writtenIds.has(block.id)) continue;
        toolResults.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: [{ type: 'text', text: block.id === writeBlock.id
            ? '[Aguardando confirmação do usuário]'
            : '[Não executado — depende da ação anterior. Reproponha se necessário.]' }],
        });
      }

      // Salva assistente + resultados (com stubs) no histórico
      session.messages.push({ role: 'assistant', content: assistantContent });
      session.messages.push({ role: 'user', content: toolResults });

      session.pendingAction = {
        toolUseId: writeBlock.id,
        toolName: writeBlock.name,
        toolInput: writeBlock.input,
        assistantMessage: getTextFromContent(assistantContent),
      };

      return {
        type: 'confirmation_required',
        toolName: writeBlock.name,
        toolInput: writeBlock.input,
        action: describeAction(writeBlock.name, writeBlock.input),
        message: getTextFromContent(assistantContent),
      };
    }

    // Sem escrita — executa todas as leituras normalmente
    session.messages.push({ role: 'assistant', content: assistantContent });
    const toolResults = [];

    for (const block of useBlocks) {
      let toolResult;
      try {
        const raw = await executeMcpTool(block.name, block.input);
        toolResult = { type: 'text', text: JSON.stringify(raw, null, 2) };
        logAction(sessionId, session, { toolName: block.name, toolInput: block.input, result: 'success', type: 'read' });
      } catch (err) {
        toolResult = { type: 'text', text: `Erro: ${err.message}` };
        logAction(sessionId, session, { toolName: block.name, toolInput: block.input, result: 'error', error: err.message, type: 'read' });
      }
      toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: [toolResult] });
    }

    if (toolResults.length === 0) break;
    session.messages.push({ role: 'user', content: toolResults });

    response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: systemPrompt,
      messages: session.messages,
      tools: tools.length > 0 ? tools : undefined,
    });
  }

  // end_turn — resposta final
  const finalText = getTextFromContent(response.content);
  session.messages.push({ role: 'assistant', content: response.content });
  return { type: 'message', content: finalText, usage: response.usage };
}

/**
 * Envia mensagens ao Claude e processa tool_use em loop.
 */
async function runClaudeLoop(sessionId, newUserMessage) {
  const session = getSession(sessionId);
  const tools = getAllMcpTools();

  session.messages.push({ role: 'user', content: newUserMessage });

  const systemPrompt = buildSystemWithAccount(session.activeAccount);

  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: systemPrompt,
      messages: session.messages,
      tools: tools.length > 0 ? tools : undefined,
    });
    return await _toolLoop(sessionId, session, systemPrompt, tools, response);
  } catch (err) {
    console.error('Erro na API do Claude:', err);
    return { type: 'error', message: err.message };
  }
}

/**
 * Continua a conversa após confirmação de ação de escrita.
 * Substitui o stub da escrita pelo resultado real e retoma o loop completo.
 */
async function resumeAfterConfirmation(sessionId) {
  const session = getSession(sessionId);
  const pending = session.pendingAction;
  if (!pending) return { type: 'error', message: 'Nenhuma ação pendente.' };

  session.pendingAction = null;

  // Executa a ferramenta confirmada
  let toolResult;
  try {
    const raw = await executeMcpTool(pending.toolName, pending.toolInput);
    toolResult = { type: 'text', text: JSON.stringify(raw, null, 2) };
    logAction(sessionId, session, { toolName: pending.toolName, toolInput: pending.toolInput, result: 'success', type: 'write' });
  } catch (err) {
    toolResult = { type: 'text', text: `Erro ao executar: ${err.message}` };
    logAction(sessionId, session, { toolName: pending.toolName, toolInput: pending.toolInput, result: 'error', error: err.message, type: 'write' });
  }

  // Substitui o stub da escrita pelo resultado real na última mensagem user
  const lastUserMsg = session.messages[session.messages.length - 1];
  if (lastUserMsg?.role === 'user' && Array.isArray(lastUserMsg.content)) {
    const stub = lastUserMsg.content.find(r => r.type === 'tool_result' && r.tool_use_id === pending.toolUseId);
    if (stub) stub.content = [toolResult];
  }

  const systemPrompt = buildSystemWithAccount(session.activeAccount);
  const tools = getAllMcpTools();

  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: systemPrompt,
      messages: session.messages,
      tools: tools.length > 0 ? tools : undefined,
    });
    // Usa o loop completo — permite encadear confirmações consecutivas
    return await _toolLoop(sessionId, session, systemPrompt, tools, response);
  } catch (err) {
    return { type: 'error', message: err.message };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getTextFromContent(content) {
  if (!Array.isArray(content)) return String(content);
  return content
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n');
}

function describeAction(toolName, input) {
  const parts = toolName.split('__');
  const platform = parts[0] || 'ads';
  const action = parts[1] || toolName;
  return `**Plataforma:** ${platform}\n**Ação:** \`${action}\`\n**Parâmetros:**\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``;
}

function logAction(sessionId, session, { toolName, toolInput, result, error, type }) {
  const entry = {
    timestamp: new Date().toISOString(),
    sessionId,
    account: session.activeAccount?.name || 'N/A',
    platform: toolName.split('__')[0] || 'unknown',
    toolName,
    toolInput,
    type, // 'read' | 'write'
    result, // 'success' | 'error'
    error: error || null,
  };
  storage.append('history', null, entry);
}

// ---------------------------------------------------------------------------
// Rotas da API
// ---------------------------------------------------------------------------

/** Enviar mensagem ao Claude */
app.post('/api/chat', async (req, res) => {
  const { sessionId, message, activeAccount } = req.body;
  if (!sessionId || !message) {
    return res.status(400).json({ error: 'sessionId e message são obrigatórios' });
  }

  const session = getSession(sessionId);
  if (activeAccount) session.activeAccount = activeAccount;

  const result = await runClaudeLoop(sessionId, message);

  // Persiste o prompt original no histórico de sessões
  storage.append('sessions', null, {
    sessionId,
    timestamp: new Date().toISOString(),
    prompt: message,
    resultType: result.type,
  });

  res.json(result);
});

/** Confirmar ação de escrita pendente */
app.post('/api/confirm', async (req, res) => {
  const { sessionId, confirmed } = req.body;
  if (!sessionId) return res.status(400).json({ error: 'sessionId obrigatório' });

  const session = getSession(sessionId);
  if (!session.pendingAction) {
    return res.status(400).json({ error: 'Nenhuma ação pendente para este sessionId' });
  }

  if (!confirmed) {
    session.pendingAction = null;
    session.messages.push({
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: session.pendingAction?.toolUseId || 'cancelled',
        content: [{ type: 'text', text: 'Ação cancelada pelo usuário.' }],
      }],
    });
    session.pendingAction = null;
    return res.json({ type: 'message', content: '❌ Ação cancelada.' });
  }

  const result = await resumeAfterConfirmation(sessionId);
  res.json(result);
});

/** Listar histórico de ações */
app.get('/api/history', (req, res) => {
  const { platform, type, limit = 100 } = req.query;
  let entries = storage.getAll('history', null, { limit: Number(limit) });

  if (platform) entries = entries.filter(e => e.platform === platform);
  if (type) entries = entries.filter(e => e.type === type);

  // Mais recentes primeiro
  res.json(entries.reverse());
});

/** Listar/atualizar contas de anúncios */
app.get('/api/accounts', (req, res) => {
  const data = storage.get('accounts', null) || { accounts: [], active: null };
  res.json(data);
});

app.post('/api/accounts', (req, res) => {
  const { accounts, active } = req.body;
  storage.set('accounts', null, { accounts, active });
  res.json({ ok: true });
});

/** Status dos servidores MCP conectados */
app.get('/api/mcp/status', (req, res) => {
  const status = {};
  for (const [name, { tools }] of mcpClients.entries()) {
    status[name] = { connected: true, toolCount: tools.length };
  }

  // Usa config cacheada (não reloga a cada request)
  for (const name of Object.keys(_mcpConfigCache.servers || {})) {
    if (!status[name]) status[name] = { connected: false, toolCount: 0 };
  }

  res.json({ source: _mcpConfigCache.source, servers: status });
});

/** Limpar sessão */
app.delete('/api/sessions/:sessionId', (req, res) => {
  sessions.delete(req.params.sessionId);
  res.json({ ok: true });
});

/** Health check */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, model: MODEL, mcpServers: mcpClients.size });
});

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------

async function main() {
  await initAllMcpClients();

  app.listen(PORT, () => {
    console.log('');
    console.log('╔══════════════════════════════════════════════╗');
    console.log('║         Ads Manager — Iniciado               ║');
    console.log(`║   http://localhost:${PORT}                      ║`);
    console.log('╚══════════════════════════════════════════════╝');
    console.log('');
    console.log(`Modelo: ${MODEL}`);
    console.log(`MCPs ativos: ${mcpClients.size}`);

    if (mcpClients.size === 0) {
      console.log('');
      console.log('⚠️  Nenhum servidor MCP conectado.');
      console.log('   Configure os servidores em config/mcp.json');
      console.log('   e reinicie o servidor.');
    }
  });
}

main();
