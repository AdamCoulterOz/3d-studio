"""The web API behind 3D Studio's Design screen (apps/web draws the page): a
workspace's designs as last built, each one's model for the 3D view, and a
stream that says when a design is built again.

    /api/w/<workspace>/designs        the built designs: name, checks, size, change tags
    /api/w/<workspace>/object?name=   a design's GLB, restyled for the 3D view
    /api/w/<workspace>/snap?name=     the corners and edges a measurement can snap to
    /api/w/<workspace>/updates        server-sent events: a design appeared, changed or went
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

from .engine import Engine
from .glb import snap_points, tidy_glb
from .workspace import WorkspaceError, Workspaces, valid_id

def _glbs(engine: Engine, ws: str) -> dict[str, tuple[Path, str]]:
    """name -> (glb path, a change tag) for every built design."""
    out = {}
    for d in engine.designs(ws):
        glb = engine.ws.design_dir(ws, d["name"]) / f"{d['name']}.glb"
        try:
            st = glb.stat()
        except FileNotFoundError:
            continue
        # result.json is published after the GLB: count it too, so the page hears when the checks land.
        try:
            rs = (glb.parent / "result.json").stat()
            res = f"{rs.st_size}:{rs.st_mtime_ns}"
        except FileNotFoundError:
            res = "-"
        tag = hashlib.sha1(f"{st.st_size}:{st.st_mtime_ns}:{res}".encode()).hexdigest()[:16]
        out[d["name"]] = (glb, tag)
    return out


def create_web_app(engine: Engine, poll_seconds: float = 1.0) -> Starlette:
    def known(request: Request) -> str | JSONResponse:
        ws = request.path_params["ws"]
        try:
            if not valid_id(ws):
                raise WorkspaceError("INVALID_WORKSPACE", "Not a workspace.")
            engine.ws.get(ws)
        except WorkspaceError as e:
            return JSONResponse({"error": e.code, "message": str(e)}, status_code=404)
        return ws

    async def designs(request: Request):
        ws = known(request)
        if not isinstance(ws, str):
            return ws
        tags = {k: v[1] for k, v in _glbs(engine, ws).items()}
        return JSONResponse({"workspace": ws, "workspace_name": engine.ws.get(ws).name,
                             "designs": [d for d in engine.designs(ws) if d["name"] in tags], "tags": tags},
                            headers={"cache-control": "no-store"})

    async def model(request: Request):
        ws = known(request)
        if not isinstance(ws, str):
            return ws
        found = _glbs(engine, ws).get(request.query_params.get("name", ""))
        if not found:
            return JSONResponse({"error": "not found"}, status_code=404)
        body = await asyncio.to_thread(lambda: tidy_glb(found[0].read_bytes()))
        return Response(body, media_type="model/gltf-binary", headers={"cache-control": "no-store", "etag": f'"{found[1]}"'})

    async def snap(request: Request):
        ws = known(request)
        if not isinstance(ws, str):
            return ws
        found = _glbs(engine, ws).get(request.query_params.get("name", ""))
        if not found:
            return JSONResponse({"error": "not found"}, status_code=404)
        body = await asyncio.to_thread(lambda: snap_points(found[0].read_bytes()))
        return JSONResponse(body, headers={"cache-control": "no-store", "etag": f'"{found[1]}"'})

    async def stream_updates(request: Request):
        ws = known(request)
        if not isinstance(ws, str):
            return ws
        return await updates(request, ws)

    async def updates(request: Request, ws: str):
        # Exactly text/event-stream, no charset.
        headers = {"content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no"}
        if request.method == "HEAD":
            return Response(headers=headers)

        async def stream():
            sent: dict[str, str] = {}
            yield "retry: 1000\n\n"
            idle = 0.0
            while True:
                if await request.is_disconnected():
                    return
                current = {k: v[1] for k, v in _glbs(engine, ws).items()}
                for name, tag in current.items():
                    if sent.get(name) != tag:
                        yield "data: " + json.dumps({"name": name, "hash": tag, "is_remove": False}) + "\n\n"
                for name in set(sent) - set(current):
                    yield "data: " + json.dumps({"name": name, "hash": sent[name], "is_remove": True}) + "\n\n"
                if current != sent:
                    idle = 0.0
                sent = current
                await asyncio.sleep(poll_seconds)
                idle += poll_seconds
                if idle >= 15:
                    idle = 0.0
                    yield ":keep-alive\n\n"

        return StreamingResponse(stream(), headers=headers)

    async def healthz(request: Request):
        return Response("ok")

    return Starlette(routes=[
        Route("/healthz", healthz),
        Route("/api/w/{ws}/designs", designs),
        Route("/api/w/{ws}/object", model),
        Route("/api/w/{ws}/snap", snap),
        Route("/api/w/{ws}/updates", stream_updates, methods=["GET", "HEAD"]),
    ])
