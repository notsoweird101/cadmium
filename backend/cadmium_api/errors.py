class ApiError(Exception):
    """A stable, deliberately client-visible message."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


JOB_REASONS = frozenset({
    "invalid_request", "invalid_file", "reservation_unavailable", "idempotency_conflict",
    "quota_exceeded", "permission_revoked", "revision_conflict", "dependency_unavailable",
})


class ProviderError(Exception):
    """A categorized upstream failure; never expose the response body or URL."""

    def __init__(self, status: int = 503, code: str | None = None, reason: str | None = None) -> None:
        super().__init__("Upstream request failed")
        self.status = status
        self.code = code
        self.reason = reason if code == "P0001" and isinstance(reason, str) and reason in JOB_REASONS else None