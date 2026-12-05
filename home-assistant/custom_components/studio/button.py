"""Buttons that answer a printer's print queue."""
from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .print_queue import async_add_printer_entities, queue_buttons


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    # The buttons only send the person's answer; the Print app runs its own printer checks.
    async_add_printer_entities(hass, entry, queue_buttons, async_add_entities)
