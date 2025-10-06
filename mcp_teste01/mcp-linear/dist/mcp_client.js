import { Anthropic } from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import readline from "readline/promises";
import dotenv from "dotenv";
import { pathToFileURL } from "url";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
dotenv.config();
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
if (!ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set");
}
const DEFAULT_MODEL = "claude-3-7-sonnet-20250219";
const LINEAR_HTTP_URL = process.env.LINEAR_MCP_HTTP_URL ?? "https://mcp.linear.app/mcp";
const LINEAR_SSE_URL = process.env.LINEAR_MCP_SSE_URL ?? "https://mcp.linear.app/sse";
const DEFAULT_CLIENT_NAME = process.env.LINEAR_MCP_CLIENT_NAME ?? "Linear MCP Client";
const DEFAULT_SCOPE = process.env.LINEAR_MCP_SCOPE ?? "mcp:tools";
const DEFAULT_CALLBACK_HOST = process.env.LINEAR_MCP_CALLBACK_HOST ?? "127.0.0.1";
const DEFAULT_CALLBACK_PORT = Number.parseInt(process.env.LINEAR_MCP_CALLBACK_PORT ?? "8735", 10);
const DEFAULT_CALLBACK_PATH = process.env.LINEAR_MCP_CALLBACK_PATH ?? "/linear/callback";
const DEFAULT_STORE_PATH = process.env.LINEAR_MCP_STORE_PATH ??
    path.join(os.homedir(), ".linear-mcp", "credentials.json");
