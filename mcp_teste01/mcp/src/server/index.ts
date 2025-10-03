import { config as configDotenv } from "dotenv";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createGitHubCommitServer } from "./createServer.js";

configDotenv();

const server = createGitHubCommitServer();
const transport = new StdioServerTransport();

try {
  await server.connect(transport);
} catch (error) {
  console.error("Falha ao iniciar o servidor MCP:", error);
  process.exit(1);
}
