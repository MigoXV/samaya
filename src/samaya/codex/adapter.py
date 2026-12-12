"""Version-pinned SDK compatibility boundary. No protocol requests in routes.

0.163.0 lacks a public external-daemon transport, raw request API and async
approval hook on AsyncCodex. Only this module accesses its private client.
"""

from __future__ import annotations

import asyncio
import sys
from concurrent.futures import ThreadPoolExecutor

from openai_codex import AsyncCodex, CodexConfig
from pydantic import BaseModel, ConfigDict

from samaya.input_timing import is_user_message_start, wall_ms


class ProtocolObject(BaseModel):
    model_config = ConfigDict(extra="allow")


class Adapter:
    def __init__(self, socket: str):
        self.event_reader: ThreadPoolExecutor | None = None
        self.sdk = AsyncCodex(
            CodexConfig(
                launch_args_override=(
                    sys.executable,
                    "-m",
                    "samaya.codex.bridge",
                    socket,
                ),
                client_name="samaya",
                client_title="Samaya",
                client_version="0.1.0",
                experimental_api=True,
            )
        )

    async def start(self) -> None:
        await self.sdk.__aenter__()

    async def close(self) -> None:
        try:
            await self.sdk.close()
        finally:
            if self.event_reader is not None:
                self.event_reader.shutdown(wait=False, cancel_futures=True)
                self.event_reader = None

    async def request(self, method: str, params: dict | None = None) -> dict:
        client = self.sdk._client
        params = params or {}
        if method == "turn/start":
            options = (
                {"clientUserMessageId": params["clientUserMessageId"]}
                if "clientUserMessageId" in params
                else None
            )
            response = await client.turn_start(
                params["threadId"], params["input"], params=options
            )
            client.unregister_turn_notifications(response.turn.id)
            return response.model_dump(mode="json", by_alias=True)
        if method == "turn/steer" and "clientUserMessageId" not in params:
            response = await client.turn_steer(
                params["threadId"], params["expectedTurnId"], params["input"]
            )
            return response.model_dump(mode="json", by_alias=True)
        if method == "turn/interrupt":
            response = await client.turn_interrupt(params["threadId"], params["turnId"])
            return response.model_dump(mode="json", by_alias=True)
        if method == "thread/name/set":
            response = await client.thread_set_name(params["threadId"], params["name"])
            return response.model_dump(mode="json", by_alias=True)
        response = await client.request(method, params, response_model=ProtocolObject)
        return response.model_dump(by_alias=True)

    async def structured_turn_start(self, params: dict) -> dict:
        # The SDK convenience call only forwards thread ID and input.
        response = await self.sdk._client.request(
            "turn/start", params, response_model=ProtocolObject
        )
        return response.model_dump(by_alias=True)

    def _read_event(self) -> dict | list[dict]:
        notification = self.sdk._client._sync.next_notification()
        if notification.method == "samaya/deltas":
            return notification.payload.params["events"]
        if notification.method != "samaya/event":
            raise RuntimeError("Unexpected SDK transport notification")
        event = notification.payload.params
        if is_user_message_start(event):
            # Timestamp in the reader thread, before scheduling the web loop.
            event["_samayaDequeuedAtMs"] = wall_ms()
        return event

    async def event(self) -> dict | list[dict]:
        if self.event_reader is None:
            self.event_reader = ThreadPoolExecutor(
                max_workers=1, thread_name_prefix="samaya-events"
            )
        # The SDK's asynchronous notification waiter uses the same executor as RPCs.
        return await asyncio.get_running_loop().run_in_executor(
            self.event_reader, self._read_event
        )
