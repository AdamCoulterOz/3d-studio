"""Starts the MCP endpoint and the web API (the Design screen in apps/web uses it).

    MODEL_WORKSPACE_ROOT   the shared workspaces folder (default /shares/workspaces)
    MODEL_SCRATCH          private scratch for builds (default /data/jobs)
    MODEL_VIEWER_URL       address of the 3D Studio web site, for viewer_url (default PUBLIC_URL)
    MODEL_PLATFORM_AUTH=1  behind lab-app: trust its sign-in, listen on all addresses
    MCP_HTTP_PORT/PATH     MCP endpoint (default 3000, /mcp); WEB_PORT web API (default 3001)
    MCP_TRANSPORT=stdio    MCP over stdin/stdout only
"""
from __future__ import annotations

import asyncio
import os

import uvicorn

from .engine import Engine
from .mcp_tools import build_mcp
from .web import create_web_app
from .workspace import Workspaces


class RequireSignIn:
    """lab-app signs callers in and adds X-Auth-User; anything without it did not come through lab-app."""

    def __init__(self, app, open_paths=("/healthz",)):
        self.app, self.open_paths = app, open_paths

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["path"] not in self.open_paths:
            headers = dict(scope.get("headers") or [])
            if not headers.get(b"x-auth-user"):
                await send({"type": "http.response.start", "status": 401, "headers": [(b"content-type", b"text/plain")]})
                await send({"type": "http.response.body", "body": b"Unauthorized"})
                return
        await self.app(scope, receive, send)


def main() -> None:
    env = os.environ
    os.umask(0o007)  # files stay readable and writable by the other apps in the share's group
    workspaces = Workspaces(env.get("MODEL_WORKSPACE_ROOT", "/shares/workspaces"), app="model")
    engine = Engine(workspaces, env.get("MODEL_SCRATCH", "/data/jobs"), env.get("MODEL_VIEWER_URL") or env.get("PUBLIC_URL"))
    mcp = build_mcp(engine)
    if env.get("MCP_TRANSPORT") == "stdio":
        mcp.run("stdio")
        return
    platform = env.get("MODEL_PLATFORM_AUTH") == "1"
    host = "0.0.0.0" if platform else "127.0.0.1"
    mcp_app = mcp.streamable_http_app(streamable_http_path=env.get("MCP_HTTP_PATH", "/mcp"), json_response=True,
                                      stateless_http=True, host=host)
    web_app = create_web_app(engine)
    if platform:
        mcp_app = RequireSignIn(mcp_app)

    async def serve():
        servers = [uvicorn.Server(uvicorn.Config(mcp_app, host=host, port=int(env.get("MCP_HTTP_PORT", "3000")), log_level="info", proxy_headers=True, forwarded_allow_ips="*"))]
        web_port = int(env.get("WEB_PORT", "3001"))
        if web_port:
            servers.append(uvicorn.Server(uvicorn.Config(web_app, host=host, port=web_port, log_level="info", proxy_headers=True, forwarded_allow_ips="*")))
        await asyncio.gather(*(s.serve() for s in servers))

    asyncio.run(serve())


if __name__ == "__main__":
    main()
