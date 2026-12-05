"""AMS drying entities: the drying itself is run by the printer service.

For each AMS 2 Pro or AMS HT the printer service reports, there is a mode
select, set point and limit numbers, an absolute humidity sensor, a status
sensor that says what it is doing and why, and a desiccant sensor. Changing a
setting sends a command event; the printer service checks it and publishes the
result. Units appear once the printer service has published them, and are
unavailable while it is not publishing.
"""
from __future__ import annotations

from datetime import timedelta
from typing import Any, Callable

from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.components.select import SelectEntity
from homeassistant.components.sensor import SensorDeviceClass, SensorEntity, SensorStateClass
from homeassistant.const import EntityCategory, UnitOfTemperature, UnitOfTime
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.event import async_track_time_interval

from homeassistant.config_entries import ConfigEntry

from .const import DOMAIN
from .drying_feed import DESICCANT_STATES, DRYING_COMMAND_EVENT, DRYING_EVENT, MODES, PHASES, SETTINGS, DryingFeed, configure_payload
from .entity import StudioEntity, bambu_coordinator, bambu_serials

_FEED_KEY = f"{DOMAIN}_drying_feed"
ABSOLUTE_HUMIDITY_UNIT = "g/m³"


@callback
def async_drying_feed(hass: HomeAssistant) -> DryingFeed:
    """One feed for every printer entry, listening for as long as Home Assistant runs."""
    feed = hass.data.get(_FEED_KEY)
    if feed is None:
        feed = hass.data[_FEED_KEY] = DryingFeed()

        @callback
        def received(event: Event) -> None:
            feed.receive(event.data)

        hass.bus.async_listen(DRYING_EVENT, received)

        @callback
        def expire(_now) -> None:
            feed.expire()

        async_track_time_interval(hass, expire, timedelta(minutes=1))
    return feed


@callback
def async_add_drying_entities(hass: HomeAssistant, entry: ConfigEntry, factory: Callable[[str, int], list], async_add_entities) -> None:
    """Add a platform's drying entities for every AMS the Print app reports, now and as more appear."""
    feed = async_drying_feed(hass)
    added: set[tuple[str, int]] = set()
    # The device serial as the Bambu Lab integration spells it, so the entities land on its devices.
    spelled = {serial.upper(): serial for serial in bambu_serials(hass)}

    @callback
    def changed() -> None:
        new = [(snapshot["serial"], unit["ams_id"]) for snapshot in feed.snapshots() for unit in snapshot["units"]
               if (snapshot["serial"], unit["ams_id"]) not in added]
        if new:
            added.update(new)
            async_add_entities([entity for serial, ams_id in new for entity in factory(spelled.get(serial, serial), ams_id)])

    entry.async_on_unload(feed.listen_all(changed))
    changed()


class _DryingEntity(StudioEntity):
    def __init__(self, serial: str, ams_id: int, key: str, label: str) -> None:
        super().__init__(serial)
        self._serial = serial.upper()
        self._ams_id = ams_id
        self._label = label
        self._attr_unique_id = f"{self._serial}_ams_{ams_id}_drying_{key}"
        self._feed: DryingFeed | None = None

    def _ams_device(self):
        """The AMS's own device, when the Bambu Lab integration has it loaded."""
        coordinator = bambu_coordinator(self.hass, self._serial) if self.hass else None
        try:
            if coordinator is not None and self._ams_id in coordinator.get_model().ams.data:
                return coordinator.get_ams_device(self._ams_id)
        except (AttributeError, TypeError, KeyError):
            pass
        return None

    @property
    def device_info(self):
        """The AMS's own device when Home Assistant knows it, otherwise the printer."""
        return self._ams_device() or super().device_info

    @property
    def name(self) -> str:
        if self._ams_device() is not None:
            return self._label[0].upper() + self._label[1:]
        return f"{self.unit['name'] if self.unit else _unit_name(self._ams_id)} {self._label}"

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._feed = async_drying_feed(self.hass)
        self.async_on_remove(self._feed.listen(self._serial, self.async_write_ha_state))

    @property
    def unit(self) -> dict[str, Any] | None:
        return self._feed.unit(self._serial, self._ams_id) if self._feed else None

    @property
    def available(self) -> bool:
        return self.unit is not None

    def _send(self, **changes: Any) -> None:
        try:
            payload = configure_payload(self._serial, self._ams_id, **changes)
        except ValueError as error:
            raise HomeAssistantError(str(error)) from error
        self.hass.bus.async_fire(DRYING_COMMAND_EVENT, payload)


def _unit_name(ams_id: int) -> str:
    if ams_id >= 128:
        return "AMS HT" if ams_id == 128 else f"AMS HT {ams_id - 127}"
    return f"AMS {ams_id + 1}"


