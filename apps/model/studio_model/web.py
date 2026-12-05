"""The web viewer: one page per workspace (static/viewer.html, built on <model-viewer>)
showing one design at a time as last built, and updating live as the agent rebuilds.

    /                        workspaces and their designs
    /w/<workspace>/          the viewer for one workspace (#<design> picks the design)
    ...?api_designs          the workspace's designs: name, checks, size, change tags
    ...?api_updates=true     server-sent events: a design appeared, changed or went
    ...?api_object=<name>    a design's GLB
"""
from __future__ import annotations

import asyncio
import hashlib
import html
import json
import struct
from pathlib import Path

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Route

from .engine import Engine
from .workspace import WorkspaceError, Workspaces, valid_id

PAGE = (Path(__file__).parent / "static" / "viewer.html").read_text()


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


FACE = {"name": "faces", "pbrMetallicRoughness": {"baseColorFactor": [0.80, 0.80, 0.78, 1.0], "metallicFactor": 0.0, "roughnessFactor": 0.6}, "doubleSided": True}
EDGE = {"name": "edges", "pbrMetallicRoughness": {"baseColorFactor": [0.18, 0.18, 0.18, 1.0], "metallicFactor": 0.0, "roughnessFactor": 1.0}}


def tidy_glb(data: bytes) -> bytes:
    """The viewer's look for a build's GLB: plain grey faces, dark edge lines, no vertex dots.
    The GLB keeps its geometry; only its JSON chunk (materials and primitives) changes."""
    if len(data) < 20:
        return data
    magic, version, _ = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF" or version != 2:
        return data
    length, kind = struct.unpack_from("<I4s", data, 12)
    if kind != b"JSON":
        return data
    gltf = json.loads(data[20:20 + length])
    rest = data[20 + length:]
    gltf["materials"] = [FACE, EDGE]
    for mesh in gltf.get("meshes", []):
        prims = []
        for prim in mesh.get("primitives", []):
            mode = prim.get("mode", 4)
            if mode == 0:  # points: the vertex dots
                continue
            prim["material"] = 1 if mode in (1, 2, 3) else 0
            prim.get("attributes", {}).pop("COLOR_0", None)
            prims.append(prim)
        mesh["primitives"] = prims
    text = json.dumps(gltf, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    out = struct.pack("<I4s", len(text), b"JSON") + text + rest
    return struct.pack("<4sII", b"glTF", 2, 12 + len(out)) + out


def create_web_app(engine: Engine, poll_seconds: float = 1.0) -> Starlette:
    async def home(request: Request):
        rows = []
        for w in engine.ws.list():
            designs = engine.designs(w.id)
            items = "".join(f"<li><a href='w/{w.id}/#{html.escape(d['name'])}'>{html.escape(d['name'])}</a></li>" for d in designs) or "<li class=q>No designs yet</li>"
            rows.append(f"<section><h2><a href='w/{w.id}/'>{html.escape(w.name)}</a> <code>{w.id}</code></h2><ul>{items}</ul></section>")
        body = "".join(rows) or "<p class=q>No workspaces yet.</p>"
        return HTMLResponse(
            "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
            "<title>Model · 3D Studio</title><style>body{font:15px/1.45 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:24px;color-scheme:light dark}"
            "a{color:inherit}.q{color:#888}code{font-size:12px;color:#888}h2{font-size:17px;margin:20px 0 4px}</style>"
            f"<h1>Model</h1><p class=q>Each workspace's designs, as last built. Open one to see it in 3D.</p>{body}",
            headers={"cache-control": "no-store"})

    async def viewer(request: Request):
        ws = request.path_params["ws"]
        rest = request.path_params.get("rest", "")
        try:
            if not valid_id(ws):
                raise WorkspaceError("INVALID_WORKSPACE", "Not a workspace.")
            engine.ws.get(ws)
        except WorkspaceError as e:
            return JSONResponse({"error": e.code, "message": str(e)}, status_code=404)
        q = request.query_params
        if rest == "" and "api_updates" in q:
            return await updates(request, ws)
        if rest == "" and "api_object" in q:
            name = q["api_object"]
            found = _glbs(engine, ws).get(name)
            if not found:
                return JSONResponse({"error": "not found"}, status_code=404)
            body = await asyncio.to_thread(lambda: tidy_glb(found[0].read_bytes()))
            return Response(body, media_type="model/gltf-binary", headers={"cache-control": "no-store", "etag": f'"{found[1]}"'})
        if rest == "" and "api_designs" in q:
            tags = {k: v[1] for k, v in _glbs(engine, ws).items()}
            return JSONResponse({"workspace": ws, "workspace_name": engine.ws.get(ws).name,
                                 "designs": [d for d in engine.designs(ws) if d["name"] in tags], "tags": tags},
                                headers={"cache-control": "no-store"})
        if rest != "":
            return Response("Not found", status_code=404)
        return HTMLResponse(PAGE, headers={"cache-control": "no-store"})

    async def updates(request: Request, ws: str):
        # Exactly text/event-stream, no charset: the page checks this header to find its server.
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
        Route("/", home),
        Route("/healthz", healthz),
        Route("/w/{ws}/", viewer, methods=["GET", "HEAD"]),
        Route("/w/{ws}/{rest:path}", viewer, methods=["GET", "HEAD"]),
    ])
