"""Makes the GLB the web viewer shows, from a build's STEP (faces, edges and
vertices, so they can be picked) or, for a mesh design, from its STL.

    python -I -B viewer.py <step-or-stl> <out.glb> <name>
"""
import os
import sys

os.environ["YACV_DISABLE_SERVER"] = "1"


def main():
    src, out, name = sys.argv[1], sys.argv[2], sys.argv[3]
    if src.lower().endswith(".step"):
        from build123d import import_step
        from yacv_server import yacv
        yacv.show(import_step(src), names=name)
        glb, _ = yacv.export(name)
        with open(out, "wb") as f:
            f.write(glb)
    else:
        import trimesh
        trimesh.load(src, force="mesh").export(out, file_type="glb")


if __name__ == "__main__":
    main()
