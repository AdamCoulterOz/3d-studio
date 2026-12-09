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
| What a reel is | `product` | the library's name for a library reel; else the maker's name for its `product_id` ("Bambu Lab PLA Matte"); else what the printer reports, which may be only the material |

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
  `slice_open` on a workspace opened before, with or without `setup`, replies with the kept `setup`
  and `filaments` (which number is which source) and changes nothing. `slice_close` replies
  `closed` and `checkpointed`; `unfinished_outcome: unknown` is there only when no checkpoint was made.
- Slice: `slice_set_setup {workspace, setup}` moves an open workspace to another setup of the same
  machine (build plate, nozzle material and flow, loaded reels) and replaces the kept setup. Slice
  reads the machine the project is on now; another printer model or nozzle size is a move (below).
  The two nozzles may have different sizes: Slice uses the left (first extruder) size's printer preset
  and writes each nozzle's own size (`nozzle_diameter 0.6,0.4`). A change of the right nozzle's size
  alone keeps the preset and the project's filaments.
  `changed_filaments` are the filament numbers whose product, colour, reel, source or nozzle is now
  different; `unused_filaments` are numbers the new setup no longer loads, which stay in the project.
- Slice: `slice_assign` names a filament by its number or by its `source`, using the kept setup, and
  refuses a source name when the project no longer holds that setup's filament on that number.
- Slice: `slice_ready_plates` has Print's `plate_check` check each saved plate for the kept setup's
  `printer`.
- Print: `plate_check` and `queue_add` check a sliced plate with one validator
  (`apps/print/src/setup/validate.ts`). Reasons name the `field`, the `file` value and the `setup`
  value in these names.
- Print: `plate_check` without `printer` uses the only configured printer, or, with several, the one
  configured printer whose model the plate was sliced for. With none or several of that model it
  asks for `printer`. `sliced_for.nozzles` lists `left` before `right`, as a setup does.
- Print: `queue_add` jobs and `queue_edit` take `print_options`, the choices of Bambu Studio's Send
  dialog: `bed_leveling`, `flow_calibration`, `nozzle_offset_calibration` (`auto`, `on`, `off`) and
  `vibration_calibration`, `timelapse` (true or false). One left out is decided as that dialog would.
  `queue_edit` merges with what the job has, and refuses once the job is starting or printing.
- Print: a plate of a sliced file is `plate`, counted from 1, in `plate_check`, `queue_add`,
  `queue_edit` and each job the queue tools return. The old `plate_index` (from 0) is refused with
  a message that names `plate`.
- Slice: `slice_add_models {workspace, paths}` adds workspace files to the project by their
  workspace paths and answers the slicer's STEP import prompt with its defaults; the reply lists
  what it answered under `answered`. No server path is passed in or returned.
- Slice: the slicer's own tools for filament slots and colours, installing printers and filaments,
  syncing, importing and exporting presets, and saving or exporting to a server path are not in
  Slice's tool list (`UNLISTED_NATIVE` in `apps/slice/gateway/protocol.py`); `tool_call` still runs
  one. `preset_select` with `type: printer` is refused and names `slice_set_setup`, which moves a
  project without losing its filaments.
- Slice: `slice_set_setup` keeps each still-loaded source on its filament number; a newly loaded
  source takes the lowest number nothing holds.
- Slice: `slice_ready_plates` adds to Print's `sliced_for.filaments` the `source`, `reel_id` and
  product `name` the kept setup planned for each filament number (left alone when the file's material
  or colour is not that setup's), and adds to `differs_from_now` one
  `{field: "sources.reel", source, current, needed}` for each such source that holds another reel, or
  none, on the printer now; when the printer's reels could not be read in time, the plate carries a
  `note` saying so instead. Print's own `plate_check` reads only the file and reports neither.
- Slice: `slice_set_setup` with a setup for another printer model or nozzle size moves the project: it
  records what each object, part and the project's supports print with, switches the slicer's printer
  (printer changes dropped, process changes transferred), loads the new setup's filaments and puts each
  use back on the matching filament (same reel, else product and colour, by product code where both
  have one and by name otherwise, else material and colour, else material). The slicer's own offer to
  change support settings while supports are put back is declined. The reply has `moved {from, to}`, `process_preset`, `reassigned`, `unmatched`,
  `outside_bed` and `move_notes` in place of `changed_filaments` and `unused_filaments`. A move that
  stops part way keeps its record and is finished by the same call. The same holds for a project
  opened from a file made for another machine.
- Slice: a workspace that was opened without a setup (by `printer_model` and `nozzle`, or before setups
  existed) takes one with `slice_set_setup`. Its project's own filaments are matched to the setup's by
  material, product and colour, as in a move, and every object, part and support is put on the match.
- Slice: a one-nozzle printer's `nozzle_type` is set from the setup whatever the slicer calls its variants.
- Slice: `slice_recipes` lists recipes; `slice_recipe {workspace, recipe, options}` sets the group of
  process settings a recipe stands for (`apps/slice/gateway/recipes.py`). It refuses when the
  project's materials do not suit the recipe. A setting the project already changed to another value is
  a conflict: nothing is set and `conflicts` is returned until `options.on_conflict` is `overwrite` or
  `keep_existing`. The reply has `applied`, `set`, `kept` and `dialogs_answered`.
  `support_interface_contact` takes `options.interface`, a filament number or a `source`; that filament
  always becomes the interface filament and is never a conflict.
  A project with no top interface layers (`support_interface_top_layers` 0) gets 2: that is never kept either.
  While the slicer is still applying the settings the reply is `applied: false` with the `job` to wait for.
  A recipe sets the project's settings and is refused while an object has its own value for one of them.
  It checks every object of the project, and refuses an interface filament of the same material as a part.
- Slice: `slice_open` while another workspace is open is refused with that workspace's ID: the slicer
  holds one workspace at a time.