const SHOULD_AUTO_OPEN_BROWSER = process.env.LINEAR_MCP_OPEN_BROWSER !== "false";
class LinearCredentialStore {
    filePath;
    data = null;
    loaded = false;
    constructor(filePath) {
        this.filePath = filePath;
    }
    async get() {
        if (!this.loaded) {
            await this.loadFromDisk();
        }
        return this.data ? { ...this.data } : {};
    }
    async set(data) {
        this.data = { ...data };
        this.loaded = true;
        await this.persist();
    }
    async update(mutator) {
        const current = await this.get();
        const next = mutator({ ...current }) ?? current;
        this.data = { ...next };
        this.loaded = true;
        await this.persist();
    }
    async deleteFile() {
        this.data = {};
        this.loaded = true;
        try {
            await fs.rm(this.filePath);
        }
        catch (error) {
            if (!(error instanceof Error) ||
                !("code" in error) ||
                error.code !== "ENOENT") {
                throw error;
            }
        }
    }
    async loadFromDisk() {
        try {
            const raw = await fs.readFile(this.filePath, "utf8");
            this.data = JSON.parse(raw);
        }
        catch (error) {
            if (error instanceof Error &&
                "code" in error &&
                error.code === "ENOENT") {
                this.data = {};
            }
            else {
                throw error;
            }
        }
        finally {
            this.loaded = true;
        }
    }
    async persist() {
        const dir = path.dirname(this.filePath);
        await fs.mkdir(dir, { recursive: true });
        const serialized = JSON.stringify(this.data ?? {}, null, 2);
        await fs.writeFile(this.filePath, serialized, { mode: 0o600 });
    }
}
class LinearOAuthProvider {
    redirectUrlValue;
    metadata;
    store;
    autoOpenBrowser;
    codeVerifierValue;
    expectedState;
    server;
    authorizationPromise;
    resolveAuthorization;
    rejectAuthorization;
    constructor(options = {}) {
        const callbackHost = options.callbackHost ?? DEFAULT_CALLBACK_HOST;
        const callbackPort = options.callbackPort ?? DEFAULT_CALLBACK_PORT;
        const callbackPath = options.callbackPath ?? DEFAULT_CALLBACK_PATH;
        this.redirectUrlValue = new URL(`http://${callbackHost}:${callbackPort}${callbackPath.startsWith("/") ? "" : "/"}${callbackPath}`);
        this.metadata = {
            client_name: options.clientName ?? DEFAULT_CLIENT_NAME,
            redirect_uris: [this.redirectUrlValue.toString()],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "client_secret_post",
            scope: options.scope ?? DEFAULT_SCOPE,
        };
        const storagePath = options.storagePath ?? DEFAULT_STORE_PATH;
        this.store = new LinearCredentialStore(storagePath);
        this.autoOpenBrowser = options.autoOpenBrowser ?? SHOULD_AUTO_OPEN_BROWSER;
    }
    get redirectUrl() {
        return this.redirectUrlValue;
    }
    get clientMetadata() {
        return this.metadata;
    }
    async clientInformation() {
        const stored = await this.store.get();
        return stored.clientInformation;
    }
    async saveClientInformation(clientInformation) {
        await this.store.update((current) => ({
            ...current,
            clientInformation,
        }));
    }
    async tokens() {
        const stored = await this.store.get();
        return stored.tokens;
    }
    async saveTokens(tokens) {
        await this.store.update((current) => ({
            ...current,
            tokens,
        }));
    }
    async invalidateCredentials(scope) {
        if (scope === "verifier") {
            this.codeVerifierValue = undefined;
            return;
        }
        if (scope === "all") {
            await this.store.deleteFile();
            this.codeVerifierValue = undefined;
            return;
        }
        if (scope === "client") {
            await this.store.update((current) => {
                const next = { ...current };
                delete next.clientInformation;
                delete next.tokens;
                return next;
            });
            return;
        }
        if (scope === "tokens") {
            await this.store.update((current) => {
                const next = { ...current };
                delete next.tokens;
                return next;
            });
        }
    }
    saveCodeVerifier(codeVerifier) {
        this.codeVerifierValue = codeVerifier;
    }
    async codeVerifier() {
        if (!this.codeVerifierValue) {
            throw new Error("No PKCE code verifier available");
        }
        const value = this.codeVerifierValue;
        this.codeVerifierValue = undefined;
        return value;
    }
    async redirectToAuthorization(authorizationUrl) {
        await this.ensureCallbackServer();
        this.authorizationPromise ??= new Promise((resolve, reject) => {
            this.resolveAuthorization = resolve;
            this.rejectAuthorization = reject;
        });
        const url = authorizationUrl.toString();
        console.log("\nAuthorize access to Linear:");
        console.log(`  ${url}`);
        if (this.autoOpenBrowser) {
            try {
                openUrlInBrowser(url);
                console.log("(Opened browser automatically. If nothing happens, copy the URL above.)");
            }
            catch (error) {
                console.warn(`Unable to open browser automatically: ${formatError(error)}\nPlease open the URL above manually.`);
            }
        }
        else {
            console.log("Open the URL above in your browser to continue.");
        }
    }
    state() {
        const state = randomBytes(16).toString("hex");
        this.expectedState = state;
        return state;
    }
    async waitForAuthorizationCode() {
        if (!this.authorizationPromise) {
            throw new Error("Authorization flow not initiated");
        }
        return await this.authorizationPromise;
    }
    async close() {
        await this.shutdownServer();
    }
    async ensureCallbackServer() {
        if (this.server) {
            return;
        }
        this.server = createServer((req, res) => {
            if (!req.url) {
                res.writeHead(400, { "Content-Type": "text/plain" });
                res.end("Invalid request");
                return;
            }
            const incomingUrl = new URL(req.url, this.redirectUrlValue);
            if (incomingUrl.pathname !== this.redirectUrlValue.pathname) {
                res.writeHead(404, { "Content-Type": "text/plain" });
                res.end("Not found");
                return;
            }
            const error = incomingUrl.searchParams.get("error");
            const errorDescription = incomingUrl.searchParams.get("error_description") ?? error;
            const code = incomingUrl.searchParams.get("code");
            const state = incomingUrl.searchParams.get("state");
            if (this.expectedState && state !== this.expectedState) {
                const message = "State mismatch while completing OAuth flow.";
                res.writeHead(400, { "Content-Type": "text/plain" });
                res.end(message);
                this.rejectAuthorization?.(new Error(message));
                void this.teardownAuthorization();
                return;
            }
            if (error || !code) {
                const message = errorDescription ?? "Authorization failed.";
                res.writeHead(400, { "Content-Type": "text/plain" });
                res.end(`Authorization failed: ${message}`);
                this.rejectAuthorization?.(new Error(message));
                void this.teardownAuthorization();
                return;
            }
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end("<html><body><h1>Authorization complete</h1><p>You can return to the client.</p><script>setTimeout(() => window.close(), 1500);</script></body></html>");
            this.resolveAuthorization?.(code);
            void this.teardownAuthorization();
        });
        await new Promise((resolve, reject) => {
            this.server?.listen(Number(this.redirectUrlValue.port), this.redirectUrlValue.hostname, () => resolve());
            this.server?.on("error", (error) => reject(error));
        }).catch(async (error) => {
            await this.shutdownServer();
            throw new Error(`Failed to start OAuth callback server on ${this.redirectUrlValue.toString()}: ${formatError(error)}`);
        });
    }
    async teardownAuthorization() {
        this.authorizationPromise = undefined;
        this.resolveAuthorization = undefined;
        this.rejectAuthorization = undefined;
        this.expectedState = undefined;
        await this.shutdownServer();
    }
    async shutdownServer() {
        if (!this.server) {
            return;
        }
        await new Promise((resolve) => {
            this.server?.close(() => resolve());
        });
        this.server = undefined;
    }
}
const formatError = (error) => {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === "string") {
        return error;
    }
    try {
        return JSON.stringify(error);
    }
    catch {
        return String(error);
    }
};
const openUrlInBrowser = (url) => {
    const platform = process.platform;
    let command;
    let args;
    if (platform === "darwin") {
        command = "open";
        args = [url];
    }
    else if (platform === "win32") {
        command = "cmd";
        args = ["/c", "start", "", url];
    }
    else {
        command = "xdg-open";
        args = [url];
    }
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.unref();
};
export class MCPClient {
    clientInfo = {
        name: "linear-mcp-client",
        version: "1.0.0",
    };
    anthropic;
    model;
    mcp;
    transport = null;
    authProvider = null;
    tools = [];
    constructor(model) {
        this.anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
        this.model = model ?? process.env.ANTHROPIC_MODEL ?? DEFAULT_MODEL;
        this.mcp = new Client(this.clientInfo);
    }
    async connectToServer(options = {}) {
        const transportKind = options.transport ?? "http";
        const serverUrl = options.serverUrl ??
            (transportKind === "sse" ? LINEAR_SSE_URL : LINEAR_HTTP_URL);
        const authProvider = new LinearOAuthProvider({
            autoOpenBrowser: options.autoOpenBrowser,
            scope: options.scope,
            callbackHost: options.callbackHost,
            callbackPort: options.callbackPort,
            callbackPath: options.callbackPath,
            storagePath: options.storagePath,
            clientName: options.clientName,
        });
        this.authProvider = authProvider;
        const transport = transportKind === "sse"
            ? new SSEClientTransport(new URL(serverUrl), { authProvider })
            : new StreamableHTTPClientTransport(new URL(serverUrl), {
                authProvider,
                sessionId: options.sessionId,
            });
        this.transport = transport;
        await this.connectWithRetries();
        const toolsResult = await this.withAuthRetry(async () => {
            const result = await this.mcp.listTools();
            return result.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.inputSchema,
            }));
        });
        this.tools = toolsResult;
        console.log("Connected to Linear MCP with tools:", this.tools.map(({ name }) => name).join(", "));
    }
    async processQuery(query) {
        if (!this.transport) {
            throw new Error("Client not connected. Call connectToServer first.");
        }
        const messages = [
            {
                role: "user",
                content: query,
            },
        ];
        const toolLogs = [];
        while (true) {
            let response;
            try {
                response = await this.anthropic.messages.create({
                    model: this.model,
                    max_tokens: 1000,
                    messages,
                    tools: this.tools,
                });
            }
            catch (error) {
                console.error("Error calling Anthropic:", formatError(error));
                throw error;
            }
            messages.push({
                role: "assistant",
                content: response.content,
            });
            const toolUses = response.content.filter((block) => block.type === "tool_use");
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
                let result;
                try {
                    result = await this.withAuthRetry(() => this.mcp.callTool({
                        name: toolUse.name,
                        arguments: args,
                    }));
                }
                catch (error) {
                    const message = `Tool ${toolUse.name} failed: ${formatError(error)}`;
                    toolLogs.push(message);
                    messages.push({
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: toolUse.id,
                                content: message,
                                is_error: true,
                            },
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
                        },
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
        console.log("\nLinear MCP Client Started!");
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
                }
                catch (error) {
                    console.error("Failed to process query:", formatError(error));
                }
            }
        }
        finally {
            rl.close();
        }
    }
    async cleanup() {
        if (this.transport) {
            await this.transport.close().catch(() => undefined);
            this.transport = null;
        }
        if (this.authProvider) {
            await this.authProvider.close().catch(() => undefined);
            this.authProvider = null;
        }
        await this.mcp.close().catch(() => undefined);
    }
    normalizeToolArguments(input) {
        if (input === null || typeof input === "undefined") {
            return {};
        }
        if (typeof input === "object") {
            return input;
        }
        return { value: input };
    }
    formatToolResult(content) {
        if (!Array.isArray(content) || content.length === 0) {
            return "";
        }
        return content
            .map((item) => this.formatToolContentItem(item))
            .filter(Boolean)
            .join("\n");
    }
    formatToolContentItem(item) {
        if (!item || typeof item !== "object") {
            return this.stringifyUnknown(item);
        }
        const typed = item;
        const type = typeof typed.type === "string" ? typed.type : undefined;
        switch (type) {
            case "text":
                return typeof typed.text === "string" ? typed.text : this.stringifyUnknown(typed.text);
            case "resource":
                if (typed.resource && typeof typed.resource === "object" && "uri" in typed.resource) {
                    const uri = typed.resource.uri;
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
    describeBinaryContent(label, item) {
        const mimeType = typeof item.mimeType === "string" ? item.mimeType : "unknown";
        const data = typeof item.data === "string" ? item.data : "";
        return `${label} (${mimeType}) [${data.length} bytes base64]`;
    }
    stringifyUnknown(value) {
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
        }
        catch {
            return String(value);
        }
    }
    async connectWithRetries() {
        if (!this.transport) {
            throw new Error("Transport not configured");
        }
        await this.withAuthRetry(async () => {
            await this.mcp.connect(this.transport);
        });
    }
    async withAuthRetry(operation) {
        let attempt = 0;
        const maxAttempts = 3;
        while (true) {
            try {
                return await operation();
            }
            catch (error) {
                if (error instanceof UnauthorizedError) {
                    attempt += 1;
                    if (attempt > maxAttempts) {
                        throw error;
                    }
                    await this.handleUnauthorized();
                    continue;
                }
                throw error;
            }
        }
    }
    async handleUnauthorized() {
        if (!this.transport || !this.authProvider) {
            throw new Error("Cannot reauthorize without transport and auth provider");
        }
        console.log("\nAuthorization required. Waiting for Linear OAuth callback...");
        const code = await this.authProvider.waitForAuthorizationCode();
        await this.transport.finishAuth(code);
        console.log("Authorization complete, retrying request.");
    }
}
async function main() {
    const args = process.argv.slice(2);
    const options = {};
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        switch (arg) {
            case "--transport":
                options.transport = args[i + 1] ?? "http";
                i += 1;
                break;
            case "--sse":
                options.transport = "sse";
                break;
            case "--http":
                options.transport = "http";
                break;
            case "--session":
                options.sessionId = args[i + 1];
                i += 1;
                break;
            case "--scope":
                options.scope = args[i + 1];
                i += 1;
                break;
            case "--no-browser":
                options.autoOpenBrowser = false;
                break;
            case "--callback-port":
                options.callbackPort = Number.parseInt(args[i + 1] ?? "", 10);
                i += 1;
                break;
            case "--callback-host":
                options.callbackHost = args[i + 1];
                i += 1;
                break;
            case "--callback-path":
                options.callbackPath = args[i + 1];
                i += 1;
                break;
            case "--store":
                options.storagePath = args[i + 1];
                i += 1;
                break;
            case "--client-name":
                options.clientName = args[i + 1];
                i += 1;
                break;
            case "--server":
                options.serverUrl = args[i + 1];
                i += 1;
                break;
            default:
                console.warn(`Unknown argument: ${arg}`);
        }
    }
    const mcpClient = new MCPClient();
    try {
        await mcpClient.connectToServer(options);
        await mcpClient.chatLoop();
    }
    catch (error) {
        console.error("Fatal error:", formatError(error));
        process.exitCode = 1;
    }
    finally {
        await mcpClient.cleanup().catch(() => undefined);
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error("Unhandled error:", formatError(error));
        process.exitCode = 1;
    });
}
//# sourceMappingURL=mcp_client.js.map