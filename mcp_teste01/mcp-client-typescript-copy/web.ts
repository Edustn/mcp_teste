import { createServer, IncomingMessage, ServerResponse } from "http";
import { MCPClient } from "./index.js";
import { pathToFileURL } from "url";

const HTML_PAGE = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<title>MCP Weather Client</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
:root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
body { margin: 0; padding: 0; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; min-height: 100vh; }
.container { width: min(720px, 100%); padding: 2rem 1.5rem 3rem; box-sizing: border-box; }
h1 { margin-bottom: 1rem; font-size: 2rem; }
form { display: grid; gap: 0.75rem; margin-bottom: 1.5rem; }
label { font-weight: 600; }
textarea { resize: vertical; min-height: 120px; padding: 0.75rem; border-radius: 0.75rem; border: 1px solid #334155; background: rgba(15, 23, 42, 0.9); color: inherit; font-size: 1rem; line-height: 1.5; }
textarea:focus { outline: 2px solid #38bdf8; outline-offset: 2px; }
button { justify-self: flex-start; background: linear-gradient(135deg, #38bdf8, #2563eb); border: none; color: #0f172a; font-weight: 600; padding: 0.75rem 1.5rem; border-radius: 999px; cursor: pointer; transition: transform 0.15s ease, box-shadow 0.15s ease; }
button:hover { transform: translateY(-1px); box-shadow: 0 10px 22px rgba(37, 99, 235, 0.25); }
button:active { transform: translateY(0); box-shadow: none; }
.status { min-height: 1.5rem; font-size: 0.95rem; color: #fbbf24; }
.results { display: grid; gap: 1rem; }
.message { border-radius: 0.75rem; padding: 1rem 1.25rem; background: rgba(148, 163, 184, 0.12); border: 1px solid rgba(148, 163, 184, 0.25); white-space: pre-line; }
.message time { display: block; font-size: 0.8rem; color: #94a3b8; margin-bottom: 0.5rem; }
.error { color: #fda4af; }
.empty { color: #94a3b8; }
</style>
</head>
<body>
<main class="container">
  <h1>MCP Weather Client</h1>
  <p>Envie uma pergunta ou comando e veja a resposta do modelo (incluindo saídas de ferramentas) abaixo.</p>
  <form id="query-form">
    <label for="query">Mensagem</label>
    <textarea id="query" name="query" placeholder="Ex.: Mostre os alertas de tempo severo para CA"></textarea>
    <button type="submit">Enviar</button>
  </form>
  <div id="status" class="status"></div>
  <section id="results" class="results" aria-live="polite">
    <p class="empty">Nenhuma resposta ainda.</p>
  </section>
</main>
<script>
const form = document.getElementById("query-form");
const textarea = document.getElementById("query");
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("results");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = textarea.value.trim();
  if (!query) {
    statusEl.textContent = "Digite uma mensagem.";
    statusEl.classList.add("error");
    return;
  }

  statusEl.textContent = "Processando...";
  statusEl.classList.remove("error");

  try {
    const response = await fetch("/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query })
    });

    const payload = await response.json().catch(() => null);

    if (!response.ok || !payload) {
      throw new Error(payload?.error || "Erro ao processar a solicitação.");
    }

    statusEl.textContent = "Resposta recebida.";
    const article = document.createElement("article");
    article.className = "message";
    const time = document.createElement("time");
    time.dateTime = new Date().toISOString();
    time.textContent = new Date().toLocaleString();
    article.appendChild(time);
    const pre = document.createElement("pre");
    pre.style.margin = "0";
    pre.textContent = payload.result || "(sem resposta)";
    article.appendChild(pre);

    const emptyState = resultsEl.querySelector(".empty");
    if (emptyState) {
      emptyState.remove();
    }
    resultsEl.prepend(article);

    textarea.value = "";
    textarea.focus();
  } catch (error) {
    console.error(error);
    statusEl.textContent = error instanceof Error ? error.message : "Erro inesperado.";
    statusEl.classList.add("error");
  }
});
</script>
</body>
</html>`;

const client = new MCPClient();

async function readRequestBody(request: IncomingMessage): Promise<string> {
    return await new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        request.on("end", () => {
            resolve(Buffer.concat(chunks).toString("utf8"));
        });
        request.on("error", reject);
    });
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown) {
    const payload = JSON.stringify(body);
    response.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
    });
    response.end(payload);
}

async function handleQuery(request: IncomingMessage, response: ServerResponse) {
    let rawBody: string = "";
    try {
        rawBody = await readRequestBody(request);
    } catch (error) {
        console.error("Falha ao ler o corpo da requisição:", error);
        sendJson(response, 400, { error: "Não foi possível ler a requisição." });
        return;
    }

    let payload: { query?: unknown };
    try {
        payload = rawBody ? JSON.parse(rawBody) : {};
    } catch (error) {
        sendJson(response, 400, { error: "Corpo inválido: esperado JSON." });
        return;
    }

    const query = typeof payload.query === "string" ? payload.query.trim() : "";
    if (!query) {
        sendJson(response, 400, { error: "Campo 'query' é obrigatório." });
        return;
    }

    try {
        const result = await client.processQuery(query);
        sendJson(response, 200, { result });
    } catch (error) {
        console.error("Erro ao processar consulta:", error);
        sendJson(response, 500, { error: "Falha ao obter resposta do modelo." });
    }
}

async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://localhost");

    if (request.method === "GET" && url.pathname === "/") {
        response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
        });
        response.end(HTML_PAGE);
        return;
    }

    if (request.method === "POST" && url.pathname === "/query") {
        await handleQuery(request, response);
        return;
    }

    if (request.method === "GET" && url.pathname === "/health") {
        sendJson(response, 200, { ok: true });
        return;
    }

    response.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "Rota não encontrada." }));
}

async function main() {
    const serverScriptPath = process.env.MCP_SERVER_SCRIPT ?? process.argv[2];
    if (!serverScriptPath) {
        console.error("Informe o caminho do servidor MCP via MCP_SERVER_SCRIPT ou argumento de linha de comando.");
        process.exitCode = 1;
        return;
    }

    try {
        await client.connectToServer(serverScriptPath);
    } catch (error) {
        console.error("Não foi possível conectar ao servidor MCP:", error);
        process.exitCode = 1;
        return;
    }

    const port = Number.parseInt(process.env.PORT ?? "3000", 10);
    const server = createServer((request, response) => {
        void handleRequest(request, response);
    });

    server.listen(port, () => {
        console.log(`Interface disponível em http://localhost:${port}`);
    });

    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        await client.cleanup().catch(() => undefined);
        await new Promise<void>((resolve) => server.close(() => resolve()));
    };

    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
    for (const signal of signals) {
        process.on(signal, () => {
            void shutdown().finally(() => process.exit(0));
        });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error("Erro não tratado:", error);
        process.exit(1);
    });
}
