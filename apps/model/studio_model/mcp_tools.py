"""The Model MCP tools."""

import functools
import inspect
import json
from pathlib import Path
from typing import Annotated, Any, Literal

import anyio
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.mcpserver.utilities.types import Image
from pydantic import Field

from .engine import Engine, design_guide, examples
from .workspace import FOLDERS, WorkspaceError, check_path

INSTRUCTIONS = (
    "Model is 3D Studio's code-CAD app: parametric build123d designs, measured and rendered, saved in a shared workspace "
    "and shown live in a web viewer. Read the model_design prompt (or model_guide) before a new design. "
    "Every call takes the workspace ID from the Workspace app. A design is a script with a literal P = {...} of named "
    "dimensions and build() returning a shape; model_build saves it in design/<name>/ with STL, STEP, renders and checks. "
    "Look at the perspective render (model_view) after every build. Give the person viewer_url to watch it in their browser. "
    "Slice and Print read the exported files from the same workspace by path; never move file bytes through the conversation."
)

WS = Annotated[str, Field(description="Workspace ID from the Workspace app, like headphone-stand-7k2p.")]
NAME = Annotated[str, Field(description="Design name: letters, digits, - and _, like shelf_bracket. Also its folder under design/.")]


def _tool_errors(fn):
    """WorkspaceError becomes a message the model can read; blocking work runs off the event loop."""
    @functools.wraps(fn)
    async def wrapper(*args, **kwargs):
        try:
            return await anyio.to_thread.run_sync(functools.partial(fn, *args, **kwargs))
        except WorkspaceError as e:
            raise ToolError(f"{e} ({e.code})") from e
    wrapper.__signature__ = inspect.signature(fn)
    return wrapper


