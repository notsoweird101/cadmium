"""Supervised outbox/recovery process, separate from HTTP and CPU-heavy workers."""

import argparse
import asyncio
import logging
import signal
from collections.abc import Awaitable, Callable

from .broker import create_celery, publish_event
from .job_runtime import clean_artifacts, worker_context
from .provider import Provider

LOG = logging.getLogger(__name__)


async def dispatch_once(admin: Provider, publish: Callable[[dict], Awaitable[None]]) -> int:
    sent = 0
    # Claim one at a time: network delays cannot consume later messages' 60-second leases.
    for _ in range(20):
        events = await admin.rpc("claim_job_events", {"p_limit": 1})
        if not events:
            break
        event = events[0]
        await publish(event)
        if await admin.rpc("acknowledge_job_event", {"p_event": event["id"], "p_lease": event["lease_token"]}):
            sent += 1
    return sent


async def run(once: bool = False) -> None:
    app = create_celery()
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stopped.set)
    failures = 0
    try:
        async with worker_context() as ctx:
            while not stopped.is_set():
                try:
                    await ctx.admin.rpc("recover_background_jobs")
                    sent = await dispatch_once(ctx.admin, lambda event: asyncio.to_thread(publish_event, app, event))
                    removed = await clean_artifacts(ctx.admin)
                    LOG.info("Job dispatch cycle complete (published=%d, removed=%d)", sent, removed)
                    failures = 0
                except Exception:
                    # Never log a broker URL, HTTP URI, provider body, model name, or raw exception.
                    LOG.warning("Job dispatch cycle failed; durable events remain retryable.")
                    failures = min(failures + 1, 4)
                    if once:
                        raise RuntimeError("Job dispatch cycle failed; inspect sanitized metrics.") from None
                if once:
                    break
                try:
                    await asyncio.wait_for(stopped.wait(), timeout=min(60, 5 * 2**failures))
                except TimeoutError:
                    pass
    finally:
        app.close()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.remove_signal_handler(sig)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="Process one bounded cycle, then exit.")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    asyncio.run(run(args.once))


if __name__ == "__main__":
    main()
