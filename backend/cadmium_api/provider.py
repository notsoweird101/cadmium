"""Small async Supabase API adapter. Row requests preserve the caller's RLS role."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, TypeGuard
from urllib.parse import parse_qs, quote, unquote, urlsplit

import httpx

from .errors import ProviderError

Rows = list[dict[str, Any]]
Filters = Mapping[str, str]


def asset_path(value: object) -> TypeGuard[str]:
    return (
        isinstance(value, str)
        and 0 < len(value) <= 1024
        and not any(ord(c) < 32 or c == "\\" for c in value)
        and not any(part in {"", ".", ".."} for part in value.split("/"))
    )


def owned_path(path: object, owner: str) -> TypeGuard[str]:
    return bool(owner) and asset_path(path) and path.startswith(f"{owner}/")


def asset_paths(row: Mapping[str, Any]) -> list[str]:
    files = row.get("source_files") or []
    paths = [row.get(field) for field in ("original_path", "glb_path", "thumbnail_path")]
    if isinstance(files, list):
        paths.extend(f.get("path") for f in files if isinstance(f, dict))
    return list(dict.fromkeys(path for path in paths if isinstance(path, str)))


def _data(response: httpx.Response) -> Any:
    if not response.content:
        return None
    try:
        return response.json()
    except (ValueError, RecursionError):
        raise ProviderError() from None


def _rows(data: object) -> Rows:
    if not isinstance(data, list) or not all(isinstance(row, dict) for row in data):
        raise ProviderError()
    return data


def _check(response: httpx.Response) -> None:
    if response.is_success:
        return
    try:
        body = _data(response)
    except ProviderError:
        body = None
    code = body.get("code") if isinstance(body, dict) else None
    reason = body.get("message") if isinstance(body, dict) else None
    raise ProviderError(response.status_code, code if isinstance(code, str) else None, reason)


@dataclass(frozen=True, slots=True)
class Provider:
    http: httpx.AsyncClient
    url: str
    api_key: str = field(repr=False)
    access_token: str | None = field(default=None, repr=False)

    def _headers(self) -> dict[str, str]:
        headers = {"apikey": self.api_key}
        # Legacy anon/service JWTs need Authorization; new sb_* keys go only in apikey.
        token = self.access_token or (None if self.api_key.startswith("sb_") else self.api_key)
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    async def _request(self, method: str, path: str, *, headers: dict[str, str] | None = None, **kwargs: Any) -> httpx.Response:
        try:
            response = await self.http.request(method, self.url + path, headers={**self._headers(), **(headers or {})}, **kwargs)
        except httpx.HTTPError:
            raise ProviderError() from None
        _check(response)
        return response

    async def rows(self, table: str, columns: str = "*", *, filters: Filters | None = None, order: str | None = None,
                   limit: int | None = None, offset: int | None = None) -> Rows:
        params: dict[str, Any] = {"select": columns, **(filters or {})}
        if order:
            params["order"] = order
        if limit is not None:
            params["limit"] = limit
        if offset is not None:
            params["offset"] = offset
        return _rows(_data(await self._request("GET", f"/rest/v1/{table}", params=params)))

    async def one(self, table: str, columns: str = "*", *, filters: Filters | None = None, order: str | None = None) -> dict | None:
        rows = await self.rows(table, columns, filters=filters, order=order, limit=1)
        return rows[0] if rows else None

    async def count(self, table: str, *, filters: Filters | None = None) -> int:
        response = await self._request("HEAD", f"/rest/v1/{table}", params={"select": "*", **(filters or {})},
                                       headers={"Prefer": "count=exact"})
        count = response.headers.get("content-range", "").rsplit("/", 1)[-1]
        if not count.isascii() or not count.isdigit():
            raise ProviderError()
        return int(count)

    async def _mutation(self, method: str, table: str, *, filters: Filters | None = None,
                        returning: bool = False, upsert: bool = False, **kwargs: Any) -> Rows:
        if method != "POST" and not filters:
            raise ValueError("A write requires filters")
        prefer = "return=representation" if returning else "return=minimal"
        if upsert:
            prefer += ",resolution=merge-duplicates"
        response = await self._request(method, f"/rest/v1/{table}", params=filters, headers={"Prefer": prefer}, **kwargs)
        return _rows(_data(response)) if returning else []

    async def insert(self, table: str, payload: Mapping[str, Any], *, returning: bool = False, upsert: bool = False) -> Rows:
        return await self._mutation("POST", table, json=payload, returning=returning, upsert=upsert)

    async def update(self, table: str, payload: Mapping[str, Any], *, filters: Filters, returning: bool = False) -> Rows:
        return await self._mutation("PATCH", table, json=payload, filters=filters, returning=returning)

    async def delete(self, table: str, *, filters: Filters, returning: bool = False) -> Rows:
        return await self._mutation("DELETE", table, filters=filters, returning=returning)

    async def rpc(self, name: str, args: Mapping[str, Any] | None = None) -> Any:
        return _data(await self._request("POST", f"/rest/v1/rpc/{name}", json=args or {}))

    async def auth_user(self) -> dict:
        data = _data(await self._request("GET", "/auth/v1/user"))
        if not isinstance(data, dict):
            raise ProviderError()
        return data

    async def auth_delete_user(self, user_id: str) -> None:
        try:
            await self._request("DELETE", f"/auth/v1/admin/users/{quote(user_id, safe='')}", json={"should_soft_delete": False})
        except ProviderError as exc:
            if exc.status != 404:
                raise

    @staticmethod
    def _object(path: str) -> str:
        if not asset_path(path):
            raise ProviderError()
        return f"models/{quote(path, safe='/')}"

    @staticmethod
    def _signed_token(value: object, prefix: str, path: str) -> str:
        try:
            if not isinstance(value, str) or not value.startswith(prefix) or "\\" in value or any(ord(c) < 32 for c in value):
                raise ProviderError()
            url = urlsplit(value)
            tokens = parse_qs(url.query, max_num_fields=16).get("token", [])
            if url.scheme or url.netloc or url.fragment or unquote(url.path) != prefix + path or len(tokens) != 1:
                raise ProviderError()
            return tokens[0]
        except ValueError:
            raise ProviderError() from None

    def _signed_url(self, value: object, path: str, download: bool) -> str:
        token = self._signed_token(value, "/object/sign/models/", path)
        return f"{self.url}/storage/v1/object/sign/{self._object(path)}?token={quote(token, safe='')}" + ("&download=" if download else "")

    async def storage_sign(self, path: str, ttl: int = 60, *, download: bool = False) -> str:
        data = _data(await self._request("POST", f"/storage/v1/object/sign/{self._object(path)}", json={"expiresIn": ttl}))
        return self._signed_url(data.get("signedURL") if isinstance(data, dict) else None, path, download)

    async def storage_sign_many(self, paths: Sequence[str], ttl: int, *, download: bool = False) -> dict[str, str]:
        paths = list(dict.fromkeys(path for path in paths if asset_path(path)))
        result = {}
        for i in range(0, len(paths), 100):
            batch = paths[i:i + 100]
            response = await self._request("POST", "/storage/v1/object/sign/models", json={"paths": batch, "expiresIn": ttl})
            for row in _rows(_data(response)):
                path = row.get("path")
                if isinstance(path, str) and path in batch and row.get("signedURL") and not row.get("error"):
                    result[path] = self._signed_url(row["signedURL"], path, download)
        return result

    async def storage_signed_upload(self, path: str) -> str:
        response = await self._request("POST", f"/storage/v1/object/upload/sign/{self._object(path)}", json={})
        data = _data(response)
        signed = data.get("url") if isinstance(data, dict) else None
        return self._signed_token(signed, "/object/upload/sign/models/", path)

    async def storage_info(self, path: str) -> dict:
        data = _data(await self._request("GET", f"/storage/v1/object/info/{self._object(path)}"))
        if not isinstance(data, dict):
            raise ProviderError()
        return data

    async def storage_list(self, prefix: str, *, limit: int = 1000, offset: int = 0) -> Rows:
        response = await self._request("POST", "/storage/v1/object/list/models", json={
            "prefix": prefix, "limit": limit, "offset": offset, "sortBy": {"column": "name", "order": "asc"},
        })
        return _rows(_data(response))

    async def storage_remove(self, paths: Sequence[str]) -> None:
        if not paths:
            return
        if not all(asset_path(path) for path in paths):
            raise ProviderError()
        await self._request("DELETE", "/storage/v1/object/models", json={"prefixes": list(paths)})

    async def storage_upload(self, path: str, data: bytes, content_type: str) -> None:
        await self._request("POST", f"/storage/v1/object/{self._object(path)}", content=data,
                            headers={"Content-Type": content_type, "x-upsert": "false"})

    async def open_asset(self, url: str, *, range_header: str | None = None) -> httpx.Response:
        # Never follow redirects or forward keys to a signed URL. Accept only the configured Storage origin.
        target, base = httpx.URL(url), httpx.URL(self.url)
        if (target.scheme, target.host, target.port) != (base.scheme, base.host, base.port) or not target.path.startswith("/storage/v1/object/sign/models/") or target.userinfo:
            raise ProviderError()
        headers = {"Accept-Encoding": "identity"}
        if range_header:
            headers["Range"] = range_header
        try:
            request = self.http.build_request("GET", target, headers=headers)
            response = await self.http.send(request, stream=True, follow_redirects=False)
        except httpx.HTTPError:
            raise ProviderError() from None
        if not response.is_success or response.headers.get("content-encoding", "identity").lower() != "identity":
            await response.aclose()
            raise ProviderError(response.status_code)
        return response
