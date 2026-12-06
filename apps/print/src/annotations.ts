import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

const hints = (readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean): ToolAnnotations =>
  ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });

/** What each of the studio's tools does, for clients that show or gate tools by it. */
export const STUDIO_ANNOTATIONS: Record<string, ToolAnnotations> = {
  // A printer's setup, now or planned: reads the printer and the account.
  printer_setup: hints(true, false, true, true),
  // Print queue: its own durable list; only confirming a job reaches a printer.
  get_print_capabilities: hints(true, false, true, true),
  printer_equipment: hints(false, false, true, false),
  printer_maintenance: hints(false, false, false, false),
  plate_check: hints(true, false, true, true),
  queue_add: hints(false, false, false, false),
  queue_list: hints(true, false, true, false),
  queue_edit: hints(false, true, false, false),
  queue_confirm_ready: hints(false, false, false, true),
  queue_control: hints(false, false, false, false),
  // AMS drying: settings and checks; heating itself is decided by the service under its own checks.
  ams_drying: hints(false, false, false, true),
  // 3D Studio workspaces: reads a workspace file and keeps a private copy.
  studio_take_file: hints(false, false, true, false),
};
