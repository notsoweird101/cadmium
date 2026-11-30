"""FastAPI composition root and shared HTTP policy."""

import hmac
import logging
from contextlib import asynccontextmanager
from http.cookiejar import CookieJar, DefaultCookiePolicy

import httpx
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers, MutableHeaders
from starlette.exceptions import HTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .cache import RevisionCache
from .config import Settings
from .deps import Context
from .errors import ApiError, ProviderError
from .features import account, community, jobs, media, models, operations, uploads, views, workspace

_PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_LOG = logging.getLogger(__name__)


class ApiBoundary:
    def __init__(self, app: ASGIApp, secret: str) -> None:
        self.app = app
        self.secret = secret.encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not (scope["path"] == "/api" or scope["path"].startswith("/api/")):
            await self.app(scope, receive, send)
            return
        supplied = Headers(scope=scope).get("x-cadmium-gateway", "").encode()
        if self.secret and not hmac.compare_digest(self.secret, supplied):
            await JSONResponse({"error": "Unauthorized"}, status_code=401, headers=_PRIVATE)(scope, receive, send)
            return

        async def api_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for key, value in _PRIVATE.items():
                    headers.setdefault(key, value)
            await send(message)

        await self.app(scope, receive, api_headers)


def create_app(settings: Settings | None = None, *, transport: httpx.AsyncBaseTransport | None = None) -> FastAPI:
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # httpx INFO logs full URIs, which can contain signed Storage tokens.
        for name in ("httpx", "httpcore"):
            logging.getLogger(name).setLevel(logging.WARNING)
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(20, connect=5), limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
            follow_redirects=False, trust_env=False, transport=transport,
            cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=())),
        ) as client:
            app.state.http = client
            cache = RevisionCache.connect(settings)
            app.state.revision_cache = cache
            try:
                yield
            finally:
                if cache is not None:
                    await cache.aclose()

    app = FastAPI(title="CADmium API", version="1.0.0", lifespan=lifespan, redirect_slashes=False,
                  docs_url="/docs" if settings.expose_docs else None, redoc_url=None,
                  openapi_url="/openapi.json" if settings.expose_docs else None)
    app.state.settings = settings
    app.add_middleware(ApiBoundary, secret=settings.gateway_secret)
    for feature in (models, views, uploads, community, workspace, account, media, operations, jobs):
        app.include_router(feature.router, prefix="/api")

    @app.exception_handler(ApiError)
    async def api_error(_request: Request, error: ApiError):
        return JSONResponse({"error": error.message}, status_code=error.status, headers=_PRIVATE)

    @app.exception_handler(ProviderError)
    async def upstream_error(_request: Request, error: ProviderError):
        _LOG.warning("CADmium dependency request failed (status=%s)", error.status)
        return JSONResponse({"error": "A cloud service is temporarily unavailable. Please try again."}, status_code=503, headers=_PRIVATE)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, _error: RequestValidationError):
        return JSONResponse({"error": "Invalid request."}, status_code=400, headers=_PRIVATE)

    @app.exception_handler(HTTPException)
    async def http_error(_request: Request, error: HTTPException):
        return JSONResponse({"error": error.detail}, status_code=error.status_code, headers={**_PRIVATE, **(error.headers or {})})

    @app.get("/healthz", tags=["health"])
    async def health():
        return JSONResponse({"status": "ok"}, headers=_PRIVATE)

    @app.get("/readyz", tags=["health"])
    async def readiness(request: Request):
        if not settings.configured or not settings.supabase_service_role_key:
            return JSONResponse({"status": "not_ready"}, status_code=503, headers=_PRIVATE)
        ctx = Context(settings, request.app.state.http)
        try:
            await ctx.db.rows("models", "id", limit=1)
        except ProviderError:
            return JSONResponse({"status": "not_ready"}, status_code=503, headers=_PRIVATE)
        return JSONResponse({"status": "ready"}, headers=_PRIVATE)

    return app


app = create_app()