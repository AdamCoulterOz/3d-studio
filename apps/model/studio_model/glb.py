"""The 3D view's model: a build's GLB, restyled, and the points a measurement can snap to.

A build's GLB comes from yacv (faces, edge lines and vertex dots of a solid) or from trimesh
(the triangles of a mesh design, with no edges). The page gets:

- faces in one mid-tone, or in the part's own colour when the design gave it one;
- edges as thin dark bars. Browsers draw GL lines one device pixel wide, which is close to
  invisible on a phone or tablet. A mesh has no edge lines, so its sharp creases are used;
- no vertex dots.

The geometry is kept: only materials and primitives change, and bars are added to the binary chunk.
"""
from __future__ import annotations

import json
import struct

import numpy as np

# A mid-tone teal, the colour of the build's own renders: light enough to show shadow, dark enough to show highlights.
# (glTF colours are linear: this is sRGB #4f8ea3.) Edges are unlit, so they stay dark from every angle.
FACE = {"name": "faces", "pbrMetallicRoughness": {"baseColorFactor": [0.078, 0.270, 0.367, 1.0], "metallicFactor": 0.0, "roughnessFactor": 0.55}, "doubleSided": True}
EDGE = {"name": "edges", "pbrMetallicRoughness": {"baseColorFactor": [0.004, 0.012, 0.016, 1.0], "metallicFactor": 0.0, "roughnessFactor": 1.0},
        "extensions": {"KHR_materials_unlit": {}}}
EDGE_WIDTH = 0.0026   # an edge bar's width, as a share of the model's diagonal: about 2 px with the model fitted to the view
CREASE_DEGREES = 28   # two mesh faces meeting at more than this make an edge
MAX_SEGMENTS = 400_000   # more edge pieces than this are not drawn
MAX_SNAP = 60_000         # nor, past this, sent to the page for measuring
YACV_FACE = (1.0, 0.749, 0.0)   # the colour yacv gives faces nobody coloured

_DTYPES = {5120: "i1", 5121: "u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
_SIZES = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}
_UNREADABLE = (KeyError, IndexError, ValueError, TypeError)


def parse(data: bytes) -> tuple[dict, bytes, bytes] | None:
    """(JSON, binary chunk, anything after it) of a GLB, or None when it is not one this can restyle."""
    if len(data) < 20:
        return None
    magic, version, _ = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF" or version != 2:
        return None
    length, kind = struct.unpack_from("<I4s", data, 12)
    if kind != b"JSON":
        return None
    try:
        gltf = json.loads(data[20:20 + length])
    except ValueError:
        return None
    rest = data[20 + length:]
    if len(rest) >= 8 and rest[4:8] == b"BIN\0":
        size = struct.unpack_from("<I", rest, 0)[0]
        return gltf, rest[8:8 + size], rest[8 + size:]
    return gltf, b"", rest


