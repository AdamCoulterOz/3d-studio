# Usage: build-printer-dashboards.py [--from-file printers.json]
# Rebuilds the per-printer parts of home-assistant/dashboards/3d-printers.json and
# ams-drying.json from the printers and AMS units Home Assistant has right now, so a
# printer added to the Bambu account gets its own section with no hand editing.
#
# The first per-printer section (and the first AMS card) in each file is the template:
# its entity prefix is swapped for each printer's (or AMS unit's). Everything else in
# the files is kept as it is. Push the result with tools/ha-dashboard.py save.
#
# Reads HA through tools/ha-socks-forward.py (http://127.0.0.1:18123, override with
# HA_DASH_URL) and HA_TOKEN. --from-file reads the lists from a JSON file instead
# ({"printers": [...], "ams": [...]} as printed by --dump), for testing.
import copy, json, os, re, sys, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "home-assistant" / "dashboards"

# One JSON object per line for each printer and AMS unit, so any name is safe.
TEMPLATE = """{%- for d in integration_entities('bambu_lab') | map('device_id') | reject('none') | unique -%}
{%- set q = device_entities(d) | select('match', 'sensor\\..*_print_queue$') | first | default('') -%}
{%- set m = device_entities(d) | select('match', 'select\\..*_drying_mode$') | first | default('') -%}
{%- if q %}{{ {'kind': 'P', 'prefix': q[7:-12], 'name': device_attr(d, 'name_by_user') or device_attr(d, 'name')} | tojson }}
{% endif -%}
{%- if m %}{%- set p = device_attr(d, 'via_device_id') -%}{{ {'kind': 'A', 'prefix': m[7:-12], 'printer': (device_attr(p, 'name_by_user') or device_attr(p, 'name')) if p else '', 'model': device_attr(d, 'model')} | tojson }}
{% endif -%}
{%- endfor -%}"""


def read_ha():
    url = os.environ.get("HA_DASH_URL", "http://127.0.0.1:18123") + "/api/template"
    req = urllib.request.Request(url, data=json.dumps({"template": TEMPLATE}).encode(), method="POST",
                                 headers={"Authorization": "Bearer " + os.environ["HA_TOKEN"], "Content-Type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    printers, ams = [], []
    for line in opener.open(req, timeout=30).read().decode().splitlines():
        if not line.strip(): continue
        item = json.loads(line)
        kind = item.pop("kind")
        (printers if kind == "P" else ams).append(item)
    return {"printers": printers, "ams": ams}


def in_file_order(items, text):
    """Items already on the dashboard keep their place; new ones follow, by name."""
    def key(item):
        at = text.find("." + item["prefix"] + "_")
        return (at < 0, at, item.get("name") or item.get("printer", ""), item["prefix"])
    return sorted(items, key=key)


def swap(node, old, new):
    """The node with every entity id using prefix `old` moved to prefix `new`."""
    text = json.dumps(node)
    text = re.sub(r"(?<=\.)" + re.escape(old) + r"(?=_)", new, text)
    return json.loads(text)


def printer_prefix(section):
    m = re.search(r"sensor\.(\w+?)_print_queue\b", json.dumps(section))
    return m.group(1) if m and m.group(1) != "3d" else None


def build_printers(dashboard, printers):
    view = dashboard["views"][0]
    sections = view["sections"]
    at = [i for i, s in enumerate(sections) if printer_prefix(s)]
    if not at: raise SystemExit("3d-printers.json has no per-printer section to use as the template")
    template, old = sections[at[0]], printer_prefix(sections[at[0]])
    built = []
    for printer in printers:
        section = swap(copy.deepcopy(template), old, printer["prefix"])
        for card in section["cards"]:
            if card.get("type") == "heading": card["heading"] = printer["name"]
        built.append(section)
    view["sections"] = sections[:at[0]] + built + [s for i, s in enumerate(sections) if i > at[0] and i not in at]


def ams_prefix(card):
    m = re.search(r"select\.(\w+?)_drying_mode\b", json.dumps(card))
    return m.group(1) if m else None


def build_ams(dashboard, units):
    view = dashboard["views"][0]
    cards = view["cards"]
    at = [i for i, c in enumerate(cards) if c.get("type") == "vertical-stack" and ams_prefix(c)]
    if not at: raise SystemExit("ams-drying.json has no AMS card to use as the template")
    template, old = cards[at[0]], ams_prefix(cards[at[0]])
    built = []
    for unit in units:
        title = f"{unit['printer']}: {unit['model']}" if unit["printer"] else unit["model"]
        card = swap(copy.deepcopy(template), old, unit["prefix"])
        for inner in card["cards"]:
            if "title" in inner: inner["title"] = title
        built.append(card)
    rest = [c for i, c in enumerate(cards) if i > at[0] and i not in at]
    for card in rest:
        if card.get("type") == "history-graph":
            card["entities"] = [{"entity": f"sensor.{u['prefix']}_absolute_humidity",
                                 "name": f"{u['printer']}: {u['model']}" if u["printer"] else u["model"]} for u in units]
    view["cards"] = cards[:at[0]] + built + rest


def main():
    args = sys.argv[1:]
    if args[:1] == ["--dump"]:
        print(json.dumps(read_ha(), indent=1)); return
    found = json.load(open(args[1])) if args[:1] == ["--from-file"] else read_ha()
    if not found["printers"]: raise SystemExit("Home Assistant reported no printers with a print queue; nothing changed")
    for name, build, key in (("3d-printers.json", build_printers, "printers"), ("ams-drying.json", build_ams, "ams")):
        path = ROOT / name
        dashboard = json.loads(path.read_text())
        if not found[key]:
            # Keep the file (and its template card) rather than leave stale cards with no warning.
            print(f"{name}: Home Assistant reported no {key}; left unchanged. Remove the old cards by hand if they are gone.", file=sys.stderr)
            continue
        build(dashboard, in_file_order(found[key], path.read_text()))
        path.write_text(json.dumps(dashboard, indent=2, ensure_ascii=False) + "\n")
        print(f"{name}: {len(found[key])} {key}", file=sys.stderr)


if __name__ == "__main__":
    main()
