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
