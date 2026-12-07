"""The Design screen's API: only built designs, and GLBs restyled for the 3D view."""
import json
import struct

from starlette.testclient import TestClient

from conftest import WS
from studio_model.web import create_web_app, tidy_glb


def _glb(gltf: dict, binary: bytes = b"\0" * 8) -> bytes:
    text = json.dumps(gltf).encode()
    text += b" " * (-len(text) % 4)
    body = struct.pack("<I4s", len(text), b"JSON") + text + struct.pack("<I4s", len(binary), b"BIN\0") + binary
    return struct.pack("<4sII", b"glTF", 2, 12 + len(body)) + body


def test_tidy_glb_sets_materials_and_drops_points():
    src = _glb({"asset": {"version": "2.0"}, "materials": [{}],
                "meshes": [{"primitives": [{"mode": 4, "attributes": {"POSITION": 0, "COLOR_0": 1}}, {"mode": 1, "attributes": {"POSITION": 2}}, {"mode": 0, "attributes": {"POSITION": 3}}]}]})
    out = tidy_glb(src)
    n = struct.unpack_from("<I", out, 12)[0]
    g = json.loads(out[20:20 + n])
    assert [m["name"] for m in g["materials"]] == ["faces", "edges"]
    # Faces are a mid-tone, so shading shows on them; edge lines are unlit, so they stay dark from every angle.
    assert max(g["materials"][0]["pbrMetallicRoughness"]["baseColorFactor"][:3]) < 0.5
    assert "KHR_materials_unlit" in g["materials"][1]["extensions"] and g["extensionsUsed"] == ["KHR_materials_unlit"]
    assert [(p["mode"], p["material"]) for p in g["meshes"][0]["primitives"]] == [(4, 0), (1, 1)]
    assert "COLOR_0" not in g["meshes"][0]["primitives"][0]["attributes"]
    assert struct.unpack_from("<I", out, 8)[0] == len(out)
    assert out.endswith(b"\0" * 8)
    assert tidy_glb(b"not a glb") == b"not a glb"


def test_tidy_glb_draws_edge_lines_as_bars():
    # One line primitive: a 10 mm segment and a zero-length one, by index.
    points = struct.pack("<9f", 0, 0, 0, 10, 0, 0, 5, 5, 5)
    order = struct.pack("<4H", 0, 1, 2, 2)
    src = _glb({"asset": {"version": "2.0"}, "buffers": [{"byteLength": 44}],
                "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36}, {"buffer": 0, "byteOffset": 36, "byteLength": 8}],
                "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [10, 5, 5]},
                              {"bufferView": 1, "componentType": 5123, "count": 4, "type": "SCALAR"}],
                "meshes": [{"primitives": [{"mode": 1, "attributes": {"POSITION": 0}, "indices": 1}]}]}, points + order)
    out = tidy_glb(src)
    n = struct.unpack_from("<I", out, 12)[0]
    g = json.loads(out[20:20 + n])
    size, kind = struct.unpack_from("<I4s", out, 20 + n)
    binary = out[28 + n:28 + n + size]
    assert kind == b"BIN\0" and struct.unpack_from("<I", out, 8)[0] == len(out) and g["buffers"][0]["byteLength"] == len(binary)
    prim = g["meshes"][0]["primitives"][0]
    assert prim["mode"] == 4 and prim["material"] == 1
    pos, idx = g["accessors"][prim["attributes"]["POSITION"]], g["accessors"][prim["indices"]]
    # The zero-length segment is dropped; the other is one bar of 8 points and 8 triangles around the line.
    assert (pos["count"], idx["count"]) == (8, 24)
    assert pos["min"][0] == 0 and pos["max"][0] == 10 and 0 < pos["max"][1] < 0.1 and -0.1 < pos["min"][1] < 0
    view = g["bufferViews"][idx["bufferView"]]
    assert max(struct.unpack_from("<24I", binary, view["byteOffset"])) == 7
    assert binary[:44] == points + order


def test_designs_and_models(engine, tmp_path):
    d = tmp_path / "workspaces" / WS / "design" / "part"
    d.mkdir(parents=True)
    (d / "part.py").write_text("P = {}\n")
    (d / "result.json").write_text(json.dumps({"valid": True, "size_mm": [1, 2, 3], "problems": []}))
    (d / "part.glb").write_bytes(_glb({"asset": {"version": "2.0"}, "meshes": []}))
    (tmp_path / "workspaces" / WS / "design" / "unbuilt").mkdir()
    (tmp_path / "workspaces" / WS / "design" / "unbuilt" / "unbuilt.py").write_text("P = {}\n")
    c = TestClient(create_web_app(engine))
    j = c.get(f"/api/w/{WS}/designs").json()
    assert [x["name"] for x in j["designs"]] == ["part"] and j["workspace_name"] == "Test bench" and "part" in j["tags"]
    glb = c.get(f"/api/w/{WS}/object?name=part")
    assert glb.status_code == 200 and glb.content[:4] == b"glTF"
    assert c.get(f"/api/w/{WS}/object?name=unbuilt").status_code == 404
    assert c.get(f"/api/w/{WS}/snap?name=part").json() == {"vertices": [], "edges": []}
    assert c.get(f"/api/w/{WS}/snap?name=unbuilt").status_code == 404
    head = c.head(f"/api/w/{WS}/updates")
    assert head.status_code == 200 and head.headers["content-type"] == "text/event-stream"
    # No pages: apps/web draws them.
    assert c.get("/").status_code == 404 and c.get(f"/w/{WS}/").status_code == 404
    assert c.get("/api/w/no-such-ws/designs").status_code == 404
    assert c.get("/api/w/..%2Fx/designs").status_code == 404


def test_viewer_link_opens_the_design_screen(engine):
    engine.viewer_url = "https://studio.example"
    assert engine.viewer_link(WS) == f"https://studio.example/#/w/{WS}/design"
    assert engine.viewer_link(WS, "my part") == f"https://studio.example/#/w/{WS}/design/my%20part"


def test_tag_changes_when_result_lands(engine, tmp_path):
    import os, time
    from studio_model.web import _glbs
    d = tmp_path / "workspaces" / WS / "design" / "part"
    d.mkdir(parents=True)
    (d / "part.py").write_text("P = {}\n")
    (d / "part.glb").write_bytes(b"glb")
    before = _glbs(engine, WS)["part"][1]
    (d / "result.json").write_text("{}")
    assert _glbs(engine, WS)["part"][1] != before
