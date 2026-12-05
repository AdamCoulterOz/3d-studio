"""Sensors: each printer's queue, every AMS's drying, and every queue together."""
from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .drying import async_add_drying_entities, drying_sensors
from .print_queue import PrintQueueSensor, async_add_printer_entities
from .print_queue_overview import PrintQueueOverviewSensor


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    # Each printer's queue; unavailable until the Print app publishes it.
    async_add_printer_entities(hass, entry, lambda serial: [PrintQueueSensor(serial)], async_add_entities)
    # Automatic AMS drying; one set per AMS the Print app reports.
    async_add_drying_entities(hass, entry, drying_sensors, async_add_entities)
    async_add_entities([PrintQueueOverviewSensor()])
