import asyncio
import json
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from websockets.asyncio.server import unix_serve
from websockets.exceptions import ConnectionClosed

from samaya.codex.adapter import Adapter


async def test_user_event_reader_works_while_rpc_workers_are_busy(tmp_path):
    send_event = asyncio.Event()

    async def daemon(ws):
        try:
            async for raw in ws:
                message = json.loads(raw)
                if message.get("method") == "initialize":
                    await ws.send(
                        json.dumps(
                            {
                                "id": message["id"],
                                "result": {"userAgent": "codex/0.163.0"},
                            }
                        )
                    )
                elif message.get("method") == "initialized":
                    await send_event.wait()
                    await ws.send(
                        json.dumps(
                            {
                                "method": "item/started",
                                "params": {
                                    "threadId": "t",
                                    "turnId": "one",
                                    "item": {"id": "input", "type": "userMessage"},
                                },
                            }
                        )
                    )
        except ConnectionClosed:
            pass

    loop = asyncio.get_running_loop()
    loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
    worker_busy = asyncio.Event()
    release_worker = threading.Event()

    def occupy_rpc_worker():
        loop.call_soon_threadsafe(worker_busy.set)
        release_worker.wait()

    socket = str(tmp_path / "event-reader.sock")
    async with unix_serve(daemon, socket):
        adapter = Adapter(socket)
        await adapter.start()
        occupied = loop.run_in_executor(None, occupy_rpc_worker)
        try:
            await asyncio.wait_for(worker_busy.wait(), 1)
            send_event.set()
            event = await asyncio.wait_for(adapter.event(), 2)
            assert event["params"]["item"]["id"] == "input"
            assert isinstance(event["_samayaBridgeAtMs"], (int, float))
            assert not occupied.done()
        finally:
            release_worker.set()
            send_event.set()
            await occupied
            await adapter.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method,result",
    [
        ("item/commandExecution/requestApproval", {"decision": "cancel"}),
        ("mcpServer/elicitation/request", {"action": "cancel", "content": None}),
    ],
)
async def test_sdk_bridge_never_auto_accepts_server_request(tmp_path, method, result):
    response_received = asyncio.Event()
    responses = []

    async def daemon(ws):
        try:
            async for raw in ws:
                message = json.loads(raw)
                if message.get("method") == "initialize":
                    await ws.send(
                        json.dumps(
                            {
                                "id": message["id"],
                                "result": {"userAgent": "codex/0.160.0"},
                            }
                        )
                    )
                elif message.get("method") == "initialized":
                    await ws.send(
                        json.dumps(
                            {
                                "id": 7,
                                "method": method,
                                "params": {
                                    "threadId": "test",
                                    "turnId": "one",
                                    "command": "echo approval",
                                },
                            }
                        )
                    )
                elif message.get("id") == 7 and "result" in message:
                    responses.append(message)
                    response_received.set()
        except ConnectionClosed:
            pass

    socket = str(tmp_path / "daemon.sock")
    async with unix_serve(daemon, socket):
        adapter = Adapter(socket)
        try:
            await adapter.start()
            event = await asyncio.wait_for(adapter.event(), 5)
            assert event["id"] == 7 and event["method"] == method
            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(response_received.wait(), 0.1)
            sent = await adapter.request(
                "samaya/serverRequest/respond",
                {"id": 7, "result": result},
            )
            await asyncio.wait_for(response_received.wait(), 5)
            assert sent == {"sent": True}
            assert responses == [{"id": 7, "result": result}]
        finally:
            await adapter.close()


@pytest.mark.asyncio
async def test_bridge_accepts_large_history_and_keeps_connection(tmp_path):
    payload = "x" * (65 * 1024 * 1024)

    async def daemon(ws):
        try:
            async for raw in ws:
                message = json.loads(raw)
                if "id" not in message:
                    continue
                result = (
                    {"text": payload}
                    if message.get("method") == "thread/read"
                    else {"userAgent": "codex/0.160.0"}
                )
                await ws.send(json.dumps({"id": message["id"], "result": result}))
        except ConnectionClosed:
            pass

    socket = str(tmp_path / "large.sock")
    async with unix_serve(daemon, socket):
        adapter = Adapter(socket)
        try:
            await adapter.start()
            result = await asyncio.wait_for(adapter.request("thread/read", {}), 30)
            assert result["text"] == payload
            assert await adapter.request("ping", {}) == {"userAgent": "codex/0.160.0"}
        finally:
            await adapter.close()
