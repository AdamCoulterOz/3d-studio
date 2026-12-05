"""Opening the 3MF files MakerWorld and Bambu Studio make (meshes in separate 3D/Objects files)."""
import trimesh
import anyio
import pytest
from mcp import Client

from bambu3mf import write_bambu_3mf
from conftest import WS
from studio_model.mcp_tools import build_mcp
from test_mcp import _data


def test_trimesh_reads_a_bambu_3mf(tmp_path):
    # Parts are matched by file and object id (trimesh.load merges every mesh of the file into each part).
    import importlib.util, pathlib, studio_model
    spec = importlib.util.spec_from_file_location("project3mf", pathlib.Path(studio_model.__file__).parent / "engine" / "project3mf.py")
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    load_3mf = mod.load_3mf
    m = load_3mf(write_bambu_3mf(tmp_path / "tray.3mf"))
    assert len(m.faces) == 24
    assert m.volume == pytest.approx(20 ** 3 + 10 ** 3)


@pytest.mark.slow
def test_model_open_bambu_3mf(engine, tmp_path):
    write_bambu_3mf(tmp_path / "workspaces" / WS / "sources" / "Finnish kit Tray.3mf")

    async def go():
        async with Client(build_mcp(engine)) as c:
            r = _data(await c.call_tool("model_open", {"workspace": WS, "path": "sources/Finnish kit Tray.3mf"}))
            assert r["design"] == "Finnish_kit_Tray"
            assert r["valid"], r.get("problems")
            assert [round(x, 3) for x in r["size_mm"]] == [50.0, 20.0, 20.0]
            assert (tmp_path / "workspaces" / WS / "design" / r["design"] / f"{r['design']}.stl").is_file()
    anyio.run(go)


def test_trimesh_can_read_3mf_at_all(tmp_path):
    # lxml and networkx must be installed, or trimesh fails on every 3MF.
    assert trimesh.load(write_bambu_3mf(tmp_path / "t.3mf")) is not None


def test_load_3mf_flattens_a_nested_plain_assembly(tmp_path):
    import importlib.util, pathlib, zipfile, studio_model
    spec = importlib.util.spec_from_file_location("project3mf", pathlib.Path(studio_model.__file__).parent / "engine" / "project3mf.py")
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    mesh = ('<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/><vertex x="0" y="0" z="1"/></vertices>'
            '<triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/></triangles></mesh>')
    model = (f'<?xml version="1.0"?><model unit="millimeter" xmlns="{core}"><resources>'
             f'<object id="1" type="model">{mesh}</object>'
             '<object id="2" type="model"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object>'
             '<object id="3" type="model"><components><component objectid="2"/></components></object>'
             '</resources><build><item objectid="3"/></build></model>')
    p = tmp_path / "nested.3mf"
    with zipfile.ZipFile(p, "w") as z:
        z.writestr("3D/3dmodel.model", model)
    m = mod.load_3mf(p)
    assert len(m.faces) == 4 and m.bounds[0][0] == 5
