const form = document.getElementById("commit-form") as HTMLFormElement;
const statusEl = document.getElementById("status") as HTMLParagraphElement;
const resultsEl = document.getElementById("results") as HTMLElement;
const commitTemplate = document.getElementById("commit-template") as HTMLTemplateElement;

if (!form || !statusEl || !resultsEl || !commitTemplate) {
  throw new Error("Elementos obrigatórios não encontrados no DOM");
}

function getWebSocketUrl(): string {
  const url = new URL(window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/mcp";
  url.search = "";
  url.hash = "";
  return url.toString();
}

const MCP_PROTOCOL_VERSION = "2025-06-18";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

interface ToolTextContent {
  type: "text";
  text: string;
}

interface ToolJsonContent {
  type: "json";
  json: JsonValue;
}

type ToolContent = ToolTextContent | ToolJsonContent;

interface CallToolSuccess {
  content: ToolContent[];
  isError?: false;
}

interface CallToolError {
  content: ToolContent[];
  isError: true;
}

type CallToolResponse = CallToolSuccess | CallToolError;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

class McpWebSocketClient {
  private socket: WebSocket | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private connectPromise: Promise<void> | null = null;
  private readonly closeCallbacks = new Set<() => void>();

  onClose(callback: () => void): void {
    this.closeCallbacks.add(callback);
  }

  async connect(): Promise<void> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return;
    }

    if (this.connectPromise) {
      return await this.connectPromise;
    }

    this.connectPromise = new Promise((resolve, reject) => {
      const socket = new WebSocket(getWebSocketUrl(), "mcp");
      this.socket = socket;

      socket.addEventListener("message", (event) => {
        this.handleMessage(event);
      });

      socket.addEventListener("close", () => {
        this.rejectAllPending(new Error("Conexão MCP encerrada"));
        this.closeCallbacks.forEach((cb) => cb());
        this.connectPromise = null;
      });

      socket.addEventListener("error", () => {
        const error = new Error("Falha na conexão MCP");
        if (socket.readyState !== WebSocket.OPEN) {
          reject(error);
        }
      });

      socket.addEventListener("open", async () => {
        try {
          await this.initialize();
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
          socket.close();
        }
      });
    });

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResponse> {
    await this.ensureConnected();
    const result = await this.request("tools/call", {
      name,
      arguments: args
    });
    return result as CallToolResponse;
  }

  private async initialize(): Promise<void> {
    const result = await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: {}
      },
      clientInfo: {
        name: "github-mcp-web",
        version: "0.1.0"
      }
    });

    if (!result || typeof result !== "object" || !("capabilities" in result)) {
      throw new Error("Resposta de inicialização inválida do servidor MCP");
    }

    await this.notification("notifications/initialized", {});
  }

  private async ensureConnected(): Promise<void> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      await this.connect();
    }
  }

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    await this.ensureSocketOpen();
    const id = this.nextRequestId++;
    const payload = {
      jsonrpc: "2.0" as const,
      id,
      method,
      params
    };

    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject
      });
    });

    this.socket!.send(JSON.stringify(payload));
    return await promise;
  }

  private async notification(method: string, params: Record<string, unknown>): Promise<void> {
    await this.ensureSocketOpen();
    const message = {
      jsonrpc: "2.0" as const,
      method,
      params
    };
    this.socket!.send(JSON.stringify(message));
  }

  private async ensureSocketOpen(): Promise<void> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error("Conexão MCP não está pronta");
    }
  }

  private handleMessage(event: MessageEvent<string>): void {
    try {
      const message = JSON.parse(event.data) as {
        id?: number;
        result?: unknown;
        error?: {
          code?: number;
          message?: string;
        };
      };

      if (typeof message.id === "number") {
        const pending = this.pending.get(message.id);
        if (!pending) {
          return;
        }
        this.pending.delete(message.id);

        if (message.error) {
          const errorMessage = message.error.message ?? "Erro desconhecido na chamada MCP";
          pending.reject(new Error(errorMessage));
          return;
        }

        pending.resolve(message.result);
      }
    } catch (error) {
      console.error("Falha ao processar mensagem MCP", error);
    }
  }

  private rejectAllPending(error: Error): void {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    entries.forEach((pending) => pending.reject(error));
  }
}

interface CommitAuthor {
  name: string;
  email: string | null;
  date: string | null;
}

interface CommitInfo {
  sha: string;
  message: string;
  url: string;
  author: CommitAuthor;
}

interface CommitResultPayload {
  owner: string;
  repo: string;
  branch: string | null;
  limit: number;
  commits: CommitInfo[];
}

function isCommitAuthor(value: unknown): value is CommitAuthor {
  if (!value || typeof value !== "object") {
    return false;
  }
  const author = value as Record<string, unknown>;
  return typeof author.name === "string";
}

