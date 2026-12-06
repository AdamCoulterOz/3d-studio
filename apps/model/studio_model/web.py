"""The web API behind 3D Studio's Design screen (apps/web draws the page): a
workspace's designs as last built, each one's model for the 3D view, and a
stream that says when a design is built again.

    /api/w/<workspace>/designs        the built designs: name, checks, size, change tags
    /api/w/<workspace>/object?name=   a design's GLB, restyled for the 3D view
    /api/w/<workspace>/updates        server-sent events: a design appeared, changed or went
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import struct
from pathlib import Path

import numpy as np

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

from .engine import Engine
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


# A mid-tone teal, the colour of the build's own renders: light enough to show shadow, dark enough to show highlights.
# (glTF colours are linear: this is sRGB #4f8ea3.) Edge lines are unlit, so they stay dark from every angle.
FACE = {"name": "faces", "pbrMetallicRoughness": {"baseColorFactor": [0.078, 0.270, 0.367, 1.0], "metallicFactor": 0.0, "roughnessFactor": 0.55}, "doubleSided": True}
EDGE = {"name": "edges", "pbrMetallicRoughness": {"baseColorFactor": [0.004, 0.012, 0.016, 1.0], "metallicFactor": 0.0, "roughnessFactor": 1.0},
        "extensions": {"KHR_materials_unlit": {}}}
EDGE_WIDTH = 0.0045  # an edge bar's width, as a share of the part's diagonal: about 3 px with the part fitted to the view


_DTYPES = {5120: "i1", 5121: "u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
_SIZES = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def _read(gltf: dict, binary: bytes, index: int) -> np.ndarray:
    """One accessor's values as an array of rows."""
    acc = gltf["accessors"][index]
    if "sparse" in acc or "bufferView" not in acc:
        raise ValueError("unsupported accessor")
    view = gltf["bufferViews"][acc["bufferView"]]
    if view.get("buffer", 0) != 0:
        raise ValueError("unsupported buffer")
    dtype, width = np.dtype(_DTYPES[acc["componentType"]]), _SIZES[acc["type"]]
    start, stride = view.get("byteOffset", 0) + acc.get("byteOffset", 0), view.get("byteStride") or dtype.itemsize * width
    rows = np.ndarray((acc["count"], width), dtype, binary, start, (stride, dtype.itemsize))
    return np.array(rows)


