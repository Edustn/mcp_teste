import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CommitInput } from "../services/githubCommits.js";
import { CommitFetcherError, commitInputShape, fetchLatestCommits } from "../services/githubCommits.js";

function formatCommitList(result: Awaited<ReturnType<typeof fetchLatestCommits>>): string {
  return result.commits
    .map((commit, index) => {
      const header = `${index + 1}. ${commit.sha.slice(0, 7)} — ${commit.author.name}`;
      const message = commit.message.split("\n")[0] ?? "";
      return `${header}\n   ${message}\n   ${commit.url}`;
    })
    .join("\n\n");
}

export function createGitHubCommitServer(): McpServer {
  const server = new McpServer({
    name: "github-commits",
    title: "GitHub Commits",
    version: "0.1.0"
  });

  server.registerTool(
    "github.get_latest_commits",
    {
      title: "Commits recentes do GitHub",
      description:
        "Retorna os commits mais recentes de um repositório GitHub. Requer token pessoal com permissão de leitura.",
      inputSchema: commitInputShape
    },
    async (input: CommitInput, extra) => {
      try {
        const result = await fetchLatestCommits(input, { logger: extra.logger });

        return {
          content: [
            {
              type: "text" as const,
              text: formatCommitList(result)
            },
            {
              type: "json" as const,
              json: result
            }
          ]
        };
      } catch (error) {
        if (error instanceof CommitFetcherError) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: error.message
              }
            ]
          };
        }

        extra.logger?.error?.("Erro inesperado ao buscar commits", error);
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Erro inesperado ao buscar commits. Verifique os logs do servidor."
            }
          ]
        };
      }
    }
  );

  return server;
}
