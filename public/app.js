/**
 * Ads Manager — Frontend
 *
 * Estado global da sessão:
 *   - sessionId: UUID gerado no carregamento (uma sessão por aba)
 *   - activeAccount: conta de anúncios ativa no momento
 *   - pendingConfirmation: ação de escrita aguardando confirmação
 */

// ---------------------------------------------------------------------------
// Estado global
// ---------------------------------------------------------------------------

const state = {
  sessionId: crypto.randomUUID(),
  activeAccount: null,
  pendingConfirmation: null,
  accounts: [],
  isThinking: false,
};

// ---------------------------------------------------------------------------
// Configuração do Marked (markdown renderer)
// ---------------------------------------------------------------------------

if (window.marked) {
  marked.setOptions({
    breaks: true,
    gfm: true,
  });
}

function renderMarkdown(text) {
  if (!window.marked) return escapeHtml(text).replace(/\n/g, '<br>');
  return marked.parse(text);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

async function apiPost(endpoint, body) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function apiGet(endpoint) {
  const res = await fetch(endpoint);
  return res.json();
}

// ---------------------------------------------------------------------------
// Chat — envio de mensagem
// ---------------------------------------------------------------------------

async function sendMessage(text) {
  if (!text.trim() || state.isThinking) return;

  appendMessage('user', text);
  clearInput();
  setThinking(true);

  const result = await apiPost('/api/chat', {
    sessionId: state.sessionId,
    message: text,
    activeAccount: state.activeAccount,
  }).catch(err => ({ type: 'error', message: err.message }));

  setThinking(false);
  handleResult(result);
}

function handleResult(result) {
  if (!result) return;

  if (result.type === 'message') {
    appendMessage('assistant', result.content);
  } else if (result.type === 'confirmation_required') {
    // Mostra a descrição da ação no chat antes do modal
    appendMessage('assistant', result.message || 'Aguardando confirmação para executar a ação.');
    state.pendingConfirmation = result;
    showConfirmModal(result);
  } else if (result.type === 'error') {
    appendMessage('error', `Erro: ${result.message}`);
  }
}

// ---------------------------------------------------------------------------
// Chat — DOM
// ---------------------------------------------------------------------------

function appendMessage(role, content) {
  const feed = document.getElementById('chat-messages');

  // Remove welcome screen na primeira mensagem
  const welcome = feed.querySelector('.welcome-msg');
  if (welcome) welcome.remove();

  const roleLabels = {
    user: 'Você',
    assistant: 'Claude',
    system: 'Sistema',
    error: 'Erro',
  };

  const div = document.createElement('div');
  div.className = `msg ${role}`;
  div.innerHTML = `
    <span class="msg-role">${roleLabels[role] || role}</span>
    <div class="msg-bubble">${role === 'user' ? escapeHtml(content).replace(/\n/g, '<br>') : renderMarkdown(content)}</div>
  `;

  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
}

function clearInput() {
  document.getElementById('chat-input').value = '';
  document.getElementById('chat-input').style.height = 'auto';
}

function setThinking(val) {
  state.isThinking = val;
  const el = document.getElementById('thinking-indicator');
  const btn = document.getElementById('btn-send');
  el.classList.toggle('hidden', !val);
  btn.disabled = val;

  if (val) {
    const feed = document.getElementById('chat-messages');
    feed.scrollTop = feed.scrollHeight;
  }
}

// ---------------------------------------------------------------------------
// Modal de confirmação
// ---------------------------------------------------------------------------

function showConfirmModal(result) {
  const overlay = document.getElementById('confirm-overlay');
  const detail  = document.getElementById('modal-action-detail');

  // Renderiza descrição markdown da ação
  detail.innerHTML = renderMarkdown(result.action || '');
  overlay.classList.remove('hidden');
  document.getElementById('btn-confirm-action').focus();
}

function hideConfirmModal() {
  document.getElementById('confirm-overlay').classList.add('hidden');
}

async function confirmAction(confirmed) {
  hideConfirmModal();
  setThinking(true);

  const result = await apiPost('/api/confirm', {
    sessionId: state.sessionId,
    confirmed,
  }).catch(err => ({ type: 'error', message: err.message }));

  setThinking(false);
  state.pendingConfirmation = null;
  handleResult(result);
}

// ---------------------------------------------------------------------------
// Painel lateral — status MCP
// ---------------------------------------------------------------------------

async function loadMcpStatus() {
  try {
    const data = await apiGet('/api/mcp/status');
    // Suporta formato novo {source, servers} e formato legado objeto plano
    const servers = data.servers || data;
    const source  = data.source;

    const container = document.getElementById('mcp-connections');
    container.innerHTML = '';

    const entries = Object.entries(servers);
    if (entries.length === 0) {
      container.innerHTML = '<p class="panel-empty">Nenhum servidor MCP configurado.</p>';
      return;
    }

    if (source && source !== 'none') {
      const srcLabel = source === 'claude-desktop' ? 'Claude Desktop' : 'config/mcp.json';
      const hint = document.createElement('p');
      hint.className = 'panel-empty';
      hint.style.marginBottom = '8px';
      hint.textContent = `Fonte: ${srcLabel}`;
      container.appendChild(hint);
    }

    for (const [name, info] of entries) {
      const row = document.createElement('div');
      row.className = 'mcp-row';
      const badgeClass = info.connected ? 'connected' : 'disconnected';
      const badgeText  = info.connected ? `✓ ${info.toolCount} tools` : '✗ offline';
      row.innerHTML = `
        <span class="mcp-name">${formatMcpName(name)}</span>
        <span class="mcp-badge ${badgeClass}">${badgeText}</span>
      `;
      container.appendChild(row);
    }

    // Atualiza pills na topbar
    const s = servers;
    updateTopbarMcpPill('meta',   s['meta']?.connected   || s['meta-ads']?.connected);
    updateTopbarMcpPill('google', s['google']?.connected || s['google-ads']?.connected);
  } catch {
    // Backend ainda não iniciado
  }
}

function formatMcpName(name) {
  const map = { 'meta': 'Meta Ads', 'meta-ads': 'Meta Ads', 'google': 'Google Ads', 'google-ads': 'Google Ads' };
  return map[name] || name;
}

function updateTopbarMcpPill(platform, connected) {
  const el = document.getElementById(`mcp-status-${platform}`);
  if (!el) return;
  const dot = el.querySelector('.dot');
  if (dot) {
    dot.classList.toggle('dot-on',  !!connected);
    dot.classList.toggle('dot-off', !connected);
  }
}

// ---------------------------------------------------------------------------
// Painel lateral — campanhas (obtidas via chat com Claude)
// ---------------------------------------------------------------------------

async function refreshCampaigns() {
  const btn = document.getElementById('btn-refresh');
  btn.disabled = true;
  btn.textContent = '↻ Carregando...';

  // Usa o Claude para buscar campanhas ativas via MCP
  const prompt = 'Liste as campanhas ativas de hoje com status, gasto do dia e ROAS. Formate como JSON no seguinte schema: [{"name":"...","platform":"meta|google","status":"...","spend":"...","roas":"..."}]';

  try {
    const result = await apiPost('/api/chat', {
      sessionId: state.sessionId,
      message: prompt,
      activeAccount: state.activeAccount,
    });

    if (result.type === 'message') {
      parseCampaignsFromResponse(result.content);
    }
  } catch (err) {
    document.getElementById('campaigns-list').innerHTML =
      `<p class="panel-empty">Erro ao carregar: ${err.message}</p>`;
  }

  btn.disabled = false;
  btn.textContent = '↻ Refresh';
}

function parseCampaignsFromResponse(text) {
  const list = document.getElementById('campaigns-list');

  // Tenta extrair JSON da resposta do Claude
  try {
    const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    const raw = jsonMatch ? jsonMatch[1] : text;
    const campaigns = JSON.parse(raw);

    if (!Array.isArray(campaigns) || campaigns.length === 0) {
      list.innerHTML = '<p class="panel-empty">Nenhuma campanha ativa encontrada.</p>';
      return;
    }

    list.innerHTML = '';
    let totalSpend = 0, roasSum = 0, roasCount = 0;

    for (const c of campaigns) {
      const spend = parseFloat(String(c.spend).replace(/[^0-9.]/g, '')) || 0;
      const roas  = parseFloat(String(c.roas).replace(/[^0-9.]/g, ''))  || 0;
      totalSpend += spend;
      if (roas > 0) { roasSum += roas; roasCount++; }

      const roasClass = roas === 0 ? '' : roas < 1 ? 'bad' : roas < 2 ? 'warn' : 'good';

      const card = document.createElement('div');
      card.className = 'campaign-card';
      card.innerHTML = `
        <div class="campaign-top">
          <span class="campaign-name">${escapeHtml(c.name || 'Sem nome')}</span>
          <span class="campaign-platform platform-${c.platform || 'meta'}">${(c.platform || 'meta').toUpperCase()}</span>
        </div>
        <div class="campaign-metrics">
          <div class="metric-pair"><span class="metric-label">Gasto</span><span class="metric-value">${c.spend || '—'}</span></div>
          <div class="metric-pair"><span class="metric-label">ROAS</span><span class="metric-value ${roasClass}">${c.roas || '—'}</span></div>
          <div class="metric-pair"><span class="metric-label">Status</span><span class="metric-value">${formatStatus(c.status)}</span></div>
        </div>
      `;
      list.appendChild(card);
    }

    // Atualiza resumo
    document.getElementById('sum-spend').textContent = `R$ ${totalSpend.toFixed(2)}`;
    document.getElementById('sum-roas').textContent = roasCount > 0 ? (roasSum / roasCount).toFixed(2) : '—';
  } catch {
    // Não conseguiu parsear — apenas exibe a resposta
    list.innerHTML = `<p class="panel-empty">Dados recebidos. Veja o chat.</p>`;
  }
}

function formatStatus(status) {
  if (!status) return '—';
  const s = status.toLowerCase();
  if (s.includes('active') || s.includes('ativo'))  return 'Ativo';
  if (s.includes('pause')  || s.includes('pausado')) return 'Pausado';
  return status;
}

// ---------------------------------------------------------------------------
// Gerenciamento de contas
// ---------------------------------------------------------------------------

async function loadAccounts() {
  try {
    const data = await apiGet('/api/accounts');
    state.accounts = data.accounts || [];

    if (data.active) {
      const acc = state.accounts.find(a => a.id === data.active);
      if (acc) setActiveAccount(acc, false);
    }

    renderAccountBadge();
  } catch { /* offline */ }
}

function setActiveAccount(account, persist = true) {
  state.activeAccount = account;
  renderAccountBadge();

  if (persist) {
    apiPost('/api/accounts', {
      accounts: state.accounts,
      active: account?.id || null,
    });
  }
}

function renderAccountBadge() {
  const label = document.getElementById('active-account-label');
  if (state.activeAccount) {
    label.textContent = `${state.activeAccount.name} (${state.activeAccount.platform.toUpperCase()})`;
  } else {
    label.textContent = 'Selecionar conta...';
  }
}

function showAccountsModal() {
  renderAccountsList();
  document.getElementById('accounts-overlay').classList.remove('hidden');
}

function hideAccountsModal() {
  document.getElementById('accounts-overlay').classList.add('hidden');
}

function renderAccountsList() {
  const container = document.getElementById('accounts-list');
  if (state.accounts.length === 0) {
    container.innerHTML = '<p class="panel-empty">Nenhuma conta cadastrada. Adicione abaixo.</p>';
    return;
  }

  container.innerHTML = '<div class="accounts-list-items"></div>';
  const list = container.querySelector('.accounts-list-items');

  for (const acc of state.accounts) {
    const isActive = state.activeAccount?.id === acc.id;
    const item = document.createElement('div');
    item.className = `account-item${isActive ? ' is-active' : ''}`;
    item.innerHTML = `
      <div class="account-item-info">
        <div class="account-item-name">${escapeHtml(acc.name)} ${isActive ? '<span class="active-badge">ATIVA</span>' : ''}</div>
        <div class="account-item-id">${escapeHtml(acc.id)} · ${acc.platform.toUpperCase()} · ${acc.currency || 'BRL'}</div>
      </div>
      <div class="account-item-actions">
        ${!isActive ? `<button class="btn btn-primary btn-sm" onclick="selectAccount('${acc.id}')">Selecionar</button>` : ''}
        <button class="btn btn-ghost btn-sm" onclick="removeAccount('${acc.id}')">Remover</button>
      </div>
    `;
    list.appendChild(item);
  }
}

function selectAccount(id) {
  const acc = state.accounts.find(a => a.id === id);
  if (acc) {
    setActiveAccount(acc);
    renderAccountsList();
    appendMessage('system', `Conta ativa: **${acc.name}** (${acc.platform.toUpperCase()} · ${acc.id})`);
  }
}

function removeAccount(id) {
  state.accounts = state.accounts.filter(a => a.id !== id);
  if (state.activeAccount?.id === id) setActiveAccount(null);
  renderAccountsList();
  apiPost('/api/accounts', { accounts: state.accounts, active: state.activeAccount?.id || null });
}

function addAccount() {
  const name     = document.getElementById('new-account-name').value.trim();
  const id       = document.getElementById('new-account-id').value.trim();
  const platform = document.getElementById('new-account-platform').value;
  const currency = document.getElementById('new-account-currency').value.trim() || 'BRL';

  if (!name || !id) {
    alert('Nome e ID da conta são obrigatórios.');
    return;
  }

  const acc = { name, id, platform, currency };
  state.accounts.push(acc);

  // Seleciona automaticamente se for a primeira conta
  if (state.accounts.length === 1) setActiveAccount(acc);

  renderAccountsList();
  apiPost('/api/accounts', { accounts: state.accounts, active: state.activeAccount?.id || null });

  // Limpa formulário
  document.getElementById('new-account-name').value = '';
  document.getElementById('new-account-id').value = '';
}

// ---------------------------------------------------------------------------
// Histórico de ações
// ---------------------------------------------------------------------------

async function loadHistory() {
  const platform = document.getElementById('filter-platform').value;
  const type     = document.getElementById('filter-type').value;

  const params = new URLSearchParams({ limit: 200 });
  if (platform) params.set('platform', platform);
  if (type)     params.set('type', type);

  const entries = await apiGet(`/api/history?${params}`).catch(() => []);

  const list = document.getElementById('history-list');

  if (!entries.length) {
    list.innerHTML = '<p class="panel-empty">Nenhum registro encontrado.</p>';
    return;
  }

  list.innerHTML = '';
  for (const e of entries) {
    const div = document.createElement('div');
    div.className = 'history-entry';

    const ts = new Date(e.timestamp).toLocaleString('pt-BR');
    const inputStr = e.toolInput ? JSON.stringify(e.toolInput) : '';

    div.innerHTML = `
      <span class="history-type-badge ${e.type || 'read'}">${e.type === 'write' ? 'Escrita' : 'Leitura'}</span>
      <div class="history-main">
        <span class="history-tool">${escapeHtml(e.toolName || '')}</span>
        <span class="history-account">${escapeHtml(e.account || '')} · ${escapeHtml(e.platform || '')}</span>
        ${inputStr ? `<span class="history-input">${escapeHtml(inputStr.slice(0, 120))}${inputStr.length > 120 ? '…' : ''}</span>` : ''}
      </div>
      <div class="history-meta">
        <div class="history-ts">${ts}</div>
        <div class="history-result ${e.result === 'success' ? 'result-success' : 'result-error'}">
          ${e.result === 'success' ? '✓ OK' : '✗ Erro'}
        </div>
      </div>
    `;
    list.appendChild(div);
  }
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tabName));
  document.querySelectorAll('.tab-content').forEach(c => {
    const id = c.id.replace('tab-', '');
    c.style.display = id === tabName ? 'flex' : 'none';
    c.classList.toggle('active', id === tabName);
  });

  if (tabName === 'history') loadHistory();
}