def pack(gltf: dict, binary: bytes, tail: bytes = b"") -> bytes:
    text = json.dumps(gltf, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    out = struct.pack("<I4s", len(text), b"JSON") + text
    if binary:
        binary += b"\0" * (-len(binary) % 4)
        out += struct.pack("<I4s", len(binary), b"BIN\0") + binary
    out += tail
    return struct.pack("<4sII", b"glTF", 2, 12 + len(out)) + out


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
    return np.array(np.ndarray((acc["count"], width), dtype, binary, start, (stride, dtype.itemsize)))


def _order(gltf: dict, binary: bytes, prim: dict, count: int) -> np.ndarray:
    return _read(gltf, binary, prim["indices"]).ravel().astype(np.int64) if "indices" in prim else np.arange(count)


def _line_segments(gltf: dict, binary: bytes, prim: dict) -> np.ndarray:
    """A line primitive's segments, as (n, 2, 3) points."""
    points = _read(gltf, binary, prim["attributes"]["POSITION"]).astype(np.float64)
    order, mode = _order(gltf, binary, prim, len(points)), prim.get("mode", 4)
    if mode == 1:
        pairs = order[: len(order) // 2 * 2].reshape(-1, 2)
    else:  # a strip (3) or a loop (2)
        pairs = np.stack([order[:-1], order[1:]], axis=1)
        if mode == 2 and len(order) > 1:
            pairs = np.vstack([pairs, [[order[-1], order[0]]]])
    return points[pairs]


def _crease_segments(gltf: dict, binary: bytes, prim: dict) -> np.ndarray:
    """A triangle primitive's sharp edges, as (n, 2, 3) points: where two faces meet at more than
    CREASE_DEGREES, and where a face has no neighbour."""
    points = _read(gltf, binary, prim["attributes"]["POSITION"]).astype(np.float64)
    order = _order(gltf, binary, prim, len(points))
    raw = order[: len(order) // 3 * 3].reshape(-1, 3)
    if not len(raw):
        return np.zeros((0, 2, 3))
    first = points[raw]   # each triangle's own corners
    normals = np.cross(first[:, 1] - first[:, 0], first[:, 2] - first[:, 0])
    area = np.linalg.norm(normals, axis=1)
    span = float(np.ptp(points, axis=0).max()) or 1.0
    keep = area > 1e-12 * span * span
    if not keep.any():
        return np.zeros((0, 2, 3))
    # An STL repeats each corner per triangle: corners at the same place count as one.
    _, weld = np.unique(np.round(points / (span * 1e-6)).astype(np.int64), axis=0, return_inverse=True)
    tris, first, normals = weld.ravel()[raw][keep], first[keep], normals[keep] / area[keep][:, None]
    sides = np.concatenate([tris[:, [0, 1]], tris[:, [1, 2]], tris[:, [2, 0]]])
    ends = np.concatenate([first[:, [0, 1]], first[:, [1, 2]], first[:, [2, 0]]])
    face = np.tile(np.arange(len(tris)), 3)
    key = np.sort(sides, axis=1)
    by = np.lexsort((key[:, 1], key[:, 0]))
    key, ends, face = key[by], ends[by], face[by]
    start = np.ones(len(key), bool)
    start[1:] = np.any(key[1:] != key[:-1], axis=1)
    group = np.flatnonzero(start)
    count = np.diff(np.append(group, len(key)))
    sharp = count != 2   # an open edge, or one shared by more than two faces
    pair = group[count == 2]
    sharp[count == 2] = np.einsum("ij,ij->i", normals[face[pair]], normals[face[pair + 1]]) < np.cos(np.radians(CREASE_DEGREES))
    return ends[group[sharp]]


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


def _placed(gltf: dict) -> bool:
    """True when every mesh sits where its points say: no node moves, turns or scales one."""
    return not any(key in node for node in gltf.get("nodes", []) for key in ("matrix", "translation", "rotation", "scale"))


def _z_up(gltf: dict) -> bool:
    """True for a mesh design's GLB: trimesh writes an STL's points as they are, with Z up, where glTF has Y up."""
    return "trimesh" in str(gltf.get("asset", {}).get("generator", "")) and _placed(gltf)


def _edges(gltf: dict, binary: bytes) -> list[tuple[dict, int | None, np.ndarray]]:
    """Every mesh's edges as (mesh, the line primitive they came from or None for creases, segments)."""
    found = []
    for mesh in gltf.get("meshes", []):
        prims = mesh.get("primitives", [])
        lines = [i for i, prim in enumerate(prims) if prim.get("mode", 4) in (1, 2, 3)]
        for i in lines:
            try:
                found.append((mesh, i, _line_segments(gltf, binary, prims[i])))
            except _UNREADABLE:
                continue
        if lines:
            continue
        for prim in prims:
            if prim.get("mode", 4) != 4:
                continue
            try:
                found.append((mesh, None, _crease_segments(gltf, binary, prim)))
            except _UNREADABLE:
                continue
    return found


def _diagonal(gltf: dict) -> float:
    spans = [(acc["min"], acc["max"]) for acc in gltf.get("accessors", []) if acc.get("type") == "VEC3" and len(acc.get("min", [])) == 3 and len(acc.get("max", [])) == 3]
    if not spans:
        return 0.0
    return float(np.linalg.norm(np.max([s[1] for s in spans], axis=0) - np.min([s[0] for s in spans], axis=0)))


def _add_bars(gltf: dict, binary: bytes) -> bytes:
    """Draws every edge as thin bars, added to the end of the binary chunk. A primitive that can't be read is left as it is."""
    size = _diagonal(gltf)
    if not binary or not gltf.get("buffers") or size <= 0:
        return binary
    edges = [entry for entry in _edges(gltf, binary) if 0 < len(entry[2]) <= MAX_SEGMENTS]
    if not edges:
        return binary
    out = bytearray(binary)
    for mesh, line, segments in edges:
        points, index = _tubes(segments, size * EDGE_WIDTH / 2)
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
        bars = {"attributes": {"POSITION": accessors[0]}, "indices": accessors[1], "mode": 4, "material": 1}
        if line is None:
            mesh["primitives"].append(bars)
        else:
            mesh["primitives"][line] = bars
    out += b"\0" * (-len(out) % 4)
    gltf["buffers"][0]["byteLength"] = len(out)
    return bytes(out)


def _own_colour(gltf: dict, binary: bytes, prim: dict, materials: list[dict]) -> int:
    """The material for a face primitive: the shared one, or one in the colour the design gave this part."""
    index = prim.get("attributes", {}).get("COLOR_0")
    if index is None or not binary:
        return 0
    try:
        acc = gltf["accessors"][index]
        colours = _read(gltf, binary, index).astype(np.float64)
        if acc["componentType"] != 5126:
            colours /= float(np.iinfo(np.dtype(_DTYPES[acc["componentType"]])).max)
    except _UNREADABLE:
        return 0
    if not len(colours) or np.ptp(colours, axis=0).max() > 1e-3:
        return 0   # several colours on one part are not carried over
    rgb = colours[0][:3]
    if np.allclose(rgb, YACV_FACE, atol=0.01):
        return 0
    alpha = float(colours[0][3]) if colours.shape[1] > 3 else 1.0
    factor = [round(float(v), 4) for v in rgb] + [round(alpha, 3)]   # vertex colours are linear already, as a material's are
    for i, material in enumerate(materials):
        if material["name"].startswith("part") and material["pbrMetallicRoughness"]["baseColorFactor"] == factor:
            return i
    materials.append({"name": f"part {len(materials) - 1}", "pbrMetallicRoughness": {"baseColorFactor": factor, "metallicFactor": 0.0, "roughnessFactor": 0.55},
                      "doubleSided": True, **({"alphaMode": "BLEND"} if alpha < 0.999 else {})})
    return len(materials) - 1


def tidy_glb(data: bytes) -> bytes:
    """The viewer's look for a build's GLB: faces in one tone or the part's own colour, dark edge bars, no vertex dots."""
    parsed = parse(data)
    if not parsed:
        return data
    gltf, binary, tail = parsed
    materials = [FACE, EDGE]
    for mesh in gltf.get("meshes", []):
        prims = []
        for prim in mesh.get("primitives", []):
            mode = prim.get("mode", 4)
            if mode == 0:  # points: the vertex dots
                continue
            prim["material"] = 1 if mode in (1, 2, 3) else _own_colour(gltf, binary, prim, materials)
            prim.get("attributes", {}).pop("COLOR_0", None)
            prims.append(prim)
        mesh["primitives"] = prims
    if _z_up(gltf):   # stand a mesh design the right way up: a quarter turn about X
        for node in gltf.get("nodes", []):
            if "mesh" in node:
                node["rotation"] = [-0.70710678, 0.0, 0.0, 0.70710678]
    gltf["materials"] = materials
    gltf["extensionsUsed"] = sorted({*gltf.get("extensionsUsed", []), "KHR_materials_unlit"})
    return pack(gltf, _add_bars(gltf, binary), tail)


def snap_points(data: bytes) -> dict:
    """What a measurement can snap to, in the GLB's own coordinates (millimetres, Y up):
    `vertices` as [x, y, z] and `edges` as [x1, y1, z1, x2, y2, z2] straight pieces."""
    parsed = parse(data)
    empty = {"vertices": [], "edges": []}
    if not parsed:
        return empty
    gltf, binary, _ = parsed
    if not binary or not _placed(gltf):
        return empty
    pieces = [segments for _, _, segments in _edges(gltf, binary) if len(segments)]
    segments = np.concatenate(pieces) if pieces else np.zeros((0, 2, 3))
    if len(segments) > MAX_SNAP:
        return empty
    dots = []
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            if prim.get("mode", 4) == 0:
                try:
                    points = _read(gltf, binary, prim["attributes"]["POSITION"]).astype(np.float64)
                    dots.append(points[_order(gltf, binary, prim, len(points))])
                except _UNREADABLE:
                    continue
    if dots:
        vertices = np.concatenate(dots)
    else:
        vertices = _corners(segments)
    vertices = np.unique(np.round(vertices, 4), axis=0) if len(vertices) else vertices
    if _z_up(gltf):   # the same quarter turn tidy_glb gives the model
        turn = np.array([[1.0, 0.0, 0.0], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]])   # (x, y, z) -> (x, z, -y)
        vertices, segments = vertices @ turn, segments @ turn
    return {"vertices": np.round(vertices, 4).tolist(), "edges": np.round(segments.reshape(-1, 6), 4).tolist()}


def _corners(segments: np.ndarray) -> np.ndarray:
    """Where edges end, meet, or turn sharply: the corners of a mesh, which has no vertex list of its own."""
    if not len(segments):
        return np.zeros((0, 3))
    ends = segments.reshape(-1, 3)
    span = float(np.ptp(ends, axis=0).max()) or 1.0
    place, where = np.unique(np.round(ends / (span * 1e-6)).astype(np.int64), axis=0, return_inverse=True)
    where = where.ravel()
    degree = np.bincount(where, minlength=len(place))
    out = np.zeros((len(place), 3))
    out[where] = ends
    corner = degree != 2
    # A point on two pieces is a corner only when they turn there.
    direction = segments[:, 1] - segments[:, 0]
    direction /= np.maximum(np.linalg.norm(direction, axis=1), 1e-12)[:, None]
    away = np.concatenate([direction, -direction]).reshape(2, -1, 3).transpose(1, 0, 2).reshape(-1, 3)   # pointing away from each end
    total = np.zeros((len(place), 3))
    np.add.at(total, where, away)
    corner |= (degree == 2) & (np.linalg.norm(total, axis=1) > 2 * np.sin(np.radians(CREASE_DEGREES) / 2))
    return out[corner]
