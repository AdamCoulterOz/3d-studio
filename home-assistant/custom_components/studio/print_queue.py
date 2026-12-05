"""Print queue entities: the queue itself lives in the printer service.

A sensor shows where each printer's queue is and what it is asking the person
to do; buttons send the person's answer back as a command event that names the
queue snapshot it answers. Until the
printer service has published a snapshot the entities are unavailable.
"""
from __future__ import annotations

from typing import Callable

from homeassistant.components.button import ButtonEntity
from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError

from homeassistant.config_entries import ConfigEntry

from .const import DOMAIN
from .entity import StudioEntity, bambu_serials
from .print_queue_feed import QUEUE_COMMAND_EVENT, QUEUE_EVENT, STATUSES, QueueFeed, command_for

_FEED_KEY = f"{DOMAIN}_print_queue_feed"


@callback
def async_queue_feed(hass: HomeAssistant) -> QueueFeed:
    """One feed for every printer entry, listening for as long as Home Assistant runs."""
    feed = hass.data.get(_FEED_KEY)
    if feed is None:
        feed = hass.data[_FEED_KEY] = QueueFeed()

        @callback
        def received(event: Event) -> None:
            feed.receive(event.data)

        hass.bus.async_listen(QUEUE_EVENT, received)
    return feed


@callback
def async_add_printer_entities(hass: HomeAssistant, entry: ConfigEntry, factory: Callable[[str], list], async_add_entities) -> None:
    """Add a platform's queue entities for every Bambu Lab printer, and for any printer the queue names later."""
    feed = async_queue_feed(hass)
    added: set[str] = set()

    @callback
    def add(serials) -> None:
        new = [serial for serial in serials if serial.upper() not in added]
        if new:
            added.update(serial.upper() for serial in new)
            async_add_entities([entity for serial in new for entity in factory(serial)])

    add(bambu_serials(hass))
    entry.async_on_unload(feed.listen_all(lambda: add([snapshot["serial"] for snapshot in feed.snapshots()])))


class _QueueEntity(StudioEntity):
    def __init__(self, serial: str, key: str) -> None:
        super().__init__(serial)
        self._serial = serial
        self._attr_unique_id = f"{serial}_print_queue_{key}"
        self._feed: QueueFeed | None = None

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._feed = async_queue_feed(self.hass)
        self.async_on_remove(self._feed.listen(self._serial, self.async_write_ha_state))

    @property
    def snapshot(self):
        return self._feed.snapshot(self._serial) if self._feed else None

    @property
    def available(self) -> bool:
        return self.snapshot is not None


class PrintQueueSensor(_QueueEntity, SensorEntity):
    _attr_name = "Print queue"
    _attr_icon = "mdi:tray-full"
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_options = list(STATUSES)

    def __init__(self, serial: str) -> None:
        super().__init__(serial, "status")

    @property
    def native_value(self):
        snapshot = self.snapshot
        return snapshot["status"] if snapshot else None

    @property
    def extra_state_attributes(self):
        snapshot = self.snapshot
        if snapshot is None:
            return {}
        current = snapshot["current"] or {}
        return {
            "printer_state": snapshot["printer_state"],
            "jobs": snapshot["jobs"],
            "copies_remaining": snapshot["copies_remaining"],
            "current_job": current.get("name"),
            "current_project": current.get("project"),
            "current_copy": current.get("copy"),
            "current_quantity": current.get("quantity"),
            "detail": current.get("detail"),
            "steps": snapshot["steps"],
            "next": snapshot["next"],
            "maintenance_due": snapshot["maintenance_due"],
            # Names this view of the queue; an automation firing a command event sends it back.
            "revision": snapshot["revision"],
        }


class PrintQueueButton(_QueueEntity, ButtonEntity):
    """Sends one queue command. `when` lists the queue statuses the button applies to."""

    def __init__(self, serial: str, action: str, name: str, icon: str, when: tuple[str, ...] | None) -> None:
        super().__init__(serial, action)
        self._action = action
        self._when = when
        self._attr_name = name
        self._attr_icon = icon

    @property
    def available(self) -> bool:
        snapshot = self.snapshot
        # Without a revision there is nothing to bind a press to, so no command can be sent.
        if snapshot is None or snapshot["revision"] is None:
            return False
        if self._action == "maintenance_done":
            return bool(snapshot["maintenance_due"])
        if self._action == "pause":
            return not snapshot["paused"]
        if self._action == "resume":
            return snapshot["paused"]
        return self._when is None or snapshot["status"] in self._when

    async def async_press(self) -> None:
        # Bound to the snapshot held at this moment. If the queue has moved on since, the printer service
        # refuses the command and says why; a press with nothing to bind to is refused here.
        try:
            payload = command_for(self.snapshot, self._serial, self._action)
        except ValueError as error:
            raise HomeAssistantError(str(error)) from error
        self.hass.bus.async_fire(QUEUE_COMMAND_EVENT, payload)


def queue_buttons(serial: str) -> list[PrintQueueButton]:
    return [
        PrintQueueButton(serial, "confirm_ready", "Print queue ready", "mdi:check-circle-outline", ("waiting_for_you",)),
        PrintQueueButton(serial, "use_loaded", "Print queue use loaded filament", "mdi:swap-horizontal", ("waiting_for_you",)),
        PrintQueueButton(serial, "pause", "Print queue pause", "mdi:pause-circle-outline", None),
        PrintQueueButton(serial, "resume", "Print queue resume", "mdi:play-circle-outline", None),
        PrintQueueButton(serial, "skip", "Print queue skip job", "mdi:skip-next-circle-outline", ("waiting_for_printer", "waiting_for_you", "needs_attention")),
        PrintQueueButton(serial, "retry", "Print queue retry job", "mdi:restart", ("needs_attention",)),
        PrintQueueButton(serial, "maintenance_done", "Print queue maintenance done", "mdi:wrench-check-outline", None),
    ]
