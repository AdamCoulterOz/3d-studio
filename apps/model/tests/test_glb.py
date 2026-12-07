"""The 3D view's model: edges for mesh designs, part colours, snap points, and joining coloured parts."""
import importlib.util
import json
import struct
from pathlib import Path

import numpy as np

from studio_model.glb import parse, snap_points, tidy_glb


def _glb(gltf: dict, binary: bytes) -> bytes:
    text = json.dumps(gltf).encode()
    text += b" " * (-len(text) % 4)
    body = struct.pack("<I4s", len(text), b"JSON") + text + struct.pack("<I4s", len(binary), b"BIN\0") + binary
    return struct.pack("<4sII", b"glTF", 2, 12 + len(body)) + body


def _cube(generator: str = "test", colour=None) -> bytes:
    """A 10 mm cube as loose triangles (each corner repeated per triangle, as an STL has them)."""
    c = np.array([[x, y, z] for x in (0, 10) for y in (0, 10) for z in (0, 10)], "<f4")
    quads = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    points = np.concatenate([c[[q[0], q[1], q[2], q[0], q[2], q[3]]] for q in quads])
    binary = points.tobytes()
    views = [{"buffer": 0, "byteOffset": 0, "byteLength": len(binary)}]
    accessors = [{"bufferView": 0, "componentType": 5126, "count": len(points), "type": "VEC3", "min": [0, 0, 0], "max": [10, 10, 10]}]
    attributes = {"POSITION": 0}
    if colour:
        colours = np.tile(np.array(colour, "<f4"), (len(points), 1)).tobytes()
        views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(colours)})
        accessors.append({"bufferView": 1, "componentType": 5126, "count": len(points), "type": "VEC4"})
        attributes["COLOR_0"] = 1
        binary += colours
    return _glb({"asset": {"version": "2.0", "generator": generator}, "buffers": [{"byteLength": len(binary)}], "bufferViews": views, "accessors": accessors,
                 "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}], "meshes": [{"primitives": [{"mode": 4, "attributes": attributes}]}]}, binary)


def test_a_mesh_gets_its_creases_as_edges():
    g, _, _ = parse(tidy_glb(_cube()))
    faces, bars = g["meshes"][0]["primitives"]
    assert (faces["material"], bars["material"], bars["mode"]) == (0, 1, 4)
    # A cube has 12 edges; the diagonal across each flat face is not one. Each edge is a bar of 8 points.
    assert g["accessors"][bars["attributes"]["POSITION"]]["count"] == 12 * 8
    snap = snap_points(_cube())
    assert len(snap["edges"]) == 12 and len(snap["vertices"]) == 8
    assert [0.0, 0.0, 0.0] in snap["vertices"] and [10.0, 10.0, 10.0] in snap["vertices"]


def test_a_mesh_design_is_stood_upright():
    # trimesh writes an STL's Z-up points as they are; the view and the snap points both turn them to Y up.
    g, _, _ = parse(tidy_glb(_cube("https://github.com/mikedh/trimesh")))
    assert g["nodes"][0]["rotation"] == [-0.70710678, 0.0, 0.0, 0.70710678]
    assert [10.0, 10.0, -10.0] in snap_points(_cube("https://github.com/mikedh/trimesh"))["vertices"]
    assert "rotation" not in parse(tidy_glb(_cube()))[0]["nodes"][0]


def test_a_parts_own_colour_becomes_its_material():
    g, _, _ = parse(tidy_glb(_cube(colour=(1.0, 0.0, 0.0, 1.0))))
    assert g["meshes"][0]["primitives"][0]["material"] == 2
    assert g["materials"][2]["pbrMetallicRoughness"]["baseColorFactor"] == [1.0, 0.0, 0.0, 1.0] and "alphaMode" not in g["materials"][2]
    # The colour yacv gives a part nobody coloured is not a colour of the design's.
    assert parse(tidy_glb(_cube(colour=(1.0, 0.749, 0.0, 1.0))))[0]["meshes"][0]["primitives"][0]["material"] == 0
    clear = parse(tidy_glb(_cube(colour=(0.0, 0.0, 1.0, 0.5))))[0]
    assert clear["materials"][2]["alphaMode"] == "BLEND"


def test_snap_points_of_edge_lines():
    points = struct.pack("<9f", 0, 0, 0, 10, 0, 0, 10, 5, 0)
    order = struct.pack("<4H", 0, 1, 1, 2)
    src = _glb({"asset": {"version": "2.0"}, "buffers": [{"byteLength": 44}],
                "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36}, {"buffer": 0, "byteOffset": 36, "byteLength": 8}],
                "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [10, 5, 0]},
                              {"bufferView": 1, "componentType": 5123, "count": 4, "type": "SCALAR"}],
                "meshes": [{"primitives": [{"mode": 1, "attributes": {"POSITION": 0}, "indices": 1}, {"mode": 0, "attributes": {"POSITION": 0}}]}]}, points + order)
    snap = snap_points(src)
    assert snap["edges"] == [[0, 0, 0, 10, 0, 0], [10, 0, 0, 10, 5, 0]]
    assert snap["vertices"] == [[0, 0, 0], [10, 0, 0], [10, 5, 0]]   # the vertex dots, which the view itself drops
    assert snap_points(b"not a glb") == {"vertices": [], "edges": []}


def test_viewer_joins_coloured_parts_into_one_model():
    spec = importlib.util.spec_from_file_location("viewer", Path(__file__).parent.parent / "studio_model" / "engine" / "viewer.py")
    viewer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(viewer)
    joined = viewer.join([_cube(colour=(1.0, 0.0, 0.0, 1.0)), _cube(colour=(0.0, 1.0, 0.0, 1.0))])
    g, binary, _ = parse(joined)
    assert len(g["meshes"]) == 2 and g["scenes"][0]["nodes"] == [0, 1] and [n["mesh"] for n in g["nodes"]] == [0, 1]
    assert g["buffers"][0]["byteLength"] == len(binary) and struct.unpack_from("<I", joined, 8)[0] == len(joined)
    tidy = parse(tidy_glb(joined))[0]
    assert [m["primitives"][0]["material"] for m in tidy["meshes"]] == [2, 3]
    assert len(snap_points(joined)["edges"]) == 24
