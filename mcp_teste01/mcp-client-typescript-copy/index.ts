import { Anthropic } from "@anthropic-ai/sdk";
import type {
    MessageParam,
    Tool,
    ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages/messages.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import readline from "readline/promises";
import dotenv from "dotenv";
import { pathToFileURL } from "url";

dotenv.config();

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
if (!ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set");
}

const DEFAULT_MODEL = "claude-3-7-sonnet-20250219";

type MCPClientInstance = InstanceType<typeof Client>;
type CallToolResult = Awaited<ReturnType<MCPClientInstance["callTool"]>>;

const formatError = (error: unknown) => {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === "string") {
        return error;
    }
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
};

export class MCPClient {
    private readonly clientInfo: Implementation = {
        name: "mcp-client-cli",
        version: "1.0.0",
    };
    private readonly anthropic: Anthropic;
    private readonly model: string;
    private mcp: Client;
    private transport: StdioClientTransport | null = null;
    private tools: Tool[] = [];

    constructor(model?: string) {
        this.anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
        this.model = model ?? process.env.ANTHROPIC_MODEL ?? DEFAULT_MODEL;
        this.mcp = new Client(this.clientInfo);
    }

    async connectToServer(serverScriptPath: string) {
        if (this.transport) {
            await this.transport.close().catch(() => undefined);
            this.transport = null;
        }

        const isJs = serverScriptPath.endsWith(".js");
        const isPy = serverScriptPath.endsWith(".py");
        if (!isJs && !isPy) {
            throw new Error("Server script must be a .js or .py file");
        }

        const command = isPy
            ? process.platform === "win32"
                ? "python"
                : "python3"
            : process.execPath;

        const transport = new StdioClientTransport({
            command,
            args: [serverScriptPath],
        });

        try {
            await this.mcp.connect(transport);
            this.transport = transport;

            const toolsResult = await this.mcp.listTools();
            this.tools = toolsResult.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.inputSchema,
            }));
            console.log(
                "Connected to server with tools:",
                this.tools.map(({ name }) => name).join(", "),
            );
        } catch (error) {
            await transport.close().catch(() => undefined);
            console.error("Failed to connect to MCP server:", this.stringifyError(error));
            throw error;
        }
    }

    async processQuery(query: string) {
        if (!this.transport) {
            throw new Error("Client not connected. Call connectToServer first.");
        }

        const messages: MessageParam[] = [
            {
                role: "user",
                content: query,
            },
        ];

        const toolLogs: string[] = [];

        while (true) {
            let response: Awaited<ReturnType<typeof this.anthropic.messages.create>>;
            try {
                response = await this.anthropic.messages.create({
                    model: this.model,
                    max_tokens: 1000,
                    messages,
                    tools: this.tools,
                });
            } catch (error) {
                console.error("Error calling Anthropic:", this.stringifyError(error));
                throw error;
            }

            messages.push({
                role: "assistant",
                content: response.content,
            });

            const toolUses = response.content.filter(
                (block): block is Extract<typeof response.content[number], { type: "tool_use" }> =>
                    block.type === "tool_use",
            );

            if (toolUses.length === 0) {
                const finalText = response.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text.trim())
                    .filter(Boolean)
                    .join("\n\n");

                const output = [...toolLogs, finalText].filter(Boolean).join("\n\n");
                return output || "(No response from model)";
            }

            for (const toolUse of toolUses) {
                const args = this.normalizeToolArguments(toolUse.input);
                let result: CallToolResult;

                try {
                    result = await this.mcp.callTool({
                        name: toolUse.name,
                        arguments: args,
                    });
                } catch (error) {
                    const message = `Tool ${toolUse.name} failed: ${this.stringifyError(error)}`;
                    toolLogs.push(message);
                    messages.push({
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: toolUse.id,
                                content: message,
                                is_error: true,
                            } satisfies ToolResultBlockParam,
                        ],
                    });
                    continue;
                }

                const formattedResult = this.formatToolResult(result.content);
                toolLogs.push(`Tool ${toolUse.name} output:\n${formattedResult || "(empty response)"}`);

                messages.push({
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: toolUse.id,
                            content: formattedResult || undefined,
                        } satisfies ToolResultBlockParam,
                    ],
                });
            }
        }
    }

    async chatLoop() {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });

        console.log("\nMCP Client Started!");
        console.log("Type your queries or 'quit' to exit.");

        try {
            while (true) {
                const message = await rl.question("\nQuery: ");
                const trimmed = message.trim();
                if (!trimmed) {
                    console.log("Please enter a query.");
                    continue;
                }
                if (trimmed.toLowerCase() === "quit") {
                    break;
                }
                try {
                    const response = await this.processQuery(trimmed);
                    console.log(`\n${response}`);
                } catch (error) {
                    console.error("Failed to process query:", this.stringifyError(error));
                }
            }
        } finally {
            rl.close();
        }
    }

    async cleanup() {
        if (this.transport) {
            await this.transport.close().catch(() => undefined);
            this.transport = null;
        }
        await this.mcp.close().catch(() => undefined);
    }

    private normalizeToolArguments(input: unknown) {
        if (input === null || typeof input === "undefined") {
            return {};
        }
        if (typeof input === "object") {
            return input as Record<string, unknown>;
        }
        return { value: input };
    }

    private formatToolResult(content: CallToolResult["content"]) {
        if (!Array.isArray(content) || content.length === 0) {
            return "";
        }

        return content
            .map((item) => this.formatToolContentItem(item))
            .filter(Boolean)
            .join("\n");
    }

    private formatToolContentItem(item: unknown): string {
        if (!item || typeof item !== "object") {
            return this.stringifyUnknown(item);
        }

        const typed = item as { type?: unknown } & Record<string, unknown>;
        const type = typeof typed.type === "string" ? typed.type : undefined;

        switch (type) {
            case "text":
                return typeof typed.text === "string" ? typed.text : this.stringifyUnknown(typed.text);
            case "resource":
                if (typed.resource && typeof typed.resource === "object" && "uri" in typed.resource) {
                    const uri = (typed.resource as Record<string, unknown>).uri;
                    return `Resource: ${typeof uri === "string" ? uri : "(missing uri)"}`;
                }
                return JSON.stringify(item, null, 2);
            case "resource_link":
                if (typeof typed.uri === "string") {
                    const name = typeof typed.name === "string" ? typed.name : undefined;
                    return `Resource link: ${name ?? typed.uri} -> ${typed.uri}`;
                }
                return JSON.stringify(item, null, 2);
            case "image":
                return this.describeBinaryContent("Image", typed);
            case "audio":
                return this.describeBinaryContent("Audio", typed);
            case "tool_result":
                return `Nested tool result: ${JSON.stringify(item, null, 2)}`;
            default:
                return JSON.stringify(item, null, 2);
        }
    }

    private describeBinaryContent(label: string, item: Record<string, unknown>): string {
        const mimeType = typeof item.mimeType === "string" ? item.mimeType : "unknown";
        const data = typeof item.data === "string" ? item.data : "";
        return `${label} (${mimeType}) [${data.length} bytes base64]`;
    }

    private stringifyUnknown(value: unknown): string {
        if (value === undefined) {
            return "";
        }
        if (typeof value === "string") {
            return value;
        }
        if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
            return String(value);
        }
        try {
            return JSON.stringify(value, null, 2);
        } catch {
            return String(value);
        }
    }

    private stringifyError(error: unknown) {
        if (error instanceof Error) {
            return error.message;
        }
        if (typeof error === "string") {
            return error;
        }
        try {
            return JSON.stringify(error);
        } catch {
            return String(error);
        }
    }
}

async function main() {
    if (process.argv.length < 3) {
        console.log("Usage: node index.js <path_to_server_script>");
        return;
    }
    const mcpClient = new MCPClient();
    try {
        await mcpClient.connectToServer(process.argv[2]);
        await mcpClient.chatLoop();
    } catch (error) {
        console.error("Fatal error:", formatError(error));
        process.exitCode = 1;
    } finally {
        await mcpClient.cleanup().catch(() => undefined);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error("Unhandled error:", formatError(error));
        process.exitCode = 1;
    });
}
