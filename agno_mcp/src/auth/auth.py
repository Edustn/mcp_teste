import requests
import os
from dotenv import load_dotenv
load_dotenv()

AUTH0_TOKEN_URL = os.getenv("TOKEN_URL")           
CLIENT_ID = os.getenv("MCP_CLIENT_ID")
CLIENT_SECRET = os.getenv("MCP_CLIENT_SECRET")
AUDIENCE = os.getenv("MCP_AUDIENCE") 

def get_access_token():
    if not AUTH0_TOKEN_URL or not CLIENT_ID or not CLIENT_SECRET:
        raise RuntimeError(
            "Configure TOKEN_URL, MCP_CLIENT_ID e MCP_CLIENT_SECRET no ambiente para obter o token do MCP."
        )
    
    data = {
            "grant_type": "client_credentials",
            "client_id": CLIENT_ID,
            "client_secret": CLIENT_SECRET,
        }
    
    token = requests.post(AUTH0_TOKEN_URL, json=data)

    return token.json().get("access_token")
