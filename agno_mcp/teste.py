import atexit
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx
from dotenv import load_dotenv

from agno.agent import Agent
from agno.memory import MemoryManager
from agno.models.openai import OpenAIChat
from agno.tools.duckduckgo import DuckDuckGoTools
from agno.tools.function import Function

# Carrega variáveis de ambiente (AGNO_API_KEY, AGNO_API_BASE_URL, etc.) do arquivo .env local.
load_dotenv(Path(__file__).resolve().with_name(".env"))

MCP_DEFAULT_PROTOCOL_VERSION = os.getenv("MCP_PROTOCOL_VERSION", "2025-06-18")
MCP_DEFAULT_CLIENT_NAME = os.getenv("MCP_CLIENT_NAME", "mcp-180-seguros-client")
MCP_DEFAULT_CLIENT_VERSION = os.getenv("MCP_CLIENT_VERSION", "1.0.0")
MCP_DEFAULT_URL = os.getenv("MCP_URL") or os.getenv("MCP_BASE_URL") or "https://sagas-mcp.staging.180s.com.br/"


class MCPHttpClient:
    def __init__(self, base_url: str, token: str, protocol_version: Optional[str] = None):
        self.base_url = base_url.rstrip("/") + "/"
        self.token = token
        self.protocol_version = protocol_version
        self.session_id: Optional[str] = None
        self.server_info: Optional[Dict[str, Any]] = None
        self.capabilities: Dict[str, Any] = {}
        self.server_instructions: Optional[str] = None
        self._http = httpx.Client(timeout=30.0, follow_redirects=True)
        self._message_counter = 0

    def close(self) -> None:
        self._http.close()

    def _next_id(self) -> str:
        self._message_counter += 1
        return str(self._message_counter)

    def _headers(self) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self.session_id:
            headers["mcp-session-id"] = self.session_id
        if self.protocol_version:
            headers["mcp-protocol-version"] = self.protocol_version
        return headers

    def _parse_event_stream(self, payload: str) -> List[Dict[str, Any]]:
        messages: List[Dict[str, Any]] = []
        for block in payload.strip().split("\n\n"):
            data_lines = []
            for line in block.splitlines():
                if line.startswith("data:"):
                    data_lines.append(line[5:].strip())
            if not data_lines:
                continue
            data = "".join(data_lines)
            if not data:
                continue
            try:
                parsed = json.loads(data)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict):
                messages.append(parsed)
        return messages

    def _send(self, message: Dict[str, Any], *, expect_response: bool = True) -> Optional[Dict[str, Any]]:
        response = self._http.post(self.base_url, headers=self._headers(), json=message)
        self.session_id = response.headers.get("mcp-session-id") or self.session_id
        response.raise_for_status()

        if not expect_response or response.status_code == 202:
            return None

        content_type = response.headers.get("content-type", "")

        if "application/json" in content_type:
            payload = response.json()
            if isinstance(payload, list):
                expected_id = message.get("id")
                for item in payload:
                    if isinstance(item, dict) and item.get("id") == expected_id:
                        payload = item
                        break
                else:
                    payload = payload[-1] if payload else {}
            return payload

        if "text/event-stream" in content_type:
            events = self._parse_event_stream(response.text)
            expected_id = message.get("id")
            if expected_id is not None:
                for event in events:
                    if event.get("id") == expected_id:
                        return event
            return events[-1] if events else None

        raise RuntimeError(f"Resposta MCP com content-type inesperado: {content_type or 'desconhecido'}")

    def initialize(
        self,
        *,
        client_name: str = MCP_DEFAULT_CLIENT_NAME,
        client_version: str = MCP_DEFAULT_CLIENT_VERSION,
        protocol_version: str = MCP_DEFAULT_PROTOCOL_VERSION,
    ) -> Dict[str, Any]:
        payload = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "initialize",
            "params": {
                "protocolVersion": protocol_version,
                "capabilities": {},
                "clientInfo": {"name": client_name, "version": client_version},
            },
        }
        response = self._send(payload)
        if response is None:
            raise RuntimeError("Servidor MCP não retornou resposta para initialize.")

        if "error" in response:
            raise RuntimeError(f"Falha ao inicializar MCP: {response['error']}")

        result = response.get("result")
        if not isinstance(result, dict):
            raise RuntimeError(f"Resposta inesperada do MCP: {response}")

        self.protocol_version = result.get("protocolVersion", protocol_version)
        self.capabilities = result.get("capabilities", {})
        self.server_info = result.get("serverInfo")
        self.server_instructions = result.get("instructions")

        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"}, expect_response=False)
        return result

    def list_tools(self) -> List[Dict[str, Any]]:
        payload = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "tools/list",
            "params": {},
        }
        response = self._send(payload)
        if response is None:
            return []

        if "error" in response:
            raise RuntimeError(f"Erro ao listar tools MCP: {response['error']}")

        result = response.get("result", {})
        tools = result.get("tools", [])
        return tools if isinstance(tools, list) else []

    def call_tool(self, name: str, arguments: Optional[Dict[str, Any]] = None) -> str:
        params: Dict[str, Any] = {"name": name}
        if arguments:
            params["arguments"] = arguments

        payload = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "tools/call",
            "params": params,
        }
        response = self._send(payload)
        if response is None:
            raise RuntimeError(f"Sem resposta ao chamar tool MCP '{name}'.")

        if "error" in response:
            raise RuntimeError(f"Erro MCP ao chamar '{name}': {response['error']}")

        result = response.get("result", {})
        if result.get("isError"):
            message_lines = [f"Tool '{name}' sinalizou erro."]

            content = result.get("content")
            if isinstance(content, list):
                texts = [
                    block.get("text")
                    for block in content
                    if isinstance(block, dict)
                    and block.get("type") in {"text", "input_text"}
                    and isinstance(block.get("text"), str)
                ]
                if texts:
                    message_lines.append("Detalhes:")
                    message_lines.extend(f"- {line}" for line in texts)

            structured = result.get("structuredContent")
            if structured:
                message_lines.append("Structured content retornado:")
                message_lines.append(json.dumps(structured, ensure_ascii=False, indent=2))

            raise RuntimeError("\n".join(message_lines))

        structured = result.get("structuredContent")
        if structured is not None:
            return json.dumps(structured, ensure_ascii=False, indent=2)

        content = result.get("content") or []
        if not content:
            return "Tool executada com sucesso, sem conteúdo retornado."

        return self._format_content(content)

    @staticmethod
    def _format_content(content: Any) -> str:
        if isinstance(content, str):
            return content

        if isinstance(content, list):
            parts = []
            for item in content:
                if isinstance(item, str):
                    parts.append(item)
                elif isinstance(item, dict) and item.get("type") in {"text", "input_text"}:
                    text = item.get("text")
                    if isinstance(text, str):
                        parts.append(text)
                else:
                    parts.append(json.dumps(item, ensure_ascii=False))
            return "\n".join(filter(None, parts))

        if isinstance(content, dict) and "text" in content:
            text = content.get("text")
            if isinstance(text, str):
                return text

        return json.dumps(content, ensure_ascii=False)


