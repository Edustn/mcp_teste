import { z } from "zod";

export type CommitErrorCode =
  | "MISSING_OWNER_REPO"
  | "MISSING_TOKEN"
  | "GITHUB_API_ERROR";

export class CommitFetcherError extends Error {
  readonly code: CommitErrorCode;
  readonly status?: number;
  readonly detail?: string;

  constructor(message: string, code: CommitErrorCode, status?: number, detail?: string) {
    super(message);
    this.name = "CommitFetcherError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export const commitInputShape = {
  owner: z
    .string()
    .min(1, "owner não pode ser vazio")
    .describe("Login do usuário ou organização do repositório")
    .optional(),
  repo: z
    .string()
    .min(1, "repo não pode ser vazio")
    .describe("Nome do repositório")
    .optional(),
  branch: z
    .string()
    .min(1, "branch não pode ser vazio")
    .describe("Nome da branch. Padrão: branch padrão do repositório")
    .optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(3)
    .describe("Quantidade de commits a serem retornados (1-20)")
    .optional(),
  token: z
    .string()
    .min(1)
    .describe("Token pessoal do GitHub. Quando omitido, usa GITHUB_TOKEN do ambiente")
    .optional()
} satisfies z.ZodRawShape;

export const CommitInputSchema = z.object(commitInputShape);

export type CommitInput = z.infer<typeof CommitInputSchema>;

export interface CommitAuthor {
  name: string;
  email: string | null;
  date: string | null;
}

export interface CommitInfo {
  sha: string;
  message: string;
  url: string;
  author: CommitAuthor;
}

export interface FetchLatestCommitsResult {
  owner: string;
  repo: string;
  branch: string | null;
  limit: number;
  commits: CommitInfo[];
}

export interface FetchLatestCommitsParams extends Omit<CommitInput, "token"> {
  token?: string;
}

export interface FetchLatestCommitsOptions {
  logger?: {
    error?: (message: string, error?: unknown) => void;
  };
}

const DEFAULT_LIMIT = 3;

function getDefaultOwner(): string | undefined {
  return process.env.GITHUB_DEFAULT_OWNER || undefined;
}

function getDefaultRepo(): string | undefined {
  return process.env.GITHUB_DEFAULT_REPO || undefined;
}

function getDefaultToken(explicitToken?: string): string | undefined {
  return explicitToken || process.env.GITHUB_TOKEN || undefined;
}

export async function fetchLatestCommits(
  { owner, repo, branch, limit, token: explicitToken }: FetchLatestCommitsParams = {},
  { logger }: FetchLatestCommitsOptions = {}
): Promise<FetchLatestCommitsResult> {
  const resolvedOwner = owner ?? getDefaultOwner();
  const resolvedRepo = repo ?? getDefaultRepo();
  const resolvedLimit = limit ?? DEFAULT_LIMIT;

  if (!resolvedOwner || !resolvedRepo) {
    throw new CommitFetcherError(
      "Informe os campos 'owner' e 'repo' ou configure GITHUB_DEFAULT_OWNER/GITHUB_DEFAULT_REPO.",
      "MISSING_OWNER_REPO"
    );
  }

  const token = getDefaultToken(explicitToken);
  if (!token) {
    throw new CommitFetcherError(
      "Variável de ambiente GITHUB_TOKEN ausente. Defina-a antes de usar a ferramenta.",
      "MISSING_TOKEN"
    );
  }

  const url = new URL(`https://api.github.com/repos/${resolvedOwner}/${resolvedRepo}/commits`);
  url.searchParams.set("per_page", String(resolvedLimit));
  if (branch) {
    url.searchParams.set("sha", branch);
  }

  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "github-mcp/0.1.0"
    }
  });

  if (!response.ok) {
    const maxErrorDetail = 500;
    const errorDetail = (await response.text()).slice(0, maxErrorDetail);
    logger?.error?.(`GitHub API error ${response.status}: ${errorDetail}`);
    throw new CommitFetcherError(
      `Falha ao consultar commits: ${response.status} ${response.statusText}`,
      "GITHUB_API_ERROR",
      response.status,
      errorDetail
    );
  }

  const commitsPayload = (await response.json()) as Array<{
    sha: string;
    html_url: string;
    commit?: {
      message?: string;
      author?: {
        name?: string;
        email?: string;
        date?: string;
      };
    };
    author?: {
      login?: string;
    } | null;
  }>;

  const commits: CommitInfo[] = commitsPayload.slice(0, resolvedLimit).map((entry) => ({
    sha: entry.sha,
    message: entry.commit?.message ?? "",
    url: entry.html_url,
    author: {
      name: entry.commit?.author?.name ?? entry.author?.login ?? "desconhecido",
      email: entry.commit?.author?.email ?? null,
      date: entry.commit?.author?.date ?? null
    }
  }));

  return {
    owner: resolvedOwner,
    repo: resolvedRepo,
    branch: branch ?? null,
    limit: resolvedLimit,
    commits
  };
}
