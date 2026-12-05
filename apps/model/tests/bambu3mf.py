"""A small 3MF laid out the way Bambu Studio and MakerWorld write them: the build points at
objects whose meshes live in separate files under 3D/Objects/ (the 3MF production extension),
with Bambu's settings and plate files beside them."""
import zipfile
from pathlib import Path

CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"


def _cube_mesh(size: float) -> str:
    s = size
    v = [(0, 0, 0), (s, 0, 0), (s, s, 0), (0, s, 0), (0, 0, s), (s, 0, s), (s, s, s), (0, s, s)]
    t = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4),
         (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)]
    vs = "".join(f'<vertex x="{x}" y="{y}" z="{z}"/>' for x, y, z in v)
    ts = "".join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in t)
    return f"<mesh><vertices>{vs}</vertices><triangles>{ts}</triangles></mesh>"


def write_bambu_3mf(path: Path, sizes=(20.0, 10.0)) -> Path:
    objects_xml, items, comps = [], [], []
    for i, s in enumerate(sizes, start=1):
        objects_xml.append(f'<object id="{i}" p:UUID="0000000{i}-61cb-4c03-9d28-80fed5dfa1dc" type="model">{_cube_mesh(s)}</object>')
    sub = (f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="{CORE}" '
           f'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="{PROD}" requiredextensions="p">'
           f'<metadata name="BambuStudio:3mfVersion">1</metadata><resources>{"".join(objects_xml)}</resources><build/></model>')
    for i, s in enumerate(sizes, start=1):
        oid = 100 + i
        comps.append(f'<object id="{oid}" p:UUID="0000010{i}-81cb-4c03-9d28-80fed5dfa1dc" type="model"><components>'
                     f'<component p:path="/3D/Objects/object_1.model" objectid="{i}" p:UUID="0001000{i}-b206-40ff-9872-83e8017abed1" '
                     f'transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components></object>')
        items.append(f'<item objectid="{oid}" p:UUID="0000200{i}-b1ec-4553-aec9-835e5b724bb4" '
                     f'transform="1 0 0 0 1 0 0 0 1 {100 + 40 * i} 128 0" printable="1"/>')
    root = (f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="{CORE}" '
            f'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="{PROD}" requiredextensions="p">'
            f'<metadata name="Application">BambuStudio-02.03.00.70</metadata><metadata name="BambuStudio:3mfVersion">1</metadata>'
            f'<metadata name="Title">Test tray</metadata><resources>{"".join(comps)}</resources>'
            f'<build p:UUID="2c7c17d8-22b5-4d84-8835-1976022ea369">{"".join(items)}</build></model>')
    ct = ('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
          '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
          '<Default Extension="png" ContentType="image/png"/><Default Extension="gcode" ContentType="text/x.gcode"/></Types>')
    rels = ('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
    model_rels = ('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                  '<Relationship Target="/3D/Objects/object_1.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", ct)
        z.writestr("_rels/.rels", rels)
        z.writestr("3D/3dmodel.model", root)
        z.writestr("3D/_rels/3dmodel.model.rels", model_rels)
        z.writestr("3D/Objects/object_1.model", sub)
        z.writestr("Metadata/project_settings.config", '{"printer_model": "Bambu Lab X1 Carbon"}')
        z.writestr("Metadata/model_settings.config", '<?xml version="1.0" encoding="UTF-8"?>\n<config><plate><metadata key="plater_id" value="1"/></plate></config>')
        z.writestr("Metadata/plate_1.png", b"\x89PNG\r\n\x1a\n")
    return path
