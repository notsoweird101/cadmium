"""Importable Celery tasks: spawn/fork children load the same task registry."""

import asyncio

from celery import shared_task

from .deps import is_uuid
from .job_runtime import execute_job, worker_context


async def work(job_id: str, kind: str) -> None:
    async with worker_context() as ctx:
        await execute_job(ctx, job_id, kind)


async def notification(job_id: str) -> None:
    if not is_uuid(job_id):
        return
    async with worker_context() as ctx:
        await ctx.admin.rpc("deliver_job_notification", {"p_job": job_id})


@shared_task(name="cadmium.process_model", ignore_result=True)
def process_model(job_id: str) -> None:
    asyncio.run(work(job_id, "model"))


@shared_task(name="cadmium.prepare_download", ignore_result=True)
def prepare_download(job_id: str) -> None:
    asyncio.run(work(job_id, "download"))


@shared_task(name="cadmium.notify", ignore_result=True)
def notify(job_id: str) -> None:
    asyncio.run(notification(job_id))
