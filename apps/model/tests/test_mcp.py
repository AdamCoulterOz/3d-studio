"""The MCP tools end to end, in-process, with a real build123d build."""
import json

import anyio
import pytest
from mcp import Client

from studio_model.engine import examples
from studio_model.mcp_tools import build_mcp
from conftest import WS


def _call(client, tool, args):
    async def go():
        return await client.call_tool(tool, args)
    return go


def _data(result):
    assert not result.is_error, result.content
    for c in result.content:
        if getattr(c, "type", None) == "text":
            return json.loads(c.text)
    raise AssertionError("no text content")


def test_tools_listed(engine):
    async def go():
        async with Client(build_mcp(engine)) as c:
            names = {t.name for t in (await c.list_tools()).tools}
            assert {"model_build", "model_open", "model_view", "model_check_fit", "viewer_url"} <= names
            assert not any(name.startswith("workspace_") for name in names)
            prompt = await c.get_prompt("model_design", {})
            text = prompt.messages[0].content.text
            assert "{{EXAMPLES}}" not in text and "cable_clip" in text
    anyio.run(go)


@pytest.mark.slow
def test_build_view_edit_open(engine, tmp_path):
    script = next(e for e in examples() if e["name"] == "cable_clip")["script"]

    async def go():
        async with Client(build_mcp(engine)) as c:
            r = _data(await c.call_tool("model_build", {"workspace": WS, "name": "clip", "script": script}))
            assert r["valid"], r.get("problems")
            assert r["viewer_url"].startswith("https://studio.example/#/w/" + WS + "/design")
            d = tmp_path / "workspaces" / WS / "design" / "clip"
            for f in ("clip.py", "clip.parameters.json", "clip.stl", "clip.step", "clip.glb", "result.json"):
                assert (d / f).is_file(), f
            size1 = r["size_mm"]

            v = await c.call_tool("model_view", {"workspace": WS, "name": "clip"})
            assert not v.is_error and any(getattr(x, "type", None) == "image" for x in v.content)

            r2 = _data(await c.call_tool("model_build", {"workspace": WS, "name": "clip", "parameters": {"pad_l": 30}}))
            assert abs(r2["size_mm"][0] - 30) < 0.01 and abs(size1[0] - 20.6) < 0.01
            assert json.loads((d / "clip.parameters.json").read_text())["pad_l"] == 30

            bad = await c.call_tool("model_build", {"workspace": WS, "name": "clip", "parameters": {"no_such": 1}})
            assert bad.is_error

            # Open the STEP it exported as a new design.
            (tmp_path / "workspaces" / WS / "sources" / "clip.step").write_bytes((d / "clip.step").read_bytes())
            o = _data(await c.call_tool("model_open", {"workspace": WS, "path": "sources/clip.step"}))
            assert o["valid"], o.get("problems")
            assert o["design"] == "clip_2"
            assert (tmp_path / "workspaces" / WS / "design" / o["design"] / f"{o['design']}.glb").is_file()

            ds = _data(await c.call_tool("model_designs", {"workspace": WS}))
            assert {"clip"} <= {x["name"] for x in ds["designs"]}

            log = (tmp_path / "workspaces" / WS / "log.jsonl").read_text().splitlines()
            assert any(json.loads(line).get("app") == "model" for line in log)
    anyio.run(go)
