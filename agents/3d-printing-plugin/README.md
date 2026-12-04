# 3D Printing plugin

Moved here from the bambu-printer-mcp fork (`plugins/3d-printing`) on 2026-12-02,
because it is set up for this deployment.


This is the private **3D Printing** plugin (the version is in `plugin.json`). It provides the `3d-printing` skill and portable/legacy MCP manifests.
The skill is guidance only: it neither supplies credentials nor authorizes a
print.

## Install

**Claude Code** (CLI, desktop app Code and Cowork): this repo is a plugin
marketplace. Install once, then updates come with `/plugin update`:

```
/plugin marketplace add AdamCoulterOz/3d-printing-setup
/plugin install 3d-printing@adam-3d-printing
```

The repo is private, so the machine needs git access to it (for example `gh auth login`).
Claude reads `.claude-plugin/plugin.json`, which lists the three MCP servers
(printer, slicer, models) and the skill. Each server asks for a sign-in on first use.

**Claude chat (web and phone)** can't install plugins: add the three addresses as
custom connectors and upload `skills/3d-printing/` as a skill.

**Codex / ChatGPT** read `.codex-plugin/plugin.json` and `.mcp.json`.

### Other clients

Use this directory as the canonical package. For a Claude skill installation,
install or copy only `skills/3d-printing/` into the Claude skills location
configured by that client; do not create a second edited copy of the skill.

Both MCP manifests point at this deployment's lab-app MCP host,
`mcp.adamcoulter.au`, on the `/printer`, `/slicer` and `/models` paths
(model search uses scope `models.read`). lab-app signs callers in; the old
`/3d-printing` gateway addresses no longer work. `mcp.json`
is the portable manifest; `.mcp.json` is the legacy compatibility manifest.
Both retain OAuth DCR configuration, but contain no tokens,
client secrets, private IDs, or local-machine paths.

## Contents and provenance

The plugin source snapshot contained 26 files. This checkpoint keeps the same
skill text, icon, manifests, and Orca reference material, with the endpoint
hostname replaced by the installation template above. The optional author
contact email was redacted from the two package manifests; attribution remains.
The manifests keep their synchronized `3d-printing` identity and version
(bump `plugin.json`, `.codex-plugin/plugin.json` and `.claude-plugin/plugin.json` together).

`skills/3d-printing/references/orca/` is retained as third-party Orca reference
material. Its `SOURCE.txt` records upstream provenance and its `LICENSE` is
AGPL-3.0; that license applies to that reference material, independently of
the GPL-2.0-only plugin text. The preserved provenance text is
historical attribution, not a claim about the checkpoint's current hosting.
