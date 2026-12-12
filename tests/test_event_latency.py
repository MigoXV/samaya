"""Exercise the real SDK, bridge, replay store and concurrent reads without a live daemon."""

import asyncio
import json
import math
import tempfile
import time

from websockets.asyncio.server import unix_serve
from websockets.exceptions import ConnectionClosed

from samaya.codex.adapter import Adapter
from samaya.config import Settings
from samaya.runtime import Runtime
from samaya.store import Store


async def test_input_amid_streams_and_history(tmp_path):
    ready = asyncio.Event()
    expected = []
    latencies = []
    methods = (
        "item/agentMessage/delta",
        "item/plan/delta",
        "item/commandExecution/outputDelta",
    )

    async def burst(ws):
        for block in range(30):
            for n in range(160):
                event = {
                    "method": methods[n % 3],
                    "params": {
                        "threadId": str(n % 4),
                        "turnId": "turn",
                        "itemId": str(n % 3),
                        "delta": str(block * 160 + n),
                    },
                }
                expected.append(event)
                await ws.send(json.dumps(event))
            event = {
                "method": "item/started",
                "emittedAtMs": time.time_ns() / 1_000_000,
                "params": {
                    "threadId": "target",
                    "turnId": "turn",
                    "item": {"id": str(block), "type": "userMessage"},
                },
            }
            expected.append(event)
            await ws.send(json.dumps(event))
            await asyncio.sleep(0.005)

    async def daemon(ws):
        producer = None
        try:
            async for raw in ws:
                request = json.loads(raw)
                if request.get("method") == "initialized":
                    producer = asyncio.create_task(burst(ws))
                    ready.set()
                elif "id" in request:
                    result = (
                        {"data": ["x" * 4096] * 128}
                        if request["method"] == "thread/items/list"
                        else {"userAgent": "codex/0.163.0"}
                    )
                    await ws.send(json.dumps({"id": request["id"], "result": result}))
        except ConnectionClosed:
            pass
        finally:
            if producer:
                await producer

    store = Store(tmp_path)
    runtime = Runtime(Settings(data_dir=tmp_path), store)
    commits = 0

    def count_commits(sql):
        nonlocal commits
        if sql == "COMMIT":
            commits += 1

    store.db.set_trace_callback(count_commits)

    async def consume():
        while len(latencies) < 30:
            event = await adapter.event()
            await runtime.receive(event)
            if isinstance(event, dict) and event.get("method") == "item/started":
                latencies.append(time.time_ns() / 1_000_000 - event["emittedAtMs"])

    async def history():
        await ready.wait()
        for _ in range(5):
            result = await adapter.request("thread/items/list", {})
            assert len(result["data"]) == 128
            await asyncio.sleep(0.01)

    try:
        with tempfile.TemporaryDirectory() as directory:
            socket = directory + "/test.sock"
            async with unix_serve(daemon, socket):
                adapter = Adapter(socket)
                await adapter.start()
                try:
                    await asyncio.wait_for(asyncio.gather(consume(), history()), 45)
                finally:
                    await adapter.close()
        records = []
        while page := store.events(len(records)):
            records.extend(page)
        assert [r["id"] for r in records] == list(range(1, len(expected) + 1))
        assert [r["data"] for r in records] == expected
        p95 = sorted(latencies)[math.ceil(0.95 * len(latencies)) - 1]
        print(f"events={len(expected)} commits={commits} input_p95_ms={p95:.1f}")
        assert commits < len(records) // 4
    finally:
        store.close()


async def test_idle_delta_flush_and_request_barrier():
    delta = {"method": "item/plan/delta", "params": {"delta": "a"}}
    request = {"method": "item/tool/requestUserInput", "id": 7, "params": {}}
    release = asyncio.Event()

    async def daemon(ws):
        async for raw in ws:
            message = json.loads(raw)
            if message.get("method") == "initialize":
                await ws.send(
                    json.dumps(
                        {"id": message["id"], "result": {"userAgent": "codex/0.163.0"}}
                    )
                )
            elif message.get("method") == "initialized":
                await ws.send(json.dumps(delta))
                await asyncio.wait_for(release.wait(), 5)
                await ws.send(json.dumps(delta))
                await ws.send(json.dumps(request))

    with tempfile.TemporaryDirectory() as directory:
        socket = directory + "/timer.sock"
        async with unix_serve(daemon, socket):
            adapter = Adapter(socket)
            await adapter.start()
            try:
                assert await asyncio.wait_for(adapter.event(), 2) == [delta]
                release.set()
                assert await asyncio.wait_for(adapter.event(), 2) == [delta]
                assert await asyncio.wait_for(adapter.event(), 2) == request
            finally:
                release.set()
                await adapter.close()


async def test_batch_activity_filter_and_replay(tmp_path):
    store = Store(tmp_path)
    runtime = Runtime(Settings(data_dir=tmp_path), store)
    runtime.sessions.guardian_threads.add("guardian")
    runtime.hide_title_thread("title")
    try:
        deltas = [
            {"method": "item/plan/delta", "params": {"threadId": tid, "turnId": "a"}}
            for tid in ("one", "guardian", "two", "one", "title")
        ]
        wake = runtime.changed.event
        await runtime.receive(deltas)
        assert wake.is_set()
        assert [row["data"] for row in store.events(0)] == [
            deltas[i] for i in (0, 2, 3)
        ]
        assert store.activities()["one"]["lastActivityId"] == 3
        assert runtime.monitor.activities["two"]["lastActivityId"] == 2
        assert await store.first_turn_event("one", "a", 3) == 1
        assert await store.first_turn_event("two", "a", 3) == 2
    finally:
        store.close()