def _segments(gltf: dict, binary: bytes, prim: dict) -> np.ndarray:
    """A line primitive's segments, as (n, 2, 3) points."""
    points = _read(gltf, binary, prim["attributes"]["POSITION"]).astype(np.float64)
    order = _read(gltf, binary, prim["indices"]).ravel().astype(np.int64) if "indices" in prim else np.arange(len(points))
    mode = prim.get("mode", 4)
    if mode == 1:
        pairs = order[: len(order) // 2 * 2].reshape(-1, 2)
    else:  # a strip (3) or a loop (2)
        pairs = np.stack([order[:-1], order[1:]], axis=1)
        if mode == 2 and len(order) > 1:
            pairs = np.vstack([pairs, [[order[-1], order[0]]]])
    return points[pairs]


def _tubes(segments: np.ndarray, radius: float) -> tuple[np.ndarray, np.ndarray]:
    """Each segment as a thin four-sided bar: (points, triangle indices)."""
    a, b = segments[:, 0], segments[:, 1]
    along = b - a
    length = np.linalg.norm(along, axis=1)
    keep = length > 1e-9
    a, b, along = a[keep], b[keep], along[keep] / length[keep][:, None]
    # Any direction across the segment: cross with the axis it is least aligned to.
    least = np.eye(3)[np.argmin(np.abs(along), axis=1)]
    u = np.cross(along, least)
    u /= np.linalg.norm(u, axis=1)[:, None]
    v = np.cross(along, u)
    ring = [radius * (np.cos(t) * u + np.sin(t) * v) for t in (0.0, 1.5708, 3.1416, 4.7124)]
    points = np.stack([a + r for r in ring] + [b + r for r in ring], axis=1).reshape(-1, 3)
    faces = np.array([[i, (i + 1) % 4, (i + 1) % 4 + 4] for i in range(4)] + [[i, (i + 1) % 4 + 4, i + 4] for i in range(4)])
    index = (np.arange(len(a))[:, None, None] * 8 + faces[None]).reshape(-1)
    return points.astype("<f4"), index.astype("<u4")


def _bars_for_lines(gltf: dict, binary: bytes) -> bytes:
    """Turns every line primitive into thin bars, added to the end of the binary chunk.

    Browsers draw GL lines one device pixel wide, which is close to invisible on a phone or tablet
    screen and flickers against the faces behind it. Bars are real geometry, so the edges show the
    same everywhere. A primitive that can't be read stays a line."""
    lines = [(mesh, i) for mesh in gltf.get("meshes", []) for i, prim in enumerate(mesh.get("primitives", [])) if prim.get("mode", 4) in (1, 2, 3)]
    if not lines or not gltf.get("buffers"):
        return binary
    spans = [(acc["min"], acc["max"]) for acc in gltf.get("accessors", []) if acc.get("type") == "VEC3" and len(acc.get("min", [])) == 3 and len(acc.get("max", [])) == 3]
    if not spans:
        return binary
    size = float(np.linalg.norm(np.max([s[1] for s in spans], axis=0) - np.min([s[0] for s in spans], axis=0)))
    radius = max(size, 1e-6) * EDGE_WIDTH / 2
    out = bytearray(binary)
    for mesh, i in lines:
        prim = mesh["primitives"][i]
        try:
            points, index = _tubes(_segments(gltf, binary, prim), radius)
        except (KeyError, IndexError, ValueError, TypeError):
            continue
        if not len(index):
            continue
        accessors = []
        for array, kind, component, target in ((points, "VEC3", 5126, 34962), (index, "SCALAR", 5125, 34963)):
            out += b"\0" * (-len(out) % 4)
            gltf["bufferViews"].append({"buffer": 0, "byteOffset": len(out), "byteLength": array.nbytes, "target": target})
            acc = {"bufferView": len(gltf["bufferViews"]) - 1, "componentType": component, "count": int(array.size if kind == "SCALAR" else len(array)), "type": kind}
            if kind == "VEC3":
                acc["min"], acc["max"] = array.min(axis=0).astype(float).tolist(), array.max(axis=0).astype(float).tolist()
            gltf["accessors"].append(acc)
            accessors.append(len(gltf["accessors"]) - 1)
            out += array.tobytes()
        mesh["primitives"][i] = {"attributes": {"POSITION": accessors[0]}, "indices": accessors[1], "mode": 4, "material": prim["material"]}
    out += b"\0" * (-len(out) % 4)
    gltf["buffers"][0]["byteLength"] = len(out)
    return bytes(out)


def tidy_glb(data: bytes) -> bytes:
    """The viewer's look for a build's GLB: teal faces, dark edge bars, no vertex dots."""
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
    gltf["extensionsUsed"] = sorted({*gltf.get("extensionsUsed", []), "KHR_materials_unlit"})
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
    # The binary chunk, when it is the first chunk after the JSON, gets the edge bars added to it.
    if len(rest) >= 8 and rest[4:8] == b"BIN\0":
        size = struct.unpack_from("<I", rest, 0)[0]
        binary = _bars_for_lines(gltf, rest[8:8 + size])
        rest = struct.pack("<I4s", len(binary), b"BIN\0") + binary + rest[8 + size:]
    text = json.dumps(gltf, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    out = struct.pack("<I4s", len(text), b"JSON") + text + rest
    return struct.pack("<4sII", b"glTF", 2, 12 + len(out)) + out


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
        Route("/api/w/{ws}/updates", stream_updates, methods=["GET", "HEAD"]),
    ])
