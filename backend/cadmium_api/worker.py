"""CLI entry: celery -A cadmium_api.worker:app worker -Q cadmium.model-processing."""

from .broker import create_celery

app = create_celery()