def build_mcp(engine: Engine) -> MCPServer:
    mcp = MCPServer(name="studio-model", version="0.1.0", instructions=INSTRUCTIONS)

    @mcp.prompt(name="model_design", title="Parametric code-CAD design", description="How to design a printable part with model_build, and the cookbook by purpose. Read before a new design.")
    def model_design_prompt() -> str:
        return design_guide()

    @mcp.tool(title="Design guide", description="The same guidance as the model_design prompt, for clients without prompts: how to write a design, check it and judge it, plus the cookbook by purpose.")
    def model_guide() -> str:
        return design_guide()

    @mcp.tool(title="List workspace files", description="Files in a workspace by path, with size and SHA-256 when known. sources/ holds downloads and uploads, design/ Model's designs, slice/ sliced plates.")
    @_tool_errors
    def workspace_files(workspace: WS, folder: Annotated[Literal["sources", "design", "slice"] | None, Field(description="Only this folder.")] = None) -> dict:
        w = engine.ws.get(workspace)
        return {"workspace": w.id, "name": w.name, "files": engine.ws.files(workspace, folder), "designs": engine.designs(workspace)}

    @mcp.tool(title="Build a design", description=(
        "Build (or rebuild) a design: runs the script, exports STL, STEP and the viewer's GLB into design/<name>/, and returns "
        "measured size, volume, solid count, validity checks, bodies (gaps between solids, contact with the plate), problems, "
        "what was and was not checked, render paths and viewer_url. Send script for a new design or a rewrite; leave it out to "
        "rebuild the saved script, with parameters holding only the values to change. valid means only that the geometry is sound, "
        "never that it fits or prints."))
    @_tool_errors
    def model_build(
        workspace: WS, name: NAME,
        script: Annotated[str | None, Field(description="Python: literal P = {...} and build() returning a build123d Shape (or a trimesh.Trimesh in mesh mode).")] = None,
        parameters: Annotated[dict[str, Any] | None, Field(description="Overrides for names declared in P; saved values are kept.")] = None,
        inputs: Annotated[dict[str, str] | None, Field(description="Files the script reads, as {alias: workspace path}, e.g. {\"scan\": \"sources/scan.stl\"}; the script sees INPUTS[alias].")] = None,
        mode: Annotated[Literal["solid", "mesh"] | None, Field(description="solid: build123d B-rep with STL and STEP. mesh: a trimesh, STL only. Leave out to keep an existing design's mode (new designs are solid).")] = None,
        timeout_s: Annotated[int, Field(ge=10, le=900)] = 300,
    ) -> dict:
        return engine.build(workspace, name, script, parameters, inputs, mode, timeout_s)

    @mcp.tool(title="Open a file as a design", description=(
        "Open a STEP, STL, OBJ or 3MF from the workspace (for example a model Browse downloaded into sources/) as a new design, "
        "or a .py script as a design. It builds it, so you get its size, checks, renders and a viewer link. Edit it afterwards "
        "with model_build on the returned design name."))
    @_tool_errors
    def model_open(workspace: WS, path: Annotated[str, Field(description="Path in the workspace, like sources/bracket.step.")],
                   name: Annotated[str | None, Field(description="Design name; defaults to the file's name, numbered if that design exists. Naming an existing design replaces its script (the old one is kept in versions/).")] = None) -> dict:
        parts = check_path(path)
        src = engine.ws.resolve(workspace, path)
        if not src.is_file():
            raise WorkspaceError("NOT_FOUND", f"There is no file {path}.")
        stem = Path(parts[-1]).stem
        design = name
        if not design:
            # A new design: never take over one that already exists.
            base = "".join(c if c.isalnum() or c in "-_" else "_" for c in stem).strip("_-")[:60] or "design"
            design, n = base, 1
            while (engine.ws.design_dir(workspace, design) / f"{design}.py").exists():
                n += 1
                design = f"{base}_{n}"
        ext = Path(path).suffix.lower()
        if ext == ".py":
            return engine.build(workspace, design, src.read_text())
        if ext in (".step", ".stp"):
            script = ('"""Opened from ' + path + '"""\nfrom build123d import *\n\nP = {}\n\n\ndef build():\n'
                      '    return import_step(INPUTS["source"])\n')
            return engine.build(workspace, design, script, None, {"source": path}, "solid")
        if ext == ".3mf":
            script = ('"""Opened from ' + path + ' (a mesh: edit it with trimesh or manifold3d, or rebuild it in build123d)"""\n'
                      'P = {}\n\n\ndef build():\n'
                      '    return load_3mf("source")\n')
            return engine.build(workspace, design, script, None, {"source": path}, "mesh")
        if ext in (".stl", ".obj"):
            script = ('"""Opened from ' + path + ' (a mesh: edit it with trimesh or manifold3d, or rebuild it in build123d)"""\n'
                      'import trimesh\n\nP = {}\n\n\ndef build():\n'
                      '    return trimesh.load(INPUTS["source"], force="mesh")\n')
            return engine.build(workspace, design, script, None, {"source": path}, "mesh")
        raise WorkspaceError("NOT_SUPPORTED", "Model opens .step, .stp, .stl, .obj, .3mf and .py files.")

    @mcp.tool(title="List designs", description="The designs in a workspace, with whether each last built valid, its size and problems.")
    @_tool_errors
    def model_designs(workspace: WS) -> dict:
        return {"workspace": workspace, "designs": engine.designs(workspace), "viewer_url": engine.viewer_link(workspace)}

    @mcp.tool(title="Read a design's result", description="The full measured result of a design's last build (result.json) and its script, without rebuilding.")
    @_tool_errors
    def model_inspect(workspace: WS, name: NAME) -> dict:
        r = engine.result(workspace, name)
        script = engine.ws.design_dir(workspace, name) / f"{name}.py"
        return {**r, "script_text": script.read_text() if script.is_file() else None}

    @mcp.tool(title="Look at a design", description="A render of the design's last build, as a picture: perspective (default, the view to judge the form from), contact (all views on one sheet), or front, back, left, right, top, bottom.")
    @_tool_errors
    def model_view(workspace: WS, name: NAME,
                   view: Literal["perspective", "contact", "front", "back", "left", "right", "top", "bottom"] = "perspective") -> list:
        r = engine.result(workspace, name)
        rel = (r.get("renders") or {}).get(view)
        if not rel:
            raise WorkspaceError("NOT_FOUND", f"No {view} render for {name}.")
        p = engine.ws.resolve(workspace, rel)
        return [Image(path=p), f"{name} {view} | size {r.get('size_mm')} mm | valid {r.get('valid')} | problems {len(r.get('problems') or [])}"]

    @mcp.tool(title="Check a fit", description=(
        "Interference volume and minimum gap between two STL files in the workspace (a design and a reference such as a scan "
        "or a mating part), with the reference moved by an explicit rigid transform. Never rescales anything."))
    @_tool_errors
    def model_check_fit(
        workspace: WS,
        model: Annotated[str, Field(description="STL path in the workspace, like design/clip/clip.stl.")],
        reference: Annotated[str, Field(description="STL path of what it must fit, like sources/phone.stl.")],
        translation_mm: Annotated[list[float] | None, Field(min_length=3, max_length=3)] = None,
        rotation_deg: Annotated[list[float] | None, Field(min_length=3, max_length=3)] = None,
        clearance_mm: Annotated[float, Field(ge=0, le=50)] = 0.0,
    ) -> dict:
        transform = {}
        if translation_mm:
            transform["translation_mm"] = translation_mm
        if rotation_deg:
            transform["rotation_deg"] = rotation_deg
        return engine.check_fit(workspace, model, reference, transform, clearance_mm)

    @mcp.tool(title="Cookbook", description="Worked build123d designs by purpose. Without a name, lists them (name, title, use_for, pattern); with a name, returns its concept and full script to adapt.")
    def model_examples(name: str | None = None) -> dict:
        all_ = examples()
        if name is None:
            return {"examples": [{k: e[k] for k in ("name", "title", "use_for", "pattern", "modelled_on")} for e in all_],
                    "usage": "Choose by use_for, read that example, and adapt its form and pattern, never its sizes."}
        for e in all_:
            if e["name"] == name:
                return e
        raise ToolError(f"No example named {name}. Examples: {', '.join(e['name'] for e in all_)}.")

    @mcp.tool(title="build123d API", description="The signature and documentation of a build123d name (a class, function or method, like Box, fillet or Plane.XZ), to check arguments before writing code.")
    @_tool_errors
    def model_api(name: Annotated[str, Field(max_length=120, pattern=r"^[A-Za-z_][A-Za-z0-9_.]*$")]) -> dict:
        import build123d
        obj: Any = build123d
        for part in name.split("."):
            if part.startswith("_") or not hasattr(obj, part):
                raise WorkspaceError("NOT_FOUND", f"build123d has no {name}.")
            obj = getattr(obj, part)
        try:
            sig = str(inspect.signature(obj))
        except (TypeError, ValueError):
            sig = None
        doc = inspect.getdoc(obj) or ""
        return {"name": name, "signature": sig, "doc": doc[:8000], "version": build123d.__version__}

    @mcp.tool(title="Viewer link", description="The web link to watch a workspace's designs in 3D; give it to the person to open in their browser. It updates live after each build.")
    @_tool_errors
    def viewer_url(workspace: WS, name: Annotated[str | None, Field(description="Open on this design.")] = None) -> dict:
        engine.ws.get(workspace)
        link = engine.viewer_link(workspace, name)
        if not link:
            raise WorkspaceError("FEATURE_UNAVAILABLE", "The viewer address is not configured on this server.")
        return {"viewer_url": link}

    return mcp
