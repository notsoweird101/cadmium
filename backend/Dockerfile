FROM python:3.11-slim
COPY --from=ghcr.io/astral-sh/uv:0.12.8 /uv /usr/local/bin/uv
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 UV_PYTHON_DOWNLOADS=never
ENV CADMIUM_REQUIRE_GATEWAY=true CADMIUM_EXPOSE_DOCS=false
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project
COPY cadmium_api ./cadmium_api
USER 10001
EXPOSE 8015
CMD ["/app/.venv/bin/uvicorn", "cadmium_api.main:app", "--host", "0.0.0.0", "--port", "8015", "--no-access-log"]