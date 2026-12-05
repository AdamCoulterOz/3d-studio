import pytest

from studio_model.workspace import WorkspaceError, check_path, design_name, valid_id
from conftest import WS


def test_ids_and_names():
    assert valid_id("headphone-stand-7k2p")
    assert not valid_id("Bad_ID") and not valid_id("a" * 49) and not valid_id("../x")
    assert design_name("shelf_bracket") == "shelf_bracket"
    for bad in ("", "-x", "a/b", "a.b", "x" * 65):
        with pytest.raises(WorkspaceError):
            design_name(bad)


def test_paths():
    assert check_path("sources/part.stl") == ["sources", "part.stl"]
    for bad in ("part.stl", "other/x", "sources/../x", "sources/.hidden", "sources/", "/sources/x"):
        with pytest.raises(WorkspaceError):
            check_path(bad)


def test_refuses_folder_without_workspace_json(engine, tmp_path):
    (tmp_path / "workspaces" / "stray-dir").mkdir()
    with pytest.raises(WorkspaceError):
        engine.ws.get("stray-dir")
    assert engine.ws.get(WS).name == "Test bench"


def test_refuses_links(engine, tmp_path):
    d = tmp_path / "workspaces" / WS
    (d / "sources" / "evil").symlink_to("/etc")
    with pytest.raises(WorkspaceError):
        engine.ws.resolve(WS, "sources/evil/passwd")
