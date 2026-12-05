"""Queue entities are added for every Bambu Lab printer, and for a printer the queue names later."""
from types import SimpleNamespace

import pytest

pytest.importorskip("homeassistant")

from homeassistant.helpers.entity import DeviceInfo

from custom_components.studio.print_queue import PrintQueueSensor, async_add_printer_entities, queue_buttons
from custom_components.studio.print_queue_feed import QUEUE_EVENT
from test_print_queue_entities import FakeBus, snapshot


class FakeEntries:
    def __init__(self, *serials):
        self.entries = [SimpleNamespace(entry_id=serial, data={"serial": serial}) for serial in serials]

    def async_entries(self, domain):
        return self.entries if domain == "bambu_lab" else []


def test_each_printer_gets_its_entities_once_and_a_new_one_when_the_queue_names_it():
    hass = SimpleNamespace(data={}, bus=FakeBus(), config_entries=FakeEntries("039test", "20PTEST"))
    unloads = []
    entry = SimpleNamespace(entry_id="studio", async_on_unload=unloads.append)
    added = []
    async_add_printer_entities(hass, entry, lambda serial: [PrintQueueSensor(serial)], added.extend)
    assert [entity.unique_id for entity in added] == ["039test_print_queue_status", "20PTEST_print_queue_status"]
    assert added[0].device_info == DeviceInfo(identifiers={("bambu_lab", "039test")})
    hass.bus.publish(snapshot())
    hass.bus.publish(snapshot(serial="20ptest"))
    assert len(added) == 2
    hass.bus.publish(snapshot(serial="NEW1"))
    assert [entity.unique_id for entity in added[2:]] == ["NEW1_print_queue_status"]
    for unload in unloads:
        unload()
    hass.bus.publish(snapshot(serial="NEW2"))
    assert len(added) == 3
    assert len(queue_buttons("039test")) == 7
    assert len(hass.bus.listeners[QUEUE_EVENT]) == 1
