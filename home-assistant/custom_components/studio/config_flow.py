"""3D Studio needs no settings: one entry turns it on."""
from __future__ import annotations

from homeassistant import config_entries

from .const import DOMAIN


class StudioConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    VERSION = 1

    async def async_step_user(self, user_input=None):
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        if user_input is None:
            return self.async_show_form(step_id="user")
        return self.async_create_entry(title="3D Studio", data={})
