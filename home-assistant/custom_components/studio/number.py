"""AMS drying settings."""
from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .drying import async_add_drying_entities, drying_numbers


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    # Settings go to the Print app, which checks them before it heats anything.
    async_add_drying_entities(hass, entry, drying_numbers, async_add_entities)