ACTIVE_MCP_CLIENTS: List[MCPHttpClient] = []


@atexit.register
def _close_mcp_clients() -> None:
    while ACTIVE_MCP_CLIENTS:
        client = ACTIVE_MCP_CLIENTS.pop()
        try:
            client.close()
        except Exception:
            pass


def _build_model() -> OpenAIChat:
    api_key = os.getenv("AGNO_API_KEY") or os.getenv("OPENAI_API_KEY")
    if not api_key:
        raise RuntimeError(
            "Defina AGNO_API_KEY ou OPENAI_API_KEY no ambiente (por exemplo, em agno_mcp/.env) para executar o agente."
        )

    model_kwargs = {
        "id": os.getenv("AGNO_MODEL_ID", "o3-mini"),
        "api_key": api_key,
    }

    base_url = os.getenv("AGNO_API_BASE_URL")
    if base_url:
        model_kwargs["base_url"] = base_url

    organization = os.getenv("AGNO_ORG") or os.getenv("OPENAI_ORG_ID") or os.getenv("OPENAI_ORG")
    if organization:
        model_kwargs["organization"] = organization

    return OpenAIChat(**model_kwargs)


def _fetch_mcp_token() -> Optional[str]:
    token_url = os.getenv("MCP_TOKEN_URL") or os.getenv("TOKEN_URL")
    client_id = os.getenv("MCP_CLIENT_ID") or os.getenv("CLIENT_ID")
    client_secret = os.getenv("MCP_CLIENT_SECRET") or os.getenv("CLIENT_SECRET")

    if not token_url or not client_id or not client_secret:
        return None

    payload: Dict[str, Any] = {
        "client_id": client_id,
        "client_secret": client_secret,
        "grant_type": os.getenv("MCP_GRANT_TYPE", "client_credentials"),
    }

    audience = os.getenv("MCP_AUDIENCE")
    if audience:
        payload["audience"] = audience

    scope = os.getenv("MCP_SCOPE")
    if scope:
        payload["scope"] = scope

    try:
        response = httpx.post(token_url, json=payload, timeout=30.0)
        response.raise_for_status()
    except httpx.HTTPError as exc:
        print(f"[MCP] Falha ao obter token em {token_url}: {exc}")
        return None

    token = response.json().get("access_token")
    if not token:
        print("[MCP] Resposta de autenticação sem access_token.")
        return None
    return token


