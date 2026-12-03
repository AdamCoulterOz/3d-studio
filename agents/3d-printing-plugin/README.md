# 3D Printing plugin

Moved here from the bambu-printer-mcp fork (`plugins/3d-printing`) on 2026-12-02,
because it is set up for this deployment.


This is the repository checkpoint of the private **3D Printing** plugin release
`0.1.6`. It provides the `3d-printing` skill and portable/legacy MCP manifests.
The skill is guidance only: it neither supplies credentials nor authorizes a
print.

## Install

Use this directory as the canonical package. For a Claude skill installation,
install or copy only `skills/3d-printing/` into the Claude skills location
configured by that client; do not create a second edited copy of the skill.

Both MCP manifests point at this deployment's gateway, `mcp.adamcoulter.au`,
on the `/3d-printing` (printer) and `/3d-printing/slicer` (slicer) paths, and
`/models` (model search, hosted on lab-app, scope `models.read`). `mcp.json`
is the portable manifest; `.mcp.json` is the legacy compatibility manifest.
Both retain OAuth DCR configuration and scope names, but contain no tokens,
client secrets, private IDs, or local-machine paths.

## Contents and provenance

The plugin source snapshot contained 26 files. This checkpoint keeps the same
skill text, icon, manifests, and Orca reference material, with the endpoint
hostname replaced by the installation template above. The optional author
contact email was redacted from the two package manifests; attribution remains.
The manifests keep their synchronized `3d-printing` identity and version
(currently `0.1.6`; bump both together).

`skills/3d-printing/references/orca/` is retained as third-party Orca reference
material. Its `SOURCE.txt` records upstream provenance and its `LICENSE` is
AGPL-3.0; that license applies to that reference material, independently of
the GPL-2.0-only plugin text. The preserved provenance text is
historical attribution, not a claim about the checkpoint's current hosting.
