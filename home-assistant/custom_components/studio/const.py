"""3D Studio's Home Assistant integration: constants."""
from __future__ import annotations

import logging

DOMAIN = "studio"
# The printers and AMS units come from the Bambu Lab integration; this one adds
# entities to its devices and never talks to a printer itself.
BAMBU_DOMAIN = "bambu_lab"
LOGGER = logging.getLogger(__package__)
