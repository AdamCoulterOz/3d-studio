/**
 * What Print offers its clients. The engine also carries file workspaces, CAD, mesh editing and
 * slicing; in 3D Studio those jobs belong to the Workspace, Model and Slice apps, so Print keeps
 * them off its endpoint. It can still use them itself (the engine's callTool and readTool).
 */
export const HIDDEN_TOOLS = [
  // File workspaces and uploads: the Workspace app owns workspaces; Print reads them (studio_take_file).
  "workspace_create", "workspace_attach", "workspace_status", "workspace_delete", "workspace_import_file",
  "workspace_upload_begin", "workspace_upload_begin_https", "workspace_upload_chunk", "workspace_upload_finish", "workspace_upload_abort",
  "workspace_artifact_info", "workspace_artifact_read", "workspace_artifact_delete", "workspace_adopt_export",
  "remote_download_file", "remote_upload_file", "bambu_connect_import_file",
  // Design and mesh editing: the Model app.
  "cad_status", "cad_setup", "cad_run", "cad_examples", "cad_check_fit", "design_guidance", "print_collar_charm", "counterpart_make_3mf",
  "blender_mcp_status", "blender_mcp_setup", "blender_mcp_call", "blender_mcp_edit_model",
  "fusion_mcp_setup", "fusion_mcp_status", "fusion_mcp_call", "fusion_mcp_new_design", "fusion_mcp_export",
  "get_stl_info", "extend_stl_base", "scale_stl", "rotate_stl", "merge_vertices", "center_model", "lay_flat",
  // Slicing: the Slice app.
  "slice_stl", "slice_with_template", "list_templates", "save_template", "get_slice_settings",
];

/** The engine's prompts are all design and slicing guidance, which the Model and Slice apps give. */
export const HIDDEN_PROMPTS = ["cad_design", "fdm_design", "fdm_fit", "fdm_flexures", "fdm_multicolor", "fdm_assembly", "fdm_after_slice", "fdm_slicing"];

export const HIDDEN_RESOURCES = [
  "guidance://fdm/capability-guidance", "guidance://fdm/fit-by-function",
  "bambu://workflow/files", "bambu://workflow/design", "bambu://workflow/slicing",
];

export const PRINT_INSTRUCTIONS = "3D Studio's Print app: the home Bambu Lab printers (X2D, A1) on the person's Bambu account. Status, camera, filament and AMS, AMS drying, inspecting sliced plates, the print queue, and printing when the person asks for it. Plates come from a 3D Studio workspace's slice/ folder by workspace ID and path (queue_add with studio_workspace and studio_path, or studio_take_file); Print never slices, designs or manages workspaces. Call get_agent_guide with topic printing and get_agent_readiness before printing. Keep the X2D in cloud mode. Preparing and printing are separate steps, and the bed must be confirmed clear before any print.";
