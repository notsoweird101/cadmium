"""Runtime configuration. No production values are needed for guest previews."""

import os
import re
from dataclasses import dataclass, field
from urllib.parse import unquote, urlsplit

DEFAULT_STORAGE_LIMIT = 2 * 1024**3
DEFAULT_REDIS_TTL = 60


@dataclass(frozen=True, slots=True)
class Settings:
    supabase_url: str = ""
    supabase_anon_key: str = field(default="", repr=False)
    supabase_service_role_key: str = field(default="", repr=False)
    gateway_secret: str = field(default="", repr=False)
    cron_secret: str = field(default="", repr=False)
    cloudinary_cloud_name: str = ""
    cloudinary_api_key: str = field(default="", repr=False)
    cloudinary_api_secret: str = field(default="", repr=False)
    storage_limit_bytes: int = DEFAULT_STORAGE_LIMIT
    expose_docs: bool = True
    require_gateway: bool = False
    redis_url: str = field(default="", repr=False)
    redis_namespace: str = "local"
    redis_ttl_seconds: int = DEFAULT_REDIS_TTL
    jobs_enabled: bool = False

    def __post_init__(self) -> None:
        if self.require_gateway and not self.gateway_secret:
            raise ValueError("CADMIUM_GATEWAY_SECRET is required in hosted mode.")
        if self.supabase_url:
            url = urlsplit(self.supabase_url)
            if not (
                url.scheme in {"http", "https"} and url.hostname and url.path in {"", "/"}
                and not (url.username or url.password or url.query or url.fragment)
            ):
                raise ValueError("SUPABASE_URL must be an HTTP(S) origin.")
        if self.storage_limit_bytes <= 0:
            raise ValueError("STORAGE_LIMIT_BYTES must be a positive integer.")
        if self.redis_url:
            try:
                redis_url = urlsplit(self.redis_url)
                valid = (
                    redis_url.scheme in {"redis", "rediss"} and bool(redis_url.hostname)
                    and redis_url.port != 0 and not (redis_url.fragment or redis_url.query)
                    and re.fullmatch(r"(?:/?|/[0-9]{1,4})", redis_url.path) is not None
                )
            except ValueError:
                valid = False
            if not valid:
                raise ValueError("CADMIUM_REDIS_URL must be a redis:// or rediss:// URL without query options or a fragment.")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", self.redis_namespace):
            raise ValueError("CADMIUM_REDIS_NAMESPACE must be 1–32 letters, digits, underscores or hyphens.")
        if not 1 <= self.redis_ttl_seconds <= 3_600:
            raise ValueError("CADMIUM_REDIS_TTL_SECONDS must be between 1 and 3600.")

    @property
    def configured(self) -> bool:
        return bool(self.supabase_url and self.supabase_anon_key)

    @classmethod
    def from_env(cls) -> "Settings":
        env = os.environ
        cloud = env.get("CLOUDINARY_CLOUD_NAME", "")
        key = env.get("CLOUDINARY_API_KEY", "")
        secret = env.get("CLOUDINARY_API_SECRET", "")
        if raw := env.get("CLOUDINARY_URL"):
            try:
                url = urlsplit(raw)
                if url.scheme == "cloudinary" and url.hostname and url.username and url.password:
                    cloud, key, secret = url.hostname, unquote(url.username), unquote(url.password)
            except ValueError:
                pass
        try:
            limit = int(env.get("STORAGE_LIMIT_BYTES") or DEFAULT_STORAGE_LIMIT)
        except ValueError:
            raise ValueError("STORAGE_LIMIT_BYTES must be a positive integer.") from None
        try:
            redis_ttl = int(env.get("CADMIUM_REDIS_TTL_SECONDS") or DEFAULT_REDIS_TTL)
        except ValueError:
            raise ValueError("CADMIUM_REDIS_TTL_SECONDS must be an integer.") from None
        return cls(
            supabase_url=env.get("SUPABASE_URL") or env.get("NEXT_PUBLIC_SUPABASE_URL", ""),
            supabase_anon_key=env.get("SUPABASE_ANON_KEY") or env.get("NEXT_PUBLIC_SUPABASE_ANON_KEY", ""),
            supabase_service_role_key=env.get("SUPABASE_SERVICE_ROLE_KEY", ""),
            gateway_secret=env.get("CADMIUM_GATEWAY_SECRET", ""),
            cron_secret=env.get("CRON_SECRET", ""),
            cloudinary_cloud_name=cloud,
            cloudinary_api_key=key,
            cloudinary_api_secret=secret,
            storage_limit_bytes=limit,
            expose_docs=env.get("CADMIUM_EXPOSE_DOCS", "true").lower() == "true",
            require_gateway=env.get("CADMIUM_REQUIRE_GATEWAY", "false").lower() == "true",
            redis_url=env.get("CADMIUM_REDIS_URL", ""),
            redis_namespace=env.get("CADMIUM_REDIS_NAMESPACE") or "local",
            redis_ttl_seconds=redis_ttl,
            jobs_enabled=env.get("CADMIUM_JOBS_ENABLED", "false").lower() == "true",
        )