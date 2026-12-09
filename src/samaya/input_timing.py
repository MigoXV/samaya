"""Timing for input delivery, without logging message content."""

import time
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar

input_phases: ContextVar[dict[str, float] | None] = ContextVar(
    "input_phases", default=None
)


@contextmanager
def input_phase(name: str) -> Iterator[None]:
    phases = input_phases.get()
    if phases is None:
        yield
        return
    started = time.perf_counter()
    try:
        yield
    finally:
        phases[name] = round((time.perf_counter() - started) * 1000, 1)


def is_user_message_start(event: dict) -> bool:
    return event.get("method") == "item/started" and (
        ((event.get("params") or {}).get("item") or {}).get("type") == "userMessage"
    )


def wall_ms() -> float:
    return time.time_ns() / 1_000_000


def elapsed_ms(earlier: float | None, later: float | None) -> float | None:
    if isinstance(earlier, (int, float)) and isinstance(later, (int, float)):
        return round(later - earlier, 1)
    return None
