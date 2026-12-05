"""The base for 3D Studio's entities: fed by the Print app's events, shown on the Bambu Lab devices."""
from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity import DeviceInfo, Entity

from .const import BAMBU_DOMAIN


def bambu_coordinator(hass: HomeAssistant, serial: str) -> Any | None:
    """The Bambu Lab integration's coordinator for this printer, when it is loaded."""
    for entry in hass.config_entries.async_entries(BAMBU_DOMAIN):
        if str(entry.data.get("serial", "")).upper() == serial.upper():
            return (hass.data.get(BAMBU_DOMAIN) or {}).get(entry.entry_id)
    return None


def bambu_serials(hass: HomeAssistant) -> list[str]:
    """Every printer the Bambu Lab integration is set up for, as its entries spell the serial."""
    return [entry.data["serial"] for entry in hass.config_entries.async_entries(BAMBU_DOMAIN) if entry.data.get("serial")]


class StudioEntity(Entity):
    """An entity on a printer's own device, which the Bambu Lab integration names (identifier: the serial)."""

    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(self, serial: str) -> None:
        self._device_serial = serial

    @property
    def device_info(self) -> DeviceInfo:
        return DeviceInfo(identifiers={(BAMBU_DOMAIN, self._device_serial)})