// ---------------------------------------------------------------------------
// Nova sessão
// ---------------------------------------------------------------------------

function newSession() {
  if (!confirm('Iniciar nova sessão? O histórico desta conversa será mantido nos logs.')) return;
  state.sessionId = crypto.randomUUID();
  state.pendingConfirmation = null;
  state.isThinking = false;

  const feed = document.getElementById('chat-messages');
  feed.innerHTML = `
    <div class="welcome-msg">
      <div class="welcome-icon">📊</div>
      <h3>Nova Sessão Iniciada</h3>
      <p>Sessão ID: <code>${state.sessionId.slice(0, 8)}…</code></p>
    </div>
  `;

  appendMessage('system', 'Nova sessão iniciada. Contexto da conversa anterior foi descartado.');
}

// ---------------------------------------------------------------------------
// Auto-resize textarea
// ---------------------------------------------------------------------------

function autoResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 200) + 'px';
}

// ---------------------------------------------------------------------------
// Event listeners
// ---------------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', () => {

  // Input de chat
  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('btn-send');

  input.addEventListener('input', () => autoResize(input));

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage(input.value);
    }
  });

  sendBtn.addEventListener('click', () => sendMessage(input.value));

  // Confirmação
  document.getElementById('btn-confirm-action').addEventListener('click', () => confirmAction(true));
  document.getElementById('btn-cancel-action').addEventListener('click',  () => confirmAction(false));

  // Fechar overlay ao clicar fora do modal
  document.getElementById('confirm-overlay').addEventListener('click', e => {
    if (e.target === e.currentTarget) confirmAction(false);
  });

  // Contas
  document.getElementById('btn-active-account').addEventListener('click', showAccountsModal);
  document.getElementById('btn-close-accounts').addEventListener('click', hideAccountsModal);
  document.getElementById('btn-add-account').addEventListener('click', addAccount);
  document.getElementById('accounts-overlay').addEventListener('click', e => {
    if (e.target === e.currentTarget) hideAccountsModal();
  });

  // Tecla Enter nos inputs do formulário de conta
  ['new-account-name','new-account-id','new-account-currency'].forEach(id => {
    document.getElementById(id).addEventListener('keydown', e => {
      if (e.key === 'Enter') addAccount();
    });
  });

  // Refresh e nova sessão
  document.getElementById('btn-refresh').addEventListener('click', refreshCampaigns);
  document.getElementById('btn-new-session').addEventListener('click', newSession);

  // Tabs
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  // Filtros do histórico
  document.getElementById('btn-load-history').addEventListener('click', loadHistory);

  // ---------------------------------------------------------------------------
  // Inicialização
  // ---------------------------------------------------------------------------

  loadAccounts();
  loadMcpStatus();

  // Polling leve do status MCP a cada 30s
  setInterval(loadMcpStatus, 30_000);

  // Foca o input de chat
  input.focus();
});
