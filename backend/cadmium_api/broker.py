"""RabbitMQ topology and Celery configuration. No database/file payloads in messages."""

import os
import re
import ssl
from urllib.parse import urlsplit

from celery import Celery
from kombu import Exchange, Queue

from .deps import is_uuid

TASKS = {"model": "cadmium.process_model", "download": "cadmium.prepare_download", "notify": "cadmium.notify"}


def create_celery(url: str | None = None, namespace: str | None = None) -> Celery:
    url = url if url is not None else os.environ.get("CADMIUM_BROKER_URL", "")
    namespace = namespace or os.environ.get("CADMIUM_QUEUE_NAMESPACE", "cadmium")
    try:
        parsed = urlsplit(url)
        valid = parsed.scheme in {"amqp", "amqps"} and parsed.hostname and parsed.port != 0 and not (parsed.query or parsed.fragment)
    except ValueError:
        valid = False
    if not valid:
        raise ValueError("CADMIUM_BROKER_URL must explicitly name an AMQP(S) broker and vhost.")
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", namespace):
        raise ValueError("CADMIUM_QUEUE_NAMESPACE must be 1–32 lowercase letters, digits, underscores or hyphens.")
    exchange = Exchange(namespace + ".tasks", type="direct", durable=True)
    dead = Exchange(namespace + ".dead", type="fanout", durable=True)
    queues = {
        kind: Queue(namespace + "." + suffix, exchange=exchange, routing_key=suffix, durable=True,
                    queue_arguments={"x-queue-type": "quorum", "x-delivery-limit": 5, "x-dead-letter-exchange": dead.name})
        for kind, suffix in (("model", "model-processing"), ("download", "exports"), ("notify", "notifications"))
    }
    app = Celery("cadmium_jobs", broker=url, backend=None, include=["cadmium_api.tasks"])
    app.conf.update(
        task_queues=tuple(queues.values()),
        task_routes={TASKS[kind]: {"queue": queue.name, "routing_key": queue.routing_key} for kind, queue in queues.items()},
        task_default_queue=queues["notify"].name,
        task_default_exchange=exchange.name,
        task_default_exchange_type="direct",
        task_default_routing_key=queues["notify"].routing_key,
        task_create_missing_queues=False,
        task_serializer="json", accept_content=["json"], result_serializer="json",
        task_ignore_result=True, task_store_errors_even_if_ignored=False,
        task_acks_late=True, task_acks_on_failure_or_timeout=True, task_reject_on_worker_lost=True,
        worker_prefetch_multiplier=1, worker_concurrency=1, worker_max_tasks_per_child=20,
        worker_max_memory_per_child=1_500_000, worker_enable_remote_control=False,
        task_soft_time_limit=660, task_time_limit=720,
        task_publish_retry=False, task_default_delivery_mode="persistent",
        broker_transport_options={"confirm_publish": True, "read_timeout": 10, "write_timeout": 10},
        broker_connection_timeout=5, broker_connection_retry_on_startup=True, broker_heartbeat=30,
        broker_use_ssl={"cert_reqs": ssl.CERT_REQUIRED} if parsed.scheme == "amqps" else False,
        timezone="UTC", enable_utc=True,
    )
    # This queue is deliberately not in task_queues: normal workers must not execute dead letters.
    app.cadmium_dead_queue = Queue(namespace + ".dead", exchange=dead, durable=True,
                                   queue_arguments={"x-queue-type": "quorum", "x-message-ttl": 604800000})
    app.cadmium_queues = queues

    # Importable shared tasks also register in spawn-based prefork children.
    app.loader.import_task_module("cadmium_api.tasks")
    return app


def publish_event(app: Celery, event: dict) -> None:
    """Return only after broker confirmation; a caller then acknowledges the SQL outbox."""
    kind = "notify" if event.get("event") == "notify" else event.get("kind")
    if event.get("event") not in {"execute", "notify"} or kind not in TASKS or not all(is_uuid(event.get(key)) for key in ("id", "job_id")):
        raise ValueError("Invalid outbox event.")
    queue = app.cadmium_queues[kind]
    with app.connection_for_write() as connection:
        connection.ensure_connection(max_retries=0)
        app.cadmium_dead_queue.bind(connection).declare()
        with app.amqp.Producer(connection) as producer:
            app.send_task(TASKS[kind], args=[event["job_id"]], task_id=event["id"],
                          producer=producer, queue=queue.name, routing_key=queue.routing_key,
                          retry=False, ignore_result=True, delivery_mode=2, confirm_timeout=10)
