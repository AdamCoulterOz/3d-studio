# Print

Runs the home Bambu printers (X2D and A1) for 3D Studio: status, camera, AMS and drying, the print
queue, and printing. MCP at `https://mcp.adamcoulter.au/print`.

Print has two parts:

- **The printer engine** is the [bambu-printer-mcp](https://github.com/AdamCoulterOz/bambu-printer-mcp)
  fork: account sign-in, signed controls, camera, several named printers, file inspection and printing.
  This app installs it as an npm dependency pinned to one commit (`package.json` and
  `package-lock.json`).
- **This folder** adds what only this studio needs, as one engine extension (`src/studio.ts`): the
  print queue, automatic AMS drying, their Home Assistant link, and taking plates from 3D Studio
  workspaces (`src/studio-files.ts`, read-only, checked against the workspace log). It also keeps the
  engine's own file workspaces, CAD, mesh editing and slicing tools off Print's endpoint
  (`src/scope.ts`), since those jobs belong to the Workspace, Model and Slice apps. The extension reaches the printers
  only through the engine's public methods (`callTool`, `readTool`, `printers`, `sendPrintCommand`),
  so a queued print passes the same checks as one a person asks for.

| Path | What it is |
| --- | --- |
| `src/index.ts` | Starts the engine with the studio extension. |
| `src/scope.ts` | The engine tools, prompts and guides Print does not offer, and Print's instructions to agents. |
| `src/studio-files.ts` | `studio_take_file`: copies a plate out of a 3D Studio workspace and checks its SHA-256. |
| `src/studio.ts`, `src/annotations.ts` | The extension: its tools, background work and tool hints. |
| `src/queue/`, `src/drying/` | The print queue and AMS drying. |
| `src/web.ts` | The web API for 3D Studio's Print and Printers screens, on `WEB_PORT`: what each printer is doing, the queue, and the ready, pause and resume presses (which go through the queue's own checks). See [the web APIs contract](../../docs/contracts/web-apis.md). Camera pictures come from `src/camera.ts` (the account route first, then the home network); `PRINT_WEB_CAMERA=0` turns them off. |
| `test/` | `npm test` builds and runs them, including one run of the whole server over stdio. |
| `app.yaml` | The lab-app record, including the agent guide (`mcp.guide`). |
| `Dockerfile` | The image lab-app builds from `REPO`, `REF` and `DIR`. |

To move to a newer engine, change the commit in `package.json` and run `npm install`.

## Print queue

Each configured printer has its own print queue. Agents slice and queue plates ahead of time; the queue then gets a person to prepare the printer when each job reaches the front, and starts the print only after they confirm.

It is off until `BAMBU_QUEUE_DIR` names a private directory. One process owns the queue file, so run one copy of this app.

**What a job is.** One plate of one sliced 3MF, printed `quantity` times, for one printer. `queue_add` takes several jobs at once, from one project or many. Each job names its plate by 3D Studio workspace and path (`studio_workspace`, `studio_path`); the queue keeps its own checked copy, so changing or deleting the workspace file later changes nothing.

**A printer's setup.** `printer_setup` reads a printer into one typed shape (`src/setup/model.ts`): nozzles named `left` or `right` as seen from the front (`main` on a one-nozzle printer) with their role, size, material and flow; the build plate; and each filament `source` (`ams1.slot4`, `ams_ht1`, `external.left`) with the nozzles it feeds, its state and the reel on it. `view: possible` adds what the person owns, and `change` returns a planned setup or typed reasons it cannot exist. Which side a printer's nozzle numbers are on, which nozzle is the main one, and which nozzle each AMS unit feeds come from the printer engine (`bambu-printer-mcp`), so Print holds no per-model table. A value the printer does not report is `unknown`.

**One validator.** `plate_check` and `queue_add` run the same check of a sliced plate (`src/setup/validate.ts`): the file's own inspection, then the hotends and build plates owned and the nozzles fitted. Only the nozzles the plate prints with are checked: a left-only plate sliced with 0.6 mm on both nozzles needs one 0.6 mm hotend, on the left, and the right may hold any. Each reason names the field, the file's value and the setup's value. A difference from the printer as it is now (another hotend size, another build plate) is not a refusal; it is listed as something the person changes before the print.

