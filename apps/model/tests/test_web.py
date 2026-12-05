"""The viewer page and its JSON: only built designs, and GLBs restyled for the page."""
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
    assert [(p["mode"], p["material"]) for p in g["meshes"][0]["primitives"]] == [(4, 0), (1, 1)]
    assert "COLOR_0" not in g["meshes"][0]["primitives"][0]["attributes"]
    assert struct.unpack_from("<I", out, 8)[0] == len(out)
    assert out.endswith(b"\0" * 8)
    assert tidy_glb(b"not a glb") == b"not a glb"


def test_viewer_page_and_designs(engine, tmp_path):
    d = tmp_path / "workspaces" / WS / "design" / "part"
    d.mkdir(parents=True)
    (d / "part.py").write_text("P = {}\n")
    (d / "result.json").write_text(json.dumps({"valid": True, "size_mm": [1, 2, 3], "problems": []}))
    (d / "part.glb").write_bytes(_glb({"asset": {"version": "2.0"}, "meshes": []}))
    (tmp_path / "workspaces" / WS / "design" / "unbuilt").mkdir()
    (tmp_path / "workspaces" / WS / "design" / "unbuilt" / "unbuilt.py").write_text("P = {}\n")
    c = TestClient(create_web_app(engine))
    page = c.get(f"/w/{WS}/")
    assert page.status_code == 200 and "model-viewer" in page.text and "Sandbox" not in page.text
    j = c.get(f"/w/{WS}/?api_designs").json()
    assert [x["name"] for x in j["designs"]] == ["part"] and j["workspace_name"] == "Test bench" and "part" in j["tags"]
    glb = c.get(f"/w/{WS}/?api_object=part")
    assert glb.status_code == 200 and glb.content[:4] == b"glTF"
    assert c.get(f"/w/{WS}/assets/index.js").status_code == 404
    assert c.get("/w/no-such-ws/").status_code == 404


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