def _sanitize_tool_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "_", name).strip("_")
    if not cleaned:
        cleaned = "tool"
    sanitized = f"mcp_{cleaned}"
    return sanitized[:64]


def _build_function_for_tool(client: MCPHttpClient, tool: Dict[str, Any]) -> Function:
    tool_name = tool.get("name", "mcp_tool")
    description = tool.get("description") or "Ferramenta exposta via MCP."
    raw_schema = tool.get("inputSchema") or tool.get("input_schema") or {}
    schema: Dict[str, Any] = json.loads(json.dumps(raw_schema)) if raw_schema else {}

    if "type" not in schema:
        schema["type"] = "object"
    schema.setdefault("properties", {})
    schema.setdefault("required", [])

    def _call_tool(**kwargs: Any) -> str:
        return client.call_tool(tool_name, kwargs or None)

    return Function(
        name=_sanitize_tool_name(tool_name),
        description=description,
        parameters=schema,
        entrypoint=_call_tool,
        skip_entrypoint_processing=True,
    )


def _setup_mcp_tools() -> Tuple[List[Function], Optional[str], Dict[str, Any]]:
    token = _fetch_mcp_token()
    if not token:
        return [], None, {}

    base_url = MCP_DEFAULT_URL
    client = MCPHttpClient(
        base_url=base_url,
        token=token,
        protocol_version=os.getenv("MCP_PROTOCOL_VERSION"),
    )

    try:
        client.initialize()
        tools = client.list_tools()
    except Exception as exc:
        client.close()
        print(f"[MCP] Não foi possível inicializar o MCP: {exc}")
        return [], None, {}

    ACTIVE_MCP_CLIENTS.append(client)
    print(f"[MCP] Conectado ao servidor {base_url} – {len(tools)} ferramenta(s) disponível(is).")

    if not tools:
        info = "Conexão MCP estabelecida, mas nenhuma ferramenta foi retornada."
        return [], info, {"mcp_server": client.server_info}

    functions = [_build_function_for_tool(client, tool) for tool in tools]

    info_lines = [
        "Você está conectado ao MCP da 180 Seguros. Utilize as ferramentas MCP quando precisar de operações de seguros:",
    ]
    for tool in tools:
        tool_desc = tool.get("description") or ""
        info_lines.append(f"- {tool.get('name', 'tool')}: {tool_desc}")

    if client.server_instructions:
        info_lines.append(f"Instruções do servidor MCP: {client.server_instructions}")

    dependencies: Dict[str, Any] = {
        "mcp_server": client.server_info,
        "mcp_tools": tools,
    }
    if client.server_instructions:
        dependencies["mcp_server_instructions"] = client.server_instructions

    return functions, "\n".join(info_lines), dependencies


def criar_agente_info(stream_response=True):
    memoria = MemoryManager()
    mcp_functions, mcp_notes, mcp_dependencies = _setup_mcp_tools()

    base_instructions = (
        "Forneça respostas detalhadas, claras e baseadas em fontes confiáveis. "
        "Use a ferramenta DuckDuckGo para obter dados atualizados. "
        "Lembre-se do contexto das interações anteriores."
    )
    instructions = f"{base_instructions}\n\n{mcp_notes}" if mcp_notes else base_instructions

    tools: List[Any] = [DuckDuckGoTools()]
    tools.extend(mcp_functions)

    agent_kwargs: Dict[str, Any] = {
        "name": "Info Agent",
        "role": "Assistente para buscar e fornecer informações detalhadas e confiáveis",
        "model": _build_model(),
        "tools": tools,
        "instructions": instructions,
        "memory_manager": memoria,
        "markdown": True,
        "stream": stream_response,
    }

    if mcp_dependencies:
        agent_kwargs["dependencies"] = mcp_dependencies
        agent_kwargs["add_dependencies_to_context"] = True

    return Agent(**agent_kwargs)


def interagir_com_agente(agente):
    print("Pergunte algo para o agente (digite 'sair' para encerrar):")
    while True:
        try:
            pergunta = input("\nVocê: ").strip()
            if pergunta.lower() in {"sair", "exit", "quit"}:
                print("Encerrando a interação. Até mais!")
                break
            agente.print_response(pergunta, stream=True)
        except KeyboardInterrupt:
            print("\nInteração interrompida.")
            break
        except Exception as e:
            print(f"Erro: {e}")
            break

if __name__ == "__main__":
    meu_agente = criar_agente_info(stream_response=True)
    interagir_com_agente(meu_agente)