**Planning a slice.** `get_print_capabilities` gives an agent one answer per printer: build volume, nozzle count and sizes, temperature limits, the slicer's printer preset names, the hotends, plates and accessories recorded as owned, what is loaded now, due maintenance, and every reel in the Bambu account filament library whether it is loaded or not. An agent can then slice for any setup the printer could be given, not only the one it is in today. `printer_equipment` records the owned hardware a printer cannot report (spare hotends, extra plates, glue, add-ons).

**Adding a job.** The plate must already be sliced. `queue_add` inspects it exactly as `inspect_print_file` does, against the target printer's model and limits, and against the hotends and plates recorded as owned. It then reads the printer and compares the nozzle material and flow variant the plate was sliced for with the nozzle fitted, the same comparison a print makes, so a job that could never start is refused when it is added and not after the printer has been prepared. A file that fails, or a printer that cannot be read for that comparison, is refused and nothing is queued. Filaments and the bed do not have to be ready yet.

**At the front of the queue.** When the printer is idle or finished, the queue works out what the person has to do: clear the bed, do any due maintenance, fit a different hotend or plate, apply glue where the plate and material call for it, and load each filament that is not in the printer (it says whether the library has a reel). It sends that list as a phone notification through Home Assistant, with **Ready**, **Use what is loaded** and **Pause queue** buttons.

**After the person confirms** (the notification button, the Home Assistant button, or `queue_confirm_ready` from an agent they asked), the queue reads the printer again, matches each of the job's filaments to a loaded tray, and starts the print through the engine's `print_3mf`, so every queued print passes the same fresh identity, nozzle, material, idle and error checks as any other. If a filament is still missing, or the check refuses, nothing is sent and the person is told what is left. **Use what is loaded** lets a loaded filament of the same material stand in for another colour or product; a different material never stands in, and the job has to be sliced again (replace its file with `queue_edit`).

**Prints started elsewhere.** The queue reads each printer on every pass, also with nothing queued. A printer that is running a print the queue did not start shows as `printer_busy`, and every queue status carries `printer_state`. A queued job waits for that print to finish before the queue asks for anything.

**Copies and the next job.** A copy counts as printed only after the printer was seen working on it and then reported `FINISH`. The queue then asks again before the next copy or job, because only a person can clear the bed. A failed print, a start that never shows on the printer, or a start whose outcome is unknown stops the queue with `needs_attention`; it is never retried automatically. `queue_control` offers `retry`, `mark_started`, `mark_printed`, `skip`, `pause` and `resume`.

**Maintenance.** `printer_maintenance` keeps a schedule per printer. Tasks come due after a number of hours of queue printing or a number of queue prints, and due tasks are added to the setup list until marked done. The default tasks are starting points, not the manufacturer's schedule, and prints started outside the queue are not counted.

### Home Assistant

| Variable | Meaning |
| --- | --- |
| `BAMBU_QUEUE_DIR` | Private directory for the queue file and its copies of queued files. Enables the queue. |
| `BAMBU_QUEUE_POLL_SECONDS` | How often each printer's state is read (default 30, minimum 10). |
| `BAMBU_QUEUE_HA_URL` | Home Assistant's address, such as `http://homeassistant.local:8123`. Enables notifications. |
| `BAMBU_QUEUE_HA_TOKEN_FILE` | A private file holding a Home Assistant long-lived access token. |
| `BAMBU_QUEUE_HA_NOTIFY` | Notify services to send to, separated by commas, such as `mobile_app_my_phone`. |
| `BAMBU_QUEUE_SHARE_DIR` | A folder another app reads, such as a lab-app share. Each printer's queue snapshot (the same fields as the Home Assistant event) is written there as `<serial>.json`, mode `0640`, replaced in place on every change and at least every 5 minutes, with an added `updated_at`. |

