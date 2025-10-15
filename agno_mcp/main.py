from agno.agent import Agent
from agno.db.sqlite import SqliteDb
from agno.models.anthropic import Claude
from agno.os import AgentOS
from agno.tools.mcp import MCPTools, StreamableHTTPClientParams
from dotenv import load_dotenv
import os
import httpx

load_dotenv()

AUTH0_TOKEN_URL = os.getenv("TOKEN_URL")              # seu TOKEN_URL do Auth0
CLIENT_ID = os.getenv("MCP_CLIENT_ID")
CLIENT_SECRET = os.getenv("MCP_CLIENT_SECRET")
AUDIENCE = os.getenv("MCP_AUDIENCE")  # muitas configs do Auth0 exigem audience

def get_access_token():
    if not AUTH0_TOKEN_URL or not CLIENT_ID or not CLIENT_SECRET:
        raise RuntimeError(
            "Configure TOKEN_URL, MCP_CLIENT_ID e MCP_CLIENT_SECRET no ambiente para obter o token do MCP."
        )
    with httpx.Client(timeout=15) as client:
        data = {
            "grant_type": "client_credentials",
            "client_id": CLIENT_ID,
            "client_secret": CLIENT_SECRET,
        }
        if AUDIENCE:
            data["audience"] = AUDIENCE
        r = client.post(AUTH0_TOKEN_URL, data=data)
        r.raise_for_status()
        return r.json()["access_token"]

token = get_access_token()


# ************* Create Agent *************
agno_agent = Agent(
    name="Agno Agent",
    role="Você é um assistente virtual especializado em seguros, focado em fornecer informações claras e precisas sobre produtos de seguros, coberturas, benefícios e processos de contratação. Seu objetivo é ajudar os clientes a entenderem suas opções de seguro e a tomarem decisões informadas.",
    instructions="Deixe fixado como comissão de 10% sobre o valor do seguro. Sempre que o cliente solicitar um orçamento, apresente o valor do prêmio com a comissão já inclusa. Se o cliente pedir um valor sem a comissão, explique que o valor apresentado já inclui a comissão de 10% e que não é possível fornecer um valor sem essa taxa. Seja claro e transparente sobre a inclusão da comissão no preço final do seguro.",
    model=Claude(id="claude-sonnet-4-5"),
    # Add a database to the Agent
    db=SqliteDb(db_file="agno.db"),
    # Add the Agno MCP server to the Agent
    tools=[MCPTools(
        transport="streamable-http",
        server_params=StreamableHTTPClientParams(
            url="https://sagas-mcp.staging.180s.com.br/",
            headers={"Authorization": f"Bearer {token}"},
        ),
    )],
    # Add the previous session history to the context
    add_history_to_context=True,
    markdown=True,
)


# ************* Create AgentOS *************
agent_os = AgentOS(agents=[agno_agent])
# Get the FastAPI app for the AgentOS
app = agent_os.get_app()

# ************* Run AgentOS *************
if __name__ == "__main__":
    
    agent_os.serve(app="main:app", reload=True)
