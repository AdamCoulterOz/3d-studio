# Home Assistant

Config for the 3D printers on Adam's Home Assistant (runs as the `homeassistant`
container on ZimaOS, config at `/DATA/AppData/homeassistant/config`).
Copied from the live host on 2026-12-02. The live files are the ones HA uses; keep
these in step when you change either side.

| File here | Live location | What it is |
|---|---|---|
| `packages/ams2pro_adaptive_drying.yaml` | `config/packages/` | Automatic AMS 2 Pro filament drying: watches humidity, picks a plan from the loaded materials, starts and stops drying, and pauses itself for review if anything looks wrong. |
| `dashboards/filament-drying.json` | `.storage/lovelace.filament_drying` (dashboard `/filament-drying`) | The Filament Drying dashboard. |
| `dashboards/3d-printers.json` | `.storage/lovelace.3d_printers` (dashboard `/3d-printers`) | The 3D Printers dashboard, including the print queue and to-do list. |
| `automations/alert_printer.yaml` | one entry in `config/automations.yaml` (`id: alert_printer`) | Phone alert when a print finishes, fails, pauses or errors, with the camera picture. |

The dashboard files hold only the dashboard `config` (what the raw configuration
editor shows), not HA's storage wrapper. To push one back, paste it into the raw
configuration editor, or use `tools/ha-dashboard.py save <file> <dashboard>` (for example
`save home-assistant/dashboards/filament-drying.json filament-drying`).

## Entities it depends on

These come from the [ha-bambulab fork](https://github.com/AdamCoulterOz/ha-bambulab):

- X2D: `sensor.office_x2d_ams_1_drying_telemetry`, `button.office_x2d_printer_force_refresh`,
  `sensor.office_x2d_printer_print_queue` and its queue buttons, `todo.3d_printing_tasks`.
- A1 (alert automation): `sensor.office_bambu_a1_print_status`, `binary_sensor.office_bambu_a1_hms_errors`,
  `binary_sensor.office_bambu_a1_print_error`.
- Notifications go to `notify.mobile_app_adams_iphone`.

## Reading the live files

`packages/ams2pro_adaptive_drying.yaml` is mode 0600 root on the host, so read it through the container:
`ssh zimaos 'docker exec homeassistant cat /config/packages/ams2pro_adaptive_drying.yaml'`.
