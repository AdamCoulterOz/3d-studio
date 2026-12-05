import json
from pathlib import Path

import pytest

from studio_model.engine import Engine
from studio_model.workspace import Workspaces

WS = "test-bench-ab12"


def make_workspace(root: Path, ws: str = WS) -> Path:
    d = root / ws
    for f in ("sources", "design", "slice"):
        (d / f).mkdir(parents=True, exist_ok=True)
    (d / "workspace.json").write_text(json.dumps({"version": 1, "id": ws, "name": "Test bench", "notes": "", "created": "2026-12-05T00:00:00Z"}))
    (d / "log.jsonl").write_text("")
    return d


@pytest.fixture
def engine(tmp_path):
    root = tmp_path / "workspaces"
    make_workspace(root)
    return Engine(Workspaces(root), tmp_path / "jobs", "https://studio.example/model")
