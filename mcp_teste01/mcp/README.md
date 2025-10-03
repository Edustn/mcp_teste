# GitHub MCP

Servidor [Model Context Protocol](https://modelcontextprotocol.io/) escrito em TypeScript que expõe a ferramenta `github.get_latest_commits` e disponibiliza uma interface web que consome apenas o canal MCP (sem chamadas REST diretas).

## Estrutura do projeto

- `src/services/githubCommits.ts` — lógica compartilhada para consultar commits no GitHub.
- `src/server/createServer.ts` — fábrica que instancia o `McpServer` com a ferramenta registrada.
- `src/server/index.ts` — ponto de entrada via STDIO (para clientes MCP tradicionais).
- `src/server/webServer.ts` — servidor HTTP/WS que serve o frontend e encaminha mensagens MCP sobre WebSocket.
- `src/server/transports/webSocketTransport.ts` — transporte MCP sobre WebSocket utilizado pelo frontend.
- `frontend/main.ts` — código TypeScript do frontend; compilado para `public/assets/main.js`.
- `public/` — ativos estáticos publicados pelo servidor web (HTML, CSS e bundle gerado).

## Pré-requisitos

- Node.js 18 ou superior (requer `fetch` nativo e WebSocket estável)
- Token pessoal do GitHub com permissão de leitura (`GITHUB_TOKEN`)

## Instalação

```bash
npm install
```

Copie o arquivo de exemplo de variáveis e ajuste os valores:

```bash
cp .env.example .env
```

Defina pelo menos `GITHUB_TOKEN`; opcionalmente use `GITHUB_DEFAULT_OWNER` e `GITHUB_DEFAULT_REPO` para valores padrão.

## Build

Compile backend e frontend para JavaScript:

```bash
npm run build
```

Os artefatos são gerados em `dist/` (servidor) e `public/assets/` (frontend).

## Execução

### Servidor MCP via STDIO

Usado por clientes MCP que se conectam por STDIO (ex.: `npx mcp`):

```bash
npm run start
```

### Servidor web + frontend

1. Gere o bundle do frontend (`npm run build` ou rode `npm run dev:client` em outro terminal).
2. Inicie o servidor HTTP/WebSocket:

   ```bash
   npm run start:web
   ```

3. Abra `http://localhost:3001` no navegador. O frontend abrirá um WebSocket em `ws://localhost:3001/mcp`, inicializará o protocolo MCP e chamará `github.get_latest_commits` para preencher a tela.

Para desenvolvimento interativo, rode em terminais separados:

```bash
npm run dev:client     # recompila frontend em watch mode
npm run dev:web        # executa o servidor HTTP/WS direto de TypeScript
```

## Fluxo Frontend ⇄ MCP

- O navegador estabelece um WebSocket com subprotocolo `mcp` (rota `/mcp`).
- A handshake MCP (`initialize` + `notifications/initialized`) ocorre no browser.
- Cada submissão do formulário gera uma chamada `tools/call` para `github.get_latest_commits`.
- A resposta estruturada (`content` JSON) é renderizada na interface. Não há chamadas REST ao backend para dados.

## Teste ponta a ponta

1. Configure `.env` com token e, se desejar, owner/repo padrão.
2. Execute `npm run build` para gerar os bundles.
3. Inicie `npm run start:web`.
4. Acesse `http://localhost:3001`, preencha os campos e envie o formulário.
5. Verifique devtools do navegador: haverá apenas um WebSocket ativo (`/mcp`); as respostas com commits devem aparecer na UI.

## Dicas

- Em caso de erro de autenticação, confirme `GITHUB_TOKEN` e limites de rate limit do GitHub.
- O servidor fecha a sessão MCP ao encerrar o WebSocket; envie o formulário novamente para reconectar.
- Para ajustar o frontend, edite `frontend/main.ts` e deixe `npm run dev:client` recompilar automaticamente.
