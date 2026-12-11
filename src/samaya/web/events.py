"""Scoped browser SSE replay and live monitor patches."""

import asyncio
import json
import logging
from collections.abc import Collection
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse

from samaya.input_timing import elapsed_ms, is_user_message_start, wall_ms
from samaya.sessions.models import is_guardian_thread

logger = logging.getLogger(__name__)

GLOBAL_METHODS = {
    "thread/settings/updated",
    "samaya/connection",
    "samaya/requestChanged",
    "samaya/asyncQuestionsChanged",
    "samaya/operation",
    "serverRequest/resolved",
    "turn/completed",
    "turn/started",
}


def scoped_event(
    event: dict,
    scope: str,
    thread_id: str | None,
    turn_id: str | None,
    guardian_threads: Collection[str] = (),
):
    method, params = event.get("method"), event.get("params", {})
    thread = params.get("thread") or {}
    tid = params.get("threadId") or thread.get("id")
    if tid in guardian_threads or (
        tid and tid == thread.get("id") and is_guardian_thread(thread)
    ):
        return None
    if scope == "global":
        if method not in GLOBAL_METHODS:
            return None
        if method == "thread/settings/updated":
            return {
                "method": method,
                "params": {
                    "threadId": params.get("threadId"),
                    "mode": (
                        params.get("threadSettings", {}).get("collaborationMode") or {}
                    ).get("mode"),
                },
            }
        if method in ("turn/completed", "turn/started"):
            # Completion listeners need identity/status, never full turn history.
            turn = params.get("turn", {})
            return {
                "method": method,
                "params": {
                    "threadId": params.get("threadId"),
                    "turn": {k: turn[k] for k in ("id", "status") if k in turn},
                },
            }
    elif scope == "thread":
        if params.get("threadId") != thread_id:
            return None
        if (
            turn_id
            and (params.get("turnId") or params.get("turn", {}).get("id")) != turn_id
        ):
            return None
    return event


def register_events(application: FastAPI) -> None:
    def service():
        return application.state.runtime

    @application.get("/api/events")
    async def events(
        request: Request,
        after: int | None = None,
        scope: Literal["all", "global", "thread"] = "all",
        threadId: str | None = None,
        turnId: str | None = None,
        compact: bool = False,
        recordFields: bool = False,
        replayTurn: bool = False,
    ):
        if scope == "thread" and not threadId:
            raise HTTPException(400, "对话订阅需要 threadId")
        if replayTurn and (scope != "thread" or not turnId):
            raise HTTPException(400, "回放需要指定轮次")
        store = application.state.store
        head = store.cursor()
        try:
            explicit = after is not None or bool(request.headers.get("last-event-id"))
            cursor = (
                max(after or 0, int(request.headers.get("last-event-id", "0")))
                if explicit
                else head
            )
            if not explicit and replayTurn:
                first = await store.first_turn_event(threadId, turnId, head)
                if first is not None:
                    cursor = first - 1
            if cursor < 0 or cursor > head:
                raise ValueError
        except ValueError:
            raise HTTPException(400, "无效事件游标")

        async def stream():
            nonlocal cursor
            runtime = service()
            monitor = runtime.monitor
            guardian_threads = runtime.sessions.guardian_threads
            monitor_cursor = monitor.revision
            # Capture before the browser fetches a snapshot: events racing that
            # fetch remain replayable. First connections never replay old work.
            yield f"event: snapshot\ndata: {json.dumps({'cursor': head})}\n\n"
            while not await request.is_disconnected():
                wake = runtime.changed.event
                if store.event_floor() > cursor + 1:
                    cursor = store.cursor()
                    yield f"event: snapshot\ndata: {json.dumps({'cursor': cursor, 'reason': 'cursor-expired'})}\n\n"
                rows = store.events(cursor)
                for row in rows:
                    cursor = row["id"]
                    event = scoped_event(
                        row["data"], scope, threadId, turnId, guardian_threads
                    )
                    if event is not None:
                        if scope == "thread" and is_user_message_start(event):
                            logger.info(
                                "input sse seq=%s journal_to_sse_ms=%s",
                                cursor,
                                elapsed_ms(row["created"] * 1000, wall_ms()),
                            )
                        yield f"id: {cursor}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
                if rows:
                    # Advance Last-Event-ID even when all records were filtered.
                    yield f"id: {cursor}\nevent: cursor\ndata: {{}}\n\n"
                if scope != "thread":
                    patches = monitor.patches
                    if compact and recordFields:
                        patches = monitor.compact_patches.patches
                    if patches and monitor_cursor < patches[0]["revision"] - 1:
                        yield f"event: snapshot\ndata: {json.dumps({'cursor': store.cursor()})}\n\n"
                        monitor_cursor = monitor.revision
                    outgoing = (
                        [monitor.compact_patches.after(monitor_cursor)]
                        if compact and recordFields
                        else list(patches)
                    )
                    for patch in outgoing:
                        if patch and patch["revision"] > monitor_cursor:
                            monitor_cursor = patch["revision"]
                            payload = json.dumps(
                                patch, ensure_ascii=False, separators=(",", ":")
                            )
                            yield f"event: monitor\ndata: {payload}\n\n"
                if rows:
                    continue
                try:
                    await asyncio.wait_for(wake.wait(), 15)
                except asyncio.TimeoutError:
                    if compact:
                        yield "event: heartbeat\ndata: {}\n\n"
                    else:
                        yield ": heartbeat\n\n"

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"X-Accel-Buffering": "no"},
        )
