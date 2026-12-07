"""Makes the GLB the web viewer shows, from a build's STEP (faces, edges and
vertices, so they can be picked) or, for a mesh design, from its STL.

    python -I -B viewer.py <step-or-stl> <out.glb> <name>

A design whose parts have colours of their own gets one mesh per part, each in its colour.
"""
import json
import os
import struct
import sys

os.environ["YACV_DISABLE_SERVER"] = "1"


def _chunks(glb):
    """(JSON, binary chunk) of a GLB."""
    length = struct.unpack_from("<I", glb, 12)[0]
    gltf, rest = json.loads(glb[20:20 + length]), glb[20 + length:]
    size = struct.unpack_from("<I", rest, 0)[0] if len(rest) >= 8 else 0
    return gltf, bytes(rest[8:8 + size])


def join(glbs):
    """Several one-buffer GLBs as one: every mesh kept, each under its own node."""
    out = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": []}], "nodes": [], "meshes": [], "accessors": [], "bufferViews": [], "buffers": [{}]}
    binary = bytearray()
    for glb in glbs:
        gltf, chunk = _chunks(glb)
        if any(key in gltf for key in ("images", "textures", "skins", "animations")) or len(gltf.get("buffers", [])) > 1:
            raise ValueError("a GLB this can't join")
        binary += b"\0" * (-len(binary) % 4)
        views, accessors, meshes, nodes = len(out["bufferViews"]), len(out["accessors"]), len(out["meshes"]), len(out["nodes"])
        for view in gltf.get("bufferViews", []):
            out["bufferViews"].append({**view, "buffer": 0, "byteOffset": view.get("byteOffset", 0) + len(binary)})
        for acc in gltf.get("accessors", []):
            if "sparse" in acc:
                raise ValueError("a GLB this can't join")
            out["accessors"].append({**acc, "bufferView": acc["bufferView"] + views} if "bufferView" in acc else dict(acc))
        for mesh in gltf.get("meshes", []):
            prims = []
            for prim in mesh.get("primitives", []):
                prim = {key: value for key, value in prim.items() if key != "material"}
                prim["attributes"] = {key: value + accessors for key, value in prim["attributes"].items()}
                if "indices" in prim:
                    prim["indices"] += accessors
                prims.append(prim)
            out["meshes"].append({**mesh, "primitives": prims})
        for node in gltf.get("nodes", []):
            node = dict(node)
            if "mesh" in node:
                node["mesh"] += meshes
            if "children" in node:
                node["children"] = [child + nodes for child in node["children"]]
            out["nodes"].append(node)
        scenes = gltf.get("scenes") or [{"nodes": list(range(len(gltf.get("nodes", []))))}]
        out["scenes"][0]["nodes"] += [root + nodes for root in scenes[gltf.get("scene", 0)].get("nodes", [])]
        binary += chunk
    binary += b"\0" * (-len(binary) % 4)
    out["buffers"][0]["byteLength"] = len(binary)
    text = json.dumps(out, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    body = struct.pack("<I4s", len(text), b"JSON") + text + struct.pack("<I4s", len(binary), b"BIN\0") + bytes(binary)
    return struct.pack("<4sII", b"glTF", 2, 12 + len(body)) + body


def _parts(shape):
    """The shape's parts, each carrying the colour that applies to it (its own, or the nearest one above it)."""
    def walk(node, colour):
        colour = getattr(node, "color", None) or colour
        children = list(getattr(node, "children", None) or [])
        if not children:
            yield node, colour
        for child in children:
            yield from walk(child, colour)
    return list(walk(shape, None))


def step_glb(src, name):
    from build123d import import_step
    from yacv_server import yacv
    shape = import_step(src)
    parts = _parts(shape)
    if len(parts) > 200 or not any(colour is not None for _, colour in parts):
        yacv.show(shape, names=name)
        return yacv.export(name)[0]
    glbs = []
    for i, (part, colour) in enumerate(parts):
        part.color = colour
        yacv.show(part, names=f"{name}-part-{i}")
        glbs.append(yacv.export(f"{name}-part-{i}")[0])
    return join(glbs)


def main():
    src, out, name = sys.argv[1], sys.argv[2], sys.argv[3]
    if src.lower().endswith(".step"):
        with open(out, "wb") as f:
            f.write(step_glb(src, name))
    else:
        import trimesh
        trimesh.load(src, force="mesh").export(out, file_type="glb")


if __name__ == "__main__":
    main()
