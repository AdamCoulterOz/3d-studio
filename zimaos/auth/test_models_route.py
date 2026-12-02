"""Checks for the optional model search resource on the gateway.

Run inside the pinned gateway environment:
  python3 -m unittest -v test_models_route.py
"""
import os
import unittest

import httpx2
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route

import dual_runtime


class Provider:
    def get_routes(self, _resource_path):
        return [Route("/authorize", endpoint=lambda r: PlainTextResponse("authorize"))]

    def get_well_known_routes(self, resource_path):
        return [Route("/.well-known/oauth-protected-resource" + resource_path,
                      endpoint=lambda r: PlainTextResponse("metadata " + resource_path)),
                Route("/.well-known/oauth-authorization-server/models-auth",
                      endpoint=lambda r: PlainTextResponse("as")),
                Route("/.well-known/unrelated", endpoint=lambda r: PlainTextResponse("no"))]

    def get_middleware(self):
        return []


def printer_app():
    return Starlette(routes=[Route("/3d-printing", endpoint=lambda r: PlainTextResponse("printer"), methods=["POST"])])


def build(extra):
    return dual_runtime.compose(printer_app(), Provider(), socket_path="/run/x/mcp.sock",
                                backend_path="/3d-printing/slicer", backend_bearer="slicer-bearer",
                                tenant="tenant", oid="operator", public_origin="https://mcp.example.test",
                                trusted_host="mcp.example.test", extra_routes=extra)


class ModelsRouteTests(unittest.IsolatedAsyncioTestCase):
    async def get(self, app, method, path):
        async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="https://mcp.example.test") as c:
            return await c.request(method, path)

    async def test_off_by_default(self):
        old = os.environ.pop("MODELS_BACKEND_URL", None)
        try:
            self.assertEqual(dual_runtime.models_from_environment(
                tenant="t", oid="o", origin="https://mcp.example.test", host="mcp.example.test",
                client_id="c", secret="s", other_jwt_keys=[], other_storage_keys=[], other_bearers=[]), [])
        finally:
            if old is not None:
                os.environ["MODELS_BACKEND_URL"] = old
        app = build([])
        self.assertEqual((await self.get(app, "POST", "/3d-printing/models")).text, "Not Found")

    async def test_models_resource_requires_auth_and_keeps_printer(self):
        routes = dual_runtime.models_routes(Provider(), backend_url="http://127.0.0.1:8190/3d-printing/models",
                                            backend_bearer="models-bearer", tenant="tenant", oid="operator",
                                            public_origin="https://mcp.example.test", trusted_host="mcp.example.test")
        app = build(routes)
        unauth = await self.get(app, "POST", "/3d-printing/models")
        self.assertEqual(unauth.status_code, 401)
        self.assertIn("oauth-protected-resource/3d-printing/models", unauth.headers.get("www-authenticate", ""))
        self.assertEqual((await self.get(app, "GET", "/.well-known/oauth-protected-resource/3d-printing/models")).text,
                         "metadata /3d-printing/models")
        self.assertEqual((await self.get(app, "GET", "/models-auth/authorize")).text, "authorize")
        self.assertEqual((await self.get(app, "GET", "/.well-known/unrelated")).status_code, 404)
        self.assertEqual((await self.get(app, "POST", "/3d-printing")).text, "printer")

    def test_backend_must_be_fixed_loopback_path(self):
        for bad in ("http://10.0.0.5:8190/3d-printing/models", "http://127.0.0.1:8190/mcp",
                    "https://127.0.0.1:8190/3d-printing/models"):
            with self.assertRaises(ValueError):
                dual_runtime.models_routes(Provider(), backend_url=bad, backend_bearer="b", tenant="t", oid="o",
                                           public_origin="https://mcp.example.test", trusted_host="mcp.example.test")


if __name__ == "__main__":
    unittest.main()
