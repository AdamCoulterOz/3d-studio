# The setup

A setup is one description of a printer as it is, or as it will be when a job prints. Print owns it
and builds it from what the printer and the Bambu account report and from the hardware recorded as
owned (`apps/print/src/setup/model.ts`). Slice reads it from Print and slices for it
(`apps/slice/gateway/setup_plan.py`). Agents pass a printer name or a change; they never copy a
setup's facts between apps.

```json
{
  "printer": "X2D",
  "model": "x2d",
  "build_plate": "textured_pei",
  "nozzles": [
    { "nozzle": "left",  "role": "main", "drive": "direct", "diameter_mm": 0.4, "material": "hardened_steel", "flow": "standard" },
    { "nozzle": "right", "role": "auxiliary", "drive": "bowden", "diameter_mm": 0.4, "material": "hardened_steel", "flow": "standard" }
  ],
  "sources": [
    { "source": "ams1.slot4", "feeds": ["left"], "state": "ready",
      "reel": { "reel_id": "...", "material": "PLA", "product": "PLA Matte", "product_id": "GFA01", "colour": "#F99963", "remaining_g": 640 } },
    { "source": "external.left", "feeds": ["left"], "state": "unknown", "reel": null }
  ],
  "observed_at": "2026-12-06T05:31:00.000Z"
}
```

## Names

| Thing | Name | Values |
|---|---|---|
| A nozzle | `nozzle` | `left`, `right` as seen from the front of the printer; `main` on a one-nozzle printer |
| Its job | `role` | `main`, `auxiliary` |
| Its size | `diameter_mm` | 0.2, 0.4, 0.6, 0.8 |
| What it is made of | `material` | `hardened_steel`, `stainless_steel`, `brass`, `tungsten_carbide` |
| Its flow type | `flow` | `standard`, `high_flow`, `hybrid`, `tpu_high_flow`, `e3d_high_flow`, `extra_high_flow` |
| The build plate | `build_plate` | `textured_pei`, `smooth_pei`, `engineering`, `cool`, `supertack` |
| Where filament comes from | `source` | `ams1.slot1` to `ams4.slot4`, `ams_ht1` and up, `external.left`, `external.right`, `external` |
| What a source can feed | `feeds` | nozzle names, as the printer is wired now |
| A source's state | `state` | `ready`, `empty`, `drying`, `busy` (feeding the running print), `unknown` |
| A reel | `reel_id` | its ID in the account filament library, or null for a reel the library does not know |

A value Print cannot tell is `unknown`. A setup never says where a fact came from.

## Views

Print's `printer_setup` answers three questions with this shape:

- `view: current`: the printer now.
- `view: possible`: what the person owns that it could be given: build plates, hotend sizes per
  nozzle, sources, and every library reel with the source it is loaded in.
- `change`: a planned setup. Only what differs is named (`build_plate`, `nozzles`, `sources`). The
  reply is the whole planned setup, or `reasons`, each with `field`, `value` and `expected`.

## Who uses it

- Slice: `slice_open {workspace, setup}` takes a printer name or `{printer, change}`, asks Print for
  the setup and puts a new workspace on it. The setup is kept with the slicer workspace.
- Print: `plate_check` and `queue_add` check a sliced plate with one validator
  (`apps/print/src/setup/validate.ts`). Reasons name the `field`, the `file` value and the `setup`
  value in these names.