The server uses Home Assistant's own API: it calls the notify services, fires a `bambu_lab_print_queue` event with each printer's queue (the [ha-bambulab fork](https://github.com/AdamCoulterOz/ha-bambulab) turns it into a **Print queue** sensor and buttons on the printer's device), and listens for notification buttons and `bambu_lab_print_queue_command` events (`serial`, `action` and the `revision` of the queue snapshot being answered; a command with a missing or out-of-date `revision` is refused and the current snapshot is sent again: `confirm_ready`, `use_loaded`, `pause`, `resume`, `skip`, `retry`, `mark_started`, `mark_printed` or `maintenance_done`). An answer from Home Assistant only asks the queue to carry on; the printer checks above still decide whether a print starts. Without Home Assistant the queue still works through its tools.

### Limits

The queue does not slice. A job that needs a different material or nozzle than it was sliced for must be sliced again by an agent and replaced with `queue_edit`; the optional source project kept with a job (`project_path`) is there for that. Bed clearance is never sensed: it is the person's confirmation. Printer state between checks is the printer's display report, and the queue's own tests use a simulated printer, so no physical queued print has been verified.

## Automatic AMS drying

The service can look after the drying-capable AMS units (AMS 2 Pro and AMS HT) itself. It is off until `BAMBU_DRYING_DIR` names a private directory, and every unit starts in mode `off`. It shares the Home Assistant link of the [print queue](#print-queue) (`BAMBU_QUEUE_HA_URL`, `BAMBU_QUEUE_HA_TOKEN_FILE`, `BAMBU_QUEUE_HA_NOTIFY`). It reads each printer every `BAMBU_DRYING_POLL_SECONDS` (default 60).

Humidity is judged as **absolute humidity** in g/m³, worked out from the AMS temperature and relative humidity. Unlike relative humidity, it does not fall just because the air warms up, so it shows whether the AMS is really getting drier. 5 g/m³ is about 20% RH at 25 °C.

**Modes, per AMS unit** (set with `ams_drying` or from Home Assistant):

- `off`: nothing is sent.
- `keep_dry`: once absolute humidity has stayed above the set point for 10 minutes, the heater runs at a low temperature (`keep_dry_temp_c`, default 45 °C, never above what the loaded filaments allow). It stops once humidity is `hysteresis_gm3` below the set point, after at least 20 minutes, or when the printer ends the run at `keep_dry_max_hours`. It waits at least 30 minutes between runs.
- `full`: once it has stayed humid for 30 minutes, a full cycle runs at the recipe temperature and length for the loaded filaments, at most once a day.

**When it heats.** Only while the printer is idle, finished or failed, the AMS is not feeding, the printer itself lists no reason drying cannot start, the AMS is cool (35 °C or less), and every loaded spool is a Bambu RFID filament with a known recipe. A full dry also needs Bambu to list full drying of every loaded filament in that kind of AMS. The printer is read again, fresh, just before a start. A start that is not confirmed by the AMS within 3 minutes, or whose command may not have arrived, suspends the unit until a person resumes it. It is never retried. Drying started from the printer, Bambu Handy or Studio is left alone.

**Desiccant.** After each run it records how dry the AMS got once cool, and how long it then stayed below the set point. If two runs in a row leave it above the set point, or it stays dry for under a third of its usual time twice in a row, it asks for the desiccant to be replaced, as a phone notification and a Home Assistant task. Once the desiccant is marked replaced, it watches for 2 hours without heating. The new desiccant is accepted when humidity falls below the set point or 20% below its peak; otherwise it asks again.

**Home Assistant.** Each printer's drying state is published as a `bambu_lab_ams_drying` event: per unit, the humidity, temperature, absolute humidity, mode and limits, phase and reason, last run, desiccant state, plus `tasks` for the to-do list. `bambu_lab_ams_drying_command` events (`configure`, `resume`, `desiccant_replaced`, `verify_task`) change it.

**Ticked tasks are checked.** A ticked print queue task comes back as a `bambu_lab_print_queue_command` with action `verify_task`. A filament step is checked against what is loaded. A step only the person can know, such as clearing the bed, is taken on their word. Ticked maintenance is marked done. Ticking the last setup step confirms the print exactly as the Ready button does, bound to the queue view it was ticked on. The result is published as `bambu_lab_print_queue_task_check`. A ticked desiccant task starts the 2-hour check, and a ticked "check drying" task resumes a suspended unit.

