import { config as configDotenv } from "dotenv";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, stat } from "node:fs/promises";
import { WebSocketServer } from "ws";
import { createGitHubCommitServer } from "./createServer.js";
import { WebSocketServerTransport } from "./transports/webSocketTransport.js";

configDotenv();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "../../");
const publicDir = path.resolve(projectRoot, "public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png"
};

async function serveStaticFile(filePath: string, res: http.ServerResponse): Promise<void> {
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Arquivo não encontrado");
      return;
    }

    const fileContent = await readFile(filePath);
    const ext = path.extname(filePath);
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    res.end(fileContent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Arquivo não encontrado");
      return;
    }

    console.error("Erro ao servir arquivo estático", error);
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Erro interno do servidor");
  }
}

const httpServer = http.createServer(async (req, res) => {
  if (!req.url || !req.method) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Requisição inválida");
    return;
  }

  if (req.method !== "GET") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Método não permitido");
    return;
  }

  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  const relativePath = requestUrl.pathname === "/" ? "index.html" : decodeURIComponent(requestUrl.pathname.slice(1));
  const normalizedPath = path
    .normalize(relativePath)
    .replace(/^(\.\.[/\\])+/g, "");
  const filePath = path.resolve(publicDir, normalizedPath);

  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Acesso negado");
    return;
  }

  await serveStaticFile(filePath, res);
});

const wsServer = new WebSocketServer({
  server: httpServer,
  path: "/mcp"
});

wsServer.on("connection", async (socket) => {
  const transport = new WebSocketServerTransport(socket);
  const server = createGitHubCommitServer();

  transport.onerror = (error) => {
    console.error("Erro no transporte WebSocket MCP", error);
  };

  transport.onclose = async () => {
    try {
      await server.close();
    } catch (error) {
      console.error("Erro ao encerrar sessão MCP", error);
    }
  };

  try {
    await server.connect(transport);
  } catch (error) {
    console.error("Falha ao conectar transporte WebSocket MCP", error);
    socket.close(1011, "Erro interno do servidor");
  }
});

const port = Number(process.env.PORT) || 3001;
httpServer.listen(port, () => {
  console.log(`Servidor web disponível em http://localhost:${port}`);
  console.log(`Endpoint MCP via WebSocket: ws://localhost:${port}/mcp`);
});
