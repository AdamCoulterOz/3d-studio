# Home Assistant

Config for the 3D printers on Adam's Home Assistant (runs as the `homeassistant`
container on ZimaOS, config at `/DATA/AppData/homeassistant/config`).
Copied from the live host on 2026-12-02. The live files are the ones HA uses; keep
these in step when you change either side.

| File here | Live location | What it is |
|---|---|---|
| `packages/ams2pro_adaptive_drying.yaml` | retired: `config/packages-disabled/` (not loaded) since 2026-12-02 | Old automatic AMS 2 Pro filament drying, replaced by drying in the printer service: watches humidity, picks a plan from the loaded materials, starts and stops drying, and pauses itself for review if anything looks wrong. |
| `dashboards/filament-drying.json` | `.storage/lovelace.filament_drying` (dashboard `/filament-drying`, hidden from the sidebar) | The old Filament Drying dashboard, for the retired package. |
| `dashboards/ams-drying.json` | `.storage/lovelace.ams_drying` (dashboard `/ams-drying`) | Drying run by the printer service: per-AMS mode, absolute humidity set point, what it is doing and why, desiccant health, and the tasks list. Replaced the package and the Filament Drying dashboard on 2026-12-02. |
| `dashboards/3d-printers.json` | `.storage/lovelace.3d_printers` (dashboard `/3d-printers`) | The 3D Printers dashboard, including the print queue and to-do list. |
| `automations/alert_printer.yaml` | one entry in `config/automations.yaml` (`id: alert_printer`) | Phone alert when a print finishes, fails, pauses or errors, with the camera picture. |

The dashboard files hold only the dashboard `config` (what the raw configuration
editor shows), not HA's storage wrapper. To push one back, paste it into the raw
configuration editor, or use `tools/ha-dashboard.py save <file> <dashboard>` (for example
`save home-assistant/dashboards/filament-drying.json filament-drying`).

The per-printer sections of `3d-printers.json` and the per-AMS cards of `ams-drying.json` are
built from what Home Assistant has, not written by hand: run `tools/build-printer-dashboards.py`
(with `tools/ha-socks-forward.py` running and `HA_TOKEN` set) after a printer joins the Bambu
account, then save both dashboards. The first per-printer section and the first AMS card are the
templates; edit those to change every printer's or unit's layout.

## Entities it depends on

These come from the [ha-bambulab fork](https://github.com/AdamCoulterOz/ha-bambulab) and, for the
print queue and AMS drying, from the [studio integration](#the-studio-integration-custom_componentsstudio):

- X2D: `sensor.office_x2d_ams_1_drying_telemetry`, `button.office_x2d_printer_force_refresh`,
  `sensor.office_x2d_printer_print_queue` and its queue buttons, `todo.3d_printing_tasks`.
- AMS drying (`ams-drying.json`): `select.<ams>_drying_mode`, `number.<ams>_humidity_set_point`, `number.<ams>_keep_dry_temperature`,
  `number.<ams>_keep_dry_margin`, `number.<ams>_keep_dry_longest_run`, `sensor.<ams>_absolute_humidity`, `sensor.<ams>_drying`,
  `sensor.<ams>_desiccant`, where `<ams>` is `office_x2d_ams_1` (AMS 2 Pro) or `office_x2d_20p8bj682901354_ams_128` (AMS HT).
- Alert automation: no fixed entities. It listens to the integration's `bambu_lab_event` events
  (print finished, failed, paused, printer error, print error) for every printer, then finds that
  printer's task name and camera (`camera.*`, or the A1's `image.*_camera`) from its device.
  The pause alert needs `event_print_paused`, added in the ha-bambulab fork.
- Notifications go to `notify.mobile_app_adams_iphone`.

## Reading the live files

`packages/ams2pro_adaptive_drying.yaml` is mode 0600 root on the host, so read it through the container:
`ssh zimaos 'docker exec homeassistant cat /config/packages-disabled/ams2pro_adaptive_drying.yaml'`.

## The studio integration (`custom_components/studio`)

The print queue and AMS drying entities come from this repository's own small integration,
**3D Studio** (domain `studio`), not from ha-bambulab. It listens for the Print app's
`bambu_lab_print_queue` and `bambu_lab_ams_drying` events, shows them as entities on the
Bambu Lab integration's printer and AMS devices, and fires the command events the Print app
listens for. It never talks to a printer. It adds:

- per printer: `sensor.<printer>_print_queue` and the queue buttons (ready, use loaded, pause,
  resume, skip, retry, maintenance done);
- per AMS the Print app reports: drying mode (select), set point and keep-dry settings (numbers),
  absolute humidity, drying and desiccant (sensors);
- once: `todo.3d_printing_tasks` and `sensor.3d_print_queue`.

These entities used to come from the ha-bambulab fork. On setup the integration moves their
registry entries over, so entity IDs, names and history stay the same. It only moves an entity
the Bambu Lab integration no longer provides.

Tests: `python -m pytest tests` in this folder, with `homeassistant` and `pytest` installed (CI
runs them on two Home Assistant versions).

### Deploying it

1. Copy `custom_components/studio` to `/config/custom_components/studio` (the config folder is
   owned by root, so write through the container, for example
   `tar -C custom_components -c studio | ssh zimaos docker exec -i homeassistant tar -C /config/custom_components -x`).
2. Remove the queue and drying parts from the live `bambu_lab` overlay (below) in the same change.
3. Restart Home Assistant, then add the **3D Studio** integration once (Settings, Devices and
   services, Add integration). The entities stay unavailable for up to three minutes, until the
   Print app sends its first snapshots.

## The ha-bambulab custom component

The live integration at `config/custom_components/bambu_lab` is an overlay build: it is
not a plain checkout of the fork, so do not replace the whole folder. Until the studio
integration is deployed it also holds the print queue and drying parts, copied in file by file
from the fork: `print_queue.py`, `print_queue_feed.py`, `print_queue_overview.py`, `todo.py`,
`drying.py`, `drying_feed.py`, plus hooks in `const.py` (the `todo` platform), `sensor.py`,
`button.py`, `number.py` and `select.py`. Deploying the studio integration removes those files
and hooks again.

The folder is owned by root, so write through the container
(`docker exec -i homeassistant tee /config/custom_components/bambu_lab/<file>`), then restart
Home Assistant. Backups of what was replaced are on the host under
`/DATA/AppData/homeassistant-backups/`.

The Print app and the studio integration must agree on the queue and drying events: deploy both
together when the event fields change, Home Assistant first when a new status is added.

The 3D Printers dashboard here is the same view as the fork's example
`docs/print-queue-dashboard.yaml`, with this house's entity names filled in for both printers.
