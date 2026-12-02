"""Independent printer and slicer protected-resource factory."""
import os

from cryptography.fernet import Fernet
from fastmcp.server.auth.providers.azure import AzureProvider
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.routing import Mount, Route

import runtime
from bridge import create_app

REDIRECTS = ["https://chatgpt.com/connector_platform_oauth_redirect", "http://127.0.0.1/callback",
             "http://localhost/callback", "https://claude.ai/api/mcp/auth_callback"]

SLICER_PATH = "/3d-printing/slicer"
SLICER_AUTH = "/slicer-auth"
# Optional third resource: the model search MCP (Printables, MakerWorld,
# Thingiverse). Off unless MODELS_BACKEND_URL is set, so existing deployments
# are unchanged. It has its own scope, keys, state and backend bearer.
MODELS_PATH = "/3d-printing/models"
MODELS_AUTH = "/models-auth"
MODELS_SCOPE = "models_access"


def models_routes(models_provider, *, backend_url, backend_bearer, tenant, oid,
                  public_origin, trusted_host, transport=None):
    """Routes for the model search resource on a fixed loopback TCP backend."""
    models_app = create_app(models_provider, backend_url=backend_url, backend_bearer=backend_bearer,
                            tenant_id=tenant, user_oid=oid, public_origin=public_origin,
                            trusted_host=trusted_host, transport=transport,
                            resource_path=MODELS_PATH, required_scope=MODELS_SCOPE,
                            backend_path=MODELS_PATH)
    routes = models_provider.get_routes(MODELS_PATH)
    well_known = models_provider.get_well_known_routes(MODELS_PATH)
    allowed = {"/.well-known/oauth-authorization-server/models-auth",
               "/.well-known/openid-configuration/models-auth",
               "/.well-known/oauth-protected-resource/3d-printing/models"}
    return [*(route for route in well_known if route.path in allowed),
            Mount(MODELS_AUTH, routes=[route for route in routes if not route.path.startswith("/.well-known/")]),
            Route(MODELS_PATH, endpoint=models_app, methods=["GET", "POST", "DELETE"])]


def compose(printer_app, slicer_provider, *, socket_path, backend_path, backend_bearer,
            tenant, oid, public_origin, trusted_host, transport=None, extra_routes=()):
    if backend_path != SLICER_PATH:
        raise ValueError("slicer backend path is not an approved fixed path")
    slicer_app = create_app(slicer_provider, backend_url="http://127.0.0.1" + backend_path,
                            backend_bearer=backend_bearer, tenant_id=tenant, user_oid=oid,
                            public_origin=public_origin, trusted_host=trusted_host,
                            transport=transport, resource_path=SLICER_PATH,
                            required_scope="slicer_access", uds_path=socket_path,
                            backend_path=backend_path)
    routes = slicer_provider.get_routes(SLICER_PATH)
    well_known = slicer_provider.get_well_known_routes(SLICER_PATH)
    allowed = {"/.well-known/oauth-authorization-server/slicer-auth",
               "/.well-known/openid-configuration/slicer-auth",
               "/.well-known/oauth-protected-resource/3d-printing/slicer"}
    app = Starlette(routes=[*(route for route in well_known if route.path in allowed),
                            Mount(SLICER_AUTH, routes=[route for route in routes if not route.path.startswith("/.well-known/")]),
                            Route(SLICER_PATH, endpoint=slicer_app, methods=["GET", "POST", "DELETE"]),
                            *extra_routes,
                            Mount("/", app=printer_app)],
                    middleware=[Middleware(TrustedHostMiddleware, allowed_hosts=[trusted_host])])
    app.router.redirect_slashes = False
    return app


def app():
    printer_app = runtime.app()
    tenant, origin, host, client_id, oid = runtime.environment()
    secret = runtime.read_private(os.environ["MCP_ENTRA_SECRET_FILE"]).decode("ascii")
    jwt_key = runtime.read_private(os.environ["SLICER_JWT_KEY_FILE"])
    storage_key = runtime.read_private(os.environ["SLICER_STORAGE_KEY_FILE"])
    backend = runtime.read_private(os.environ["SLICER_BACKEND_TOKEN_FILE"]).decode("ascii")
    if len(jwt_key) < 32 or jwt_key == runtime.read_private(os.environ["MCP_JWT_KEY_FILE"]):
        raise ValueError("slicer JWT key must be independent and sufficiently long")
    if (storage_key == runtime.read_private(os.environ["MCP_STORAGE_KEY_FILE"]) or
            backend == runtime.read_private(os.environ["MCP_BACKEND_TOKEN_FILE"]).decode("ascii")):
        raise ValueError("slicer encryption key and backend bearer must be independent")
    store = runtime.encrypted_store(os.environ["SLICER_STATE_DIR"], storage_key)
    provider = AzureProvider(client_id=client_id, client_secret=secret, tenant_id=tenant,
                             required_scopes=["slicer_access"], base_url=origin + SLICER_AUTH,
                             resource_base_url=origin, client_storage=store,
                             jwt_signing_key=jwt_key, require_authorization_consent=True,
                             enable_cimd=False, fastmcp_access_token_expiry_seconds=900,
                             allowed_client_redirect_uris=REDIRECTS)
    extra = models_from_environment(tenant=tenant, oid=oid, origin=origin, host=host,
                                    client_id=client_id, secret=secret,
                                    other_jwt_keys=[jwt_key, runtime.read_private(os.environ["MCP_JWT_KEY_FILE"])],
                                    other_storage_keys=[storage_key, runtime.read_private(os.environ["MCP_STORAGE_KEY_FILE"])],
                                    other_bearers=[backend, runtime.read_private(os.environ["MCP_BACKEND_TOKEN_FILE"]).decode("ascii")])
    return compose(printer_app, provider, socket_path=os.environ["SLICER_SOCKET_PATH"],
                   backend_path=os.environ["SLICER_BACKEND_PATH"], backend_bearer=backend,
                   tenant=tenant, oid=oid, public_origin=origin, trusted_host=host,
                   extra_routes=extra)


def models_from_environment(*, tenant, oid, origin, host, client_id, secret,
                            other_jwt_keys, other_storage_keys, other_bearers):
    backend_url = os.environ.get("MODELS_BACKEND_URL")
    if not backend_url:
        return []
    jwt_key = runtime.read_private(os.environ["MODELS_JWT_KEY_FILE"])
    storage_key = runtime.read_private(os.environ["MODELS_STORAGE_KEY_FILE"])
    bearer = runtime.read_private(os.environ["MODELS_BACKEND_TOKEN_FILE"]).decode("ascii")
    if len(jwt_key) < 32 or jwt_key in other_jwt_keys:
        raise ValueError("models JWT key must be independent and sufficiently long")
    if storage_key in other_storage_keys or bearer in other_bearers:
        raise ValueError("models encryption key and backend bearer must be independent")
    store = runtime.encrypted_store(os.environ["MODELS_STATE_DIR"], storage_key)
    provider = AzureProvider(client_id=client_id, client_secret=secret, tenant_id=tenant,
                             required_scopes=[MODELS_SCOPE], base_url=origin + MODELS_AUTH,
                             resource_base_url=origin, client_storage=store,
                             jwt_signing_key=jwt_key, require_authorization_consent=True,
                             enable_cimd=False, fastmcp_access_token_expiry_seconds=900,
                             allowed_client_redirect_uris=REDIRECTS)
    return models_routes(provider, backend_url=backend_url, backend_bearer=bearer, tenant=tenant,
                         oid=oid, public_origin=origin, trusted_host=host)
