"""3D Studio's Home Assistant integration.

Shows the Print app's print queue and automatic AMS drying on the Bambu Lab
integration's printer and AMS devices. The Print app publishes both as events
(`bambu_lab_print_queue`, `bambu_lab_ams_drying`) and listens for the command
events these entities fire. This integration never talks to a printer.
"""
from __future__ import annotations

import re

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er

from .const import BAMBU_DOMAIN, DOMAIN, LOGGER

PLATFORMS = (Platform.BUTTON, Platform.NUMBER, Platform.SELECT, Platform.SENSOR, Platform.TODO)

# These entities used to come from the ha-bambulab fork itself. Moving their
# registry entries keeps their entity IDs, names and history.
_MOVED = re.compile(r"[^_]+_(print_queue_[a-z_]+|ams_\d+_drying_[a-z0-9_]+)")
_MOVED_OVERVIEW = {"bambu_lab_print_queue_tasks": "studio_print_queue_tasks", "bambu_lab_print_queue_overview": "studio_print_queue_overview"}


@callback
def async_adopt_entities(hass: HomeAssistant, entry: ConfigEntry) -> int:
    """Move the queue and drying entities the Bambu Lab integration no longer provides to this one."""
    registry = er.async_get(hass)
    moved = 0
    for entity in list(registry.entities.values()):
        if entity.platform != BAMBU_DOMAIN:
            continue
        unique_id = _MOVED_OVERVIEW.get(entity.unique_id)
        if unique_id is None and _MOVED.fullmatch(entity.unique_id):
            unique_id = entity.unique_id
        if unique_id is None:
            continue
        state = hass.states.get(entity.entity_id)
        if state is not None and not state.attributes.get("restored"):
            # Still provided by the Bambu Lab integration: it is an older build; leave it there.
            continue
        if registry.async_get_entity_id(entity.domain, DOMAIN, unique_id):
            continue
        if state is not None:
            # The placeholder Home Assistant shows for an entity nothing provides; ours replaces it.
            hass.states.async_remove(entity.entity_id)
        # A unique ID passed unchanged is refused as a clash with itself, so pass only a new one.
        changes = {"new_unique_id": unique_id} if unique_id != entity.unique_id else {}
        registry.async_update_entity_platform(entity.entity_id, DOMAIN, new_config_entry_id=entry.entry_id,
                                              new_device_id=entity.device_id, **changes)
        moved += 1
    if moved:
        LOGGER.info("Moved %s print queue and AMS drying entities from %s", moved, BAMBU_DOMAIN)
    return moved


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    async_adopt_entities(hass, entry)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