class DryingModeSelect(_DryingEntity, SelectEntity):
    """off: nothing is sent. full: the recipe cycle when it stays humid. keep_dry: gentle heat above the set point."""

    _attr_icon = "mdi:air-humidifier-off"
    _attr_options = list(MODES)

    def __init__(self, serial: str, ams_id: int) -> None:
        super().__init__(serial, ams_id, "mode", "drying mode")

    @property
    def current_option(self) -> str | None:
        return self.unit["config"]["mode"] if self.unit else None

    async def async_select_option(self, option: str) -> None:
        self._send(mode=option)


class DryingSettingNumber(_DryingEntity, NumberEntity):
    _attr_mode = NumberMode.BOX

    def __init__(self, serial: str, ams_id: int, key: str, label: str, unit: str, step: float, icon: str, config: bool) -> None:
        super().__init__(serial, ams_id, key, label)
        self._key = key
        self._attr_native_min_value, self._attr_native_max_value = SETTINGS[key]
        self._attr_native_step = step
        self._attr_native_unit_of_measurement = unit
        self._attr_icon = icon
        if config:
            self._attr_entity_category = EntityCategory.CONFIG

    @property
    def native_value(self) -> float | None:
        return self.unit["config"][self._key] if self.unit else None

    async def async_set_native_value(self, value: float) -> None:
        self._send(**{self._key: value})


class AbsoluteHumiditySensor(_DryingEntity, SensorEntity):
    """Grams of water in a cubic metre of the AMS's air; unlike relative humidity it does not fall just because the air warms."""

    _attr_icon = "mdi:water-outline"
    _attr_native_unit_of_measurement = ABSOLUTE_HUMIDITY_UNIT
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_suggested_display_precision = 1

    def __init__(self, serial: str, ams_id: int) -> None:
        super().__init__(serial, ams_id, "absolute_humidity", "absolute humidity")

    @property
    def native_value(self) -> float | None:
        return self.unit["absolute_humidity"] if self.unit else None


class DryingStatusSensor(_DryingEntity, SensorEntity):
    """What automatic drying is doing for this AMS, with the reason and the latest run as attributes."""

    _attr_icon = "mdi:heat-wave"
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_options = list(PHASES)

    def __init__(self, serial: str, ams_id: int) -> None:
        super().__init__(serial, ams_id, "status", "drying")

    @property
    def native_value(self) -> str | None:
        return self.unit["phase"] if self.unit else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        unit = self.unit
        if unit is None:
            return {}
        return {key: unit[key] for key in ("reason", "humidity", "temperature", "absolute_humidity", "remaining_minutes", "heating",
                                           "materials", "keep_dry_max_temp", "full_dry", "last_run", "runs", "typical_dry_hours")} | {
            "mode": unit["config"]["mode"], "setpoint": unit["config"]["setpoint_gm3"]}


class DesiccantSensor(_DryingEntity, SensorEntity):
    """ok, replace (the AMS no longer dries out as it used to), or verifying (new desiccant being checked)."""

    _attr_icon = "mdi:cup-water"
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_options = list(DESICCANT_STATES)

    def __init__(self, serial: str, ams_id: int) -> None:
        super().__init__(serial, ams_id, "desiccant", "desiccant")

    @property
    def native_value(self) -> str | None:
        return self.unit["desiccant"] if self.unit else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {"note": self.unit["desiccant_note"]} if self.unit else {}


def drying_selects(serial: str, ams_id: int) -> list:
    return [DryingModeSelect(serial, ams_id)]


def drying_numbers(serial: str, ams_id: int) -> list:
    return [
        DryingSettingNumber(serial, ams_id, "setpoint_gm3", "humidity set point", ABSOLUTE_HUMIDITY_UNIT, 0.5, "mdi:water-percent-alert", False),
        DryingSettingNumber(serial, ams_id, "keep_dry_temp_c", "keep-dry temperature", UnitOfTemperature.CELSIUS, 1, "mdi:thermometer", False),
        DryingSettingNumber(serial, ams_id, "hysteresis_gm3", "keep-dry margin", ABSOLUTE_HUMIDITY_UNIT, 0.1, "mdi:arrow-collapse-down", True),
        DryingSettingNumber(serial, ams_id, "keep_dry_max_hours", "keep-dry longest run", UnitOfTime.HOURS, 1, "mdi:timer-outline", True),
    ]


def drying_sensors(serial: str, ams_id: int) -> list:
    return [AbsoluteHumiditySensor(serial, ams_id), DryingStatusSensor(serial, ams_id), DesiccantSensor(serial, ams_id)]
