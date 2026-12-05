"""Entities the ha-bambulab fork used to provide move to this integration with their entity IDs."""
import asyncio
from types import SimpleNamespace

import pytest

pytest.importorskip("homeassistant")

from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er

from custom_components.studio import async_adopt_entities


def test_old_entities_move_with_their_ids_and_others_stay(tmp_path):
    async def run():
        hass = HomeAssistant(str(tmp_path))
        # The entity registry needs the device registry; newer versions set it up before loading.
        if hasattr(dr, "async_setup"):
            dr.async_setup(hass)
        await dr.async_load(hass)
        await er.async_load(hass)
        registry = er.async_get(hass)
        queue = registry.async_get_or_create("sensor", "bambu_lab", "20P8TEST_print_queue_status", suggested_object_id="office_x2d_printer_print_queue")
        drying = registry.async_get_or_create("select", "bambu_lab", "20P8TEST_ams_128_drying_mode", suggested_object_id="ams_ht_drying_mode")
        tasks = registry.async_get_or_create("todo", "bambu_lab", "bambu_lab_print_queue_tasks", suggested_object_id="3d_printing_tasks")
        loaded = registry.async_get_or_create("button", "bambu_lab", "20P8TEST_print_queue_pause", suggested_object_id="still_loaded")
        other = registry.async_get_or_create("sensor", "bambu_lab", "20P8TEST_nozzle_temp", suggested_object_id="nozzle")
        # A placeholder for an entity nothing provides, and one the old build still provides.
        hass.states.async_set(drying.entity_id, "unavailable", {"restored": True})
        hass.states.async_set(loaded.entity_id, "on", {})
        entry = SimpleNamespace(entry_id="studio-entry", disabled_by=None, subentries={})
        # Newer versions check that the config entry an entity moves to exists.
        hass.config_entries = SimpleNamespace(async_get_entry=lambda entry_id: entry if entry_id == entry.entry_id else None)
        assert async_adopt_entities(hass, entry) == 3
        for old, unique_id in ((queue, "20P8TEST_print_queue_status"), (drying, "20P8TEST_ams_128_drying_mode"), (tasks, "studio_print_queue_tasks")):
            moved = registry.async_get(old.entity_id)
            assert (moved.platform, moved.unique_id, moved.config_entry_id) == ("studio", unique_id, "studio-entry")
        assert hass.states.get(drying.entity_id) is None
        assert registry.async_get(loaded.entity_id).platform == "bambu_lab"
        assert registry.async_get(other.entity_id).platform == "bambu_lab"
        # Running again moves nothing more.
        assert async_adopt_entities(hass, entry) == 0
        await hass.async_stop(force=True)
    asyncio.run(run())
