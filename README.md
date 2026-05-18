# Ads Manager

Painel de controle local para gestão de **Meta Ads** e **Google Ads** via linguagem natural, usando Claude + MCP.

---

## Requisitos

- Node.js 18+
- Chave da API do Claude (Anthropic)
- Servidores MCP do Meta Ads e Google Ads configurados localmente

---

## Instalação

```bash
cd ads-manager
npm install
```

---

## Configuração

### 1. Chave da API do Claude

Defina a variável de ambiente antes de iniciar:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
```

Ou edite `config/claude.json` e coloque a chave no campo `apiKey`.

### 2. Servidores MCP

Edite `config/mcp.json` e configure os servidores MCP disponíveis na sua máquina.

#### Meta Ads
```json
{
  "meta-ads": {
    "enabled": true,
    "command": "npx",
    "args": ["-y", "@anthropic-ai/mcp-server-meta-ads"],
    "env": {
      "META_ACCESS_TOKEN": "seu_token",
      "META_APP_ID": "seu_app_id",
      "META_APP_SECRET": "seu_app_secret"
    }
  }
}
```

#### Google Ads
```json
{
  "google-ads": {
    "enabled": true,
    "command": "npx",
    "args": ["-y", "@anthropic-ai/mcp-server-google-ads"],
    "env": {
      "GOOGLE_ADS_DEVELOPER_TOKEN": "...",
      "GOOGLE_ADS_CLIENT_ID": "...",
      "GOOGLE_ADS_CLIENT_SECRET": "...",
      "GOOGLE_ADS_REFRESH_TOKEN": "..."
    }
  }
}
```

> Se os servidores MCP ainda não estiverem configurados, o sistema funciona normalmente para análises baseadas em texto — as ferramentas das plataformas ficam indisponíveis até a configuração.

---

## Iniciando o servidor

```bash
npm start
# ou
node server.js
```

Acesse: **http://localhost:3000**

Para desenvolvimento com auto-reload:
```bash
npm run dev
```

---

## Uso

### 1. Adicionar uma conta de anúncios
Clique no badge de conta no topo → "Adicionar Conta" → preencha nome, ID e plataforma.

### 2. Digitar comandos
Use linguagem natural no campo de chat. Exemplos:

- `"Liste as campanhas ativas do Meta com ROAS de hoje"`
- `"Qual campanha teve melhor desempenho essa semana?"`
- `"Pause a campanha 'Black Friday 2024'"`
- `"Aumente o orçamento da campanha X em 15%"`
- `"Crie uma campanha de conversão com orçamento de R$ 100/dia"`
- `"Compare o desempenho desta semana com a semana passada"`

### 3. Confirmação de ações de escrita
Toda ação que modifica dados (criar, pausar, alterar orçamento etc.) exige confirmação visual antes de executar.

### 4. Histórico
Acesse a aba **Histórico de Ações** para ver todas as operações executadas, com filtro por plataforma e tipo.

---

## Estrutura de arquivos

```
ads-manager/
├── server.js              # Backend Express + Claude API + MCP client
├── package.json
├── CLAUDE.md              # Instruções do sistema para o Claude
├── README.md
├── public/
│   ├── index.html         # Interface principal
│   ├── style.css          # Tema escuro
│   └── app.js             # Lógica frontend
├── data/
│   ├── storage.js         # Módulo de persistência (pronto para migração para DB)
│   ├── history.json       # Log de todas as ações
│   ├── accounts.json      # Contas de anúncios configuradas
│   └── sessions.json      # Histórico de sessões
└── config/
    ├── mcp.json           # Configuração dos servidores MCP
    └── claude.json        # Configuração da API do Claude
```

---

## Migração para banco de dados

Quando precisar migrar de arquivos JSON para PostgreSQL/Supabase:

1. Abra `data/storage.js`
2. Substitua as funções `readFile`/`writeFile` por chamadas ao driver do banco
3. A interface pública (`get`, `set`, `append`, `getAll`) **não muda** — o resto da aplicação não precisa ser alterado

Pontos marcados no código para futura autenticação de usuários: veja os comentários `// MIGRAÇÃO:` em `server.js`.

---

## MCPs necessários para funcionamento completo

| Plataforma | Pacote MCP | Credenciais necessárias |
|------------|-----------|------------------------|
| Meta Ads   | `@anthropic-ai/mcp-server-meta-ads` | Access Token, App ID, App Secret |
| Google Ads | `@anthropic-ai/mcp-server-google-ads` | Developer Token, Client ID/Secret, Refresh Token |

---

## Segurança

- Nunca commite `config/mcp.json` com tokens reais — adicione ao `.gitignore`
- Use variáveis de ambiente para `ANTHROPIC_API_KEY`
- O sistema só é acessível localmente (localhost:3000) por padrão
- Toda ação de escrita exige confirmação manual antes de executar