function isCommitInfo(value: unknown): value is CommitInfo {
  if (!value || typeof value !== "object") {
    return false;
  }
  const commit = value as Record<string, unknown>;
  return (
    typeof commit.sha === "string" &&
    typeof commit.message === "string" &&
    typeof commit.url === "string" &&
    isCommitAuthor(commit.author)
  );
}

function isCommitResultPayload(value: unknown): value is CommitResultPayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.owner === "string" &&
    typeof payload.repo === "string" &&
    Array.isArray(payload.commits) &&
    payload.commits.every(isCommitInfo)
  );
}

function setStatus(message: string, state: "info" | "success" | "error" = "info"): void {
  statusEl.textContent = message;
  statusEl.dataset.state = state;
}

function clearResults(): void {
  resultsEl.innerHTML = "";
}

function formatDate(dateString: string | null): string {
  if (!dateString) {
    return "Data desconhecida";
  }

  const date = new Date(dateString);
  if (Number.isNaN(date.valueOf())) {
    return dateString;
  }

  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}

function renderCommits(commits: CommitInfo[]): void {
  clearResults();

  if (commits.length === 0) {
    const empty = document.createElement("p");
    empty.textContent = "Nenhum commit encontrado para os parâmetros informados.";
    resultsEl.appendChild(empty);
    return;
  }

  commits.forEach((commit, index) => {
    const clone = commitTemplate.content.cloneNode(true) as DocumentFragment;
    const shaEl = clone.querySelector(".sha");
    const linkEl = clone.querySelector(".link") as HTMLAnchorElement | null;
    const messageEl = clone.querySelector(".message");
    const authorEl = clone.querySelector(".author");
    const dateEl = clone.querySelector(".date");

    if (shaEl) {
      shaEl.textContent = `${index + 1}. ${commit.sha.slice(0, 7)}`;
    }

    if (linkEl) {
      linkEl.href = commit.url;
      linkEl.textContent = "Abrir no GitHub";
    }

    if (messageEl) {
      messageEl.textContent = commit.message.split("\n")[0] || "Mensagem vazia";
    }

    if (authorEl) {
      authorEl.textContent = commit.author?.name ? `Autor: ${commit.author.name}` : "Autor desconhecido";
    }

    if (dateEl) {
      dateEl.textContent = `Data: ${formatDate(commit.author?.date ?? null)}`;
    }

    resultsEl.appendChild(clone);
  });
}

const client = new McpWebSocketClient();
client.onClose(() => {
  setStatus("Conexão MCP finalizada. Envie o formulário novamente para reconectar.", "info");
});

function parseLimit(value: FormDataEntryValue | null): number | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = form.querySelector("button[type=submit]") as HTMLButtonElement | null;

  const formData = new FormData(form);
  const owner = formData.get("owner");
  const repo = formData.get("repo");
  const branch = formData.get("branch");
  const limit = parseLimit(formData.get("limit"));

  const args: Record<string, unknown> = {};
  if (typeof owner === "string" && owner.trim()) args.owner = owner.trim();
  if (typeof repo === "string" && repo.trim()) args.repo = repo.trim();
  if (typeof branch === "string" && branch.trim()) args.branch = branch.trim();
  if (typeof limit === "number") args.limit = limit;

  clearResults();
  setStatus("Conectando ao MCP e buscando commits...", "info");
  if (submitButton) submitButton.disabled = true;

  try {
    await client.connect();
    const response = await client.callTool("github.get_latest_commits", args);

    if (response.isError) {
      const errorText = response.content.find((item) => item.type === "text") as ToolTextContent | undefined;
      const message = errorText?.text ?? "Falha ao executar ferramenta";
      throw new Error(message);
    }

    const jsonContent = response.content.find((item) => item.type === "json") as ToolJsonContent | undefined;
    if (!jsonContent || !isCommitResultPayload(jsonContent.json)) {
      throw new Error("Resposta MCP inválida. Conteúdo JSON ausente.");
    }

    const { commits, owner: resolvedOwner, repo: resolvedRepo, branch: resolvedBranch } = jsonContent.json;
    renderCommits(commits);

    const context = resolvedBranch ? `${resolvedOwner}/${resolvedRepo} (${resolvedBranch})` : `${resolvedOwner}/${resolvedRepo}`;
    setStatus(`Mostrando ${commits.length} commits recentes de ${context}.`, "success");
  } catch (error) {
    console.error(error);
    const message = error instanceof Error ? error.message : "Erro desconhecido";
    setStatus(`Erro: ${message}`, "error");
  } finally {
    if (submitButton) submitButton.disabled = false;
  }
});
