import json

import pytest

from samaya.store import Store
from samaya.web.events import scoped_event


def test_catalog_events_are_small_and_migration_preserves_ids(tmp_path):
    store = Store(tmp_path)
    try:
        event = {"method": "app/list/updated", "params": {"data": "x" * 1_000_000}}
        first = store.event(event)
        assert len(json.dumps(store.events(0))) < 200
        store.db.execute(
            "INSERT INTO events(payload,created) VALUES(?,0)", (json.dumps(event),)
        )
        store.db.commit()
        head = store.cursor()
        assert len(json.dumps(store.events(0))) < 400
        assert store.compact_catalog_events()
        assert not store.compact_catalog_events()
        assert store.cursor() == head
        assert store.event_floor() == first
    finally:
        store.close()


def test_catalog_name_in_message_is_not_mistaken_for_catalog_event(tmp_path):
    store = Store(tmp_path)
    try:
        event = {
            "method": "item/agentMessage/delta",
            "params": {"delta": "app/list/updated"},
        }
        store.event(event)
        assert store.events(0)[0]["data"] == event
    finally:
        store.close()


def test_event_scopes_keep_completions_and_isolate_other_threads():
    event = {
        "method": "turn/completed",
        "params": {
            "threadId": "a",
            "turn": {"id": "t", "status": "completed", "items": ["private-body"]},
        },
    }
    result = scoped_event(event, "global", None, None)
    assert result["params"]["turn"] == {"id": "t", "status": "completed"}
    assert scoped_event(event, "thread", "b", "t") is None
    assert scoped_event(event, "thread", "a", "old") is None
    assert scoped_event(event, "thread", "a", "t") == event
    assert (
        scoped_event({"method": "item/agentMessage/delta"}, "global", None, None)
        is None
    )
    receipt = {
        "method": "samaya/operation",
        "params": {"operationId": "x", "state": "succeeded"},
    }
    assert scoped_event(receipt, "global", None, None) == receipt


def test_monitor_summary_removes_nested_bodies_without_changing_history():
    from samaya.monitoring.projection import Projection

    body = "x" * 2_000_000
    record = {
        "thread": {"id": "a", "cwd": "/demo", "preview": body, "turns": [body]},
        "turn": {
            "id": "t",
            "status": "completed",
            "items": [
                {
                    "id": "u",
                    "type": "userMessage",
                    "content": [{"type": "image", "url": body}],
                },
                {"id": "m", "type": "mcpToolCall", "result": {"content": body}},
                {"id": "a", "type": "agentMessage", "text": body},
                {"id": "f", "type": "fileChange", "changes": [{"diff": body}]},
            ],
        },
        "terminals": [],
        "error": None,
    }
    summary = Projection.summary_record(record)
    assert len(json.dumps(summary)) < 2000
    assert summary["turn"]["items"][-1]["changeCount"] == 1
    assert Projection.summary_record(summary) == summary
    assert len(record["turn"]["items"][2]["text"]) == 2_000_000
    assert summary["turn"]["items"][2]["summaryOnly"] is True


async def test_shared_cache_cancellation_invalidation_and_retry():
    import asyncio

    from samaya.cache import ReadCache

    cache = ReadCache()
    ready = asyncio.Event()
    calls = 0

    async def load():
        nonlocal calls
        calls += 1
        await ready.wait()
        return calls

    first = asyncio.create_task(cache.get("key", load))
    second = asyncio.create_task(cache.get("key", load))
    await asyncio.sleep(0.01)
    first.cancel()
    await asyncio.gather(first, return_exceptions=True)
    cache.invalidate()
    ready.set()
    assert await second == 1
    assert not cache.values  # stale completion must not repopulate the cache
    assert await cache.get("key", load) == 2
    assert await cache.get("key", load) == 2


async def test_first_stream_starts_at_head_and_expired_cursor_requests_snapshot(
    tmp_path,
):
    from types import SimpleNamespace

    from fastapi import FastAPI

    from samaya.signals import ChangeSignal
    from samaya.web.events import register_events

    store = Store(tmp_path)
    app = FastAPI()
    app.state.store = store
    app.state.runtime = SimpleNamespace(
        monitor=SimpleNamespace(revision=0, patches=[]),
        sessions=SimpleNamespace(guardian_threads=set()),
        changed=ChangeSignal(),
    )
    register_events(app)
    endpoint = next(r.endpoint for r in app.routes if r.path == "/api/events")

    async def connected():
        return False

    request = SimpleNamespace(headers={}, is_disconnected=connected)
    try:
        old = store.event(
            {"method": "samaya/operation", "params": {"operationId": "old"}}
        )
        response = await endpoint(request, scope="global")
        iterator = response.body_iterator
        assert f'"cursor": {old}' in await anext(iterator)
        store.event({"method": "samaya/operation", "params": {"operationId": "new"}})
        message = await anext(iterator)
        assert '"new"' in message and '"old"' not in message
        await iterator.aclose()
        store.db.execute("DELETE FROM events WHERE id=?", (old,))
        store.db.commit()
        response = await endpoint(request, after=0, scope="global")
        iterator = response.body_iterator
        await anext(iterator)
        assert "cursor-expired" in await anext(iterator)
        await iterator.aclose()
    finally:
        store.close()


def test_identical_app_notifications_do_not_invalidate_read_cache():
    from samaya.composer.catalog import InputCatalog

    catalog = InputCatalog(None, None, None)
    params = {"data": [{"id": "a", "name": "A", "isAccessible": True}]}
    catalog.observe_apps(params)
    revision = catalog.apps_cache.revision
    catalog.observe_apps(params)
    assert catalog.apps_cache.revision == revision
    params["data"][0]["isAccessible"] = False
    catalog.observe_apps(params)
    assert catalog.apps_cache.revision == revision + 1
    assert catalog.skills_cache.revision == 0


def test_global_turn_start_keeps_identity_without_history():
    event = {
        "method": "turn/started",
        "params": {
            "threadId": "a",
            "turn": {"id": "new", "status": "inProgress", "items": ["large-body"]},
        },
    }
    result = scoped_event(event, "global", None, None)
    assert result["params"] == {
        "threadId": "a",
        "turn": {"id": "new", "status": "inProgress"},
    }


def test_compact_monitor_replays_final_state_and_reduces_timestamp_traffic():
    from samaya.monitoring.service import CompactPatches

    patches = CompactPatches()
    rows = [
        {
            "thread": {"id": str(i), "name": "长名称" * 30},
            "turn": {"items": [{"text": "摘要内容" * 60}]},
            "confirmedAt": 1,
            "lastActivityId": 1,
        }
        for i in range(30)
    ]

    def snapshot(revision, records, *, removed=(), generation="g", changes=()):
        return {
            "revision": revision,
            "records": records,
            "removed": list(removed),
            "changes": list(changes),
            "generation": generation,
        }

    patches.append(snapshot(1, rows), 1)
    repeats = 0
    for revision in range(2, 26):
        next_rows = [
            {**row, "confirmedAt": revision, "lastActivityId": revision} for row in rows
        ]
        raw = snapshot(revision, next_rows)
        repeats += len(json.dumps(raw).encode())
        patches.append(raw, 1 + revision / 4)
    patch = patches.after(1)
    assert patch["baseRevision"] == 1 and patch["revision"] == 25
    assert not patch["records"]
    assert patch["recordTimes"]["0"] == {"confirmedAt": 24, "lastActivityId": 24}
    assert "changes" not in patch
    wire = sum(len(json.dumps(p).encode()) for p in list(patches.patches)[1:])
    assert wire < repeats / 2
    print(f"monitor repeat traffic {repeats} -> {wire} bytes")

    patches.append(snapshot(26, [], removed=["0", "1"], changes=["removed"]), 8)
    restored = {**rows[0], "confirmedAt": 27}
    patches.append(snapshot(27, [restored], changes=["removed"]), 8.25)
    patch = patches.after(1)
    assert patch["records"] == [restored]
    assert patch["removed"] == ["1"]
    assert "0" not in patch["recordTimes"] and "1" not in patch["recordTimes"]
    assert patch["changes"] == ["removed"]

    patches.append(snapshot(28, [restored], generation="new"), 9.5)
    assert patches.after(1)["baseRevision"] == 27
    assert len(patches.patches) == 1


def test_compact_monitor_combines_field_updates_and_preserves_record_replacement():
    from samaya.monitoring.service import CompactPatches, merge_record_fields

    store = CompactPatches()
    record = {
        "thread": {"id": "a", "name": "One", "preview": "a" * 240},
        "turn": {"id": "t", "status": "inProgress", "items": ["b" * 512]},
        "confirmedAt": 1,
    }

    def publish(revision, row):
        store.append(
            {
                "revision": revision,
                "records": [row],
                "removed": [],
                "changes": [],
                "generation": "g",
            },
            1 + revision / 4,
        )

    publish(1, record)
    publish(2, {**record, "confirmedAt": 2})
    renamed = {
        **record,
        "thread": {**record["thread"], "name": "Two"},
        "confirmedAt": 3,
    }
    publish(3, renamed)
    finished = {
        **record,
        "turn": {**record["turn"], "status": "completed"},
        "confirmedAt": 4,
    }
    publish(4, finished)

    patch = store.after(1)
    assert patch["records"] == []
    assert patch["recordFields"] == {
        "a": {
            "thread": {"name": "One"},
            "turn": {"status": "completed"},
            "confirmedAt": 4,
        }
    }
    assert merge_record_fields(renamed, patch["recordFields"]["a"]) == finished
    without_turn = {**finished, "turn": None}
    publish(5, without_turn)
    assert store.after(1)["records"] == [without_turn]
    assert store.after(1)["recordFields"] == {}


async def test_thread_replay_prioritizes_retained_deltas_and_obeys_last_event_id(
    tmp_path,
):
    from types import SimpleNamespace

    from fastapi import FastAPI

    from samaya.signals import ChangeSignal
    from samaya.web.events import register_events

    store = Store(tmp_path)
    app = FastAPI()
    app.state.store = store
    app.state.runtime = SimpleNamespace(
        monitor=SimpleNamespace(revision=0, patches=[]),
        sessions=SimpleNamespace(guardian_threads=set()),
        changed=ChangeSignal(),
    )
    register_events(app)
    endpoint = next(r.endpoint for r in app.routes if r.path == "/api/events")

    async def connected():
        return False

    try:
        store.event(
            {"method": "turn/started", "params": {"threadId": "a", "turn": {"id": "t"}}}
        )
        first = store.event(
            {
                "method": "item/agentMessage/delta",
                "params": {"threadId": "a", "turnId": "t", "delta": "first"},
            }
        )
        store.event(
            {
                "method": "item/agentMessage/delta",
                "params": {"threadId": "b", "turnId": "t", "delta": "other"},
            }
        )
        store.event(
            {
                "method": "item/agentMessage/delta",
                "params": {"threadId": "a", "turnId": "t", "delta": "second"},
            }
        )
        for headers, expected in [
            ({}, "first"),
            ({"last-event-id": str(first)}, "second"),
        ]:
            request = SimpleNamespace(headers=headers, is_disconnected=connected)
            r = await endpoint(
                request, scope="thread", threadId="a", turnId="t", replayTurn=True
            )
            iterator = r.body_iterator
            assert "snapshot" in await anext(iterator)
            if not headers:
                assert "turn/started" in await anext(iterator)
            assert f'"{expected}"' in await anext(iterator)
            await iterator.aclose()
    finally:
        store.close()


async def test_active_turn_index_keeps_replay_from_before_upgrade(tmp_path):
    store = Store(tmp_path)
    try:
        start = {
            "method": "turn/started",
            "params": {"threadId": "a", "turn": {"id": "old"}},
        }
        legacy = store.event(start)
        # Represent a journal written before the index was installed.
        with store.db:
            store.db.execute("DELETE FROM event_turns")
            store.db.execute(
                "DELETE FROM instance_settings WHERE key='event_turn_index_from'"
            )
    finally:
        store.close()

    store = Store(tmp_path)
    try:
        store.event(
            {
                "method": "item/agentMessage/delta",
                "params": {"threadId": "a", "turnId": "old"},
            }
        )
        head = store.event(
            {**start, "params": {"threadId": "a", "turn": {"id": "new"}}}
        )
        assert await store.first_turn_event("a", "old", head) == legacy
        store._legacy_turn_event = lambda *args: pytest.fail(
            "indexed start scanned the legacy journal"
        )
        assert await store.first_turn_event("a", "new", head) == head
    finally:
        store.close()


def test_gzip_negotiation_respects_client_quality():
    from samaya.web.routes import accepts_gzip

    assert accepts_gzip("br, GZip;q=0.8")
    assert accepts_gzip("*;q=0.2")
    assert not accepts_gzip("gzip;q=0, *;q=1")
    assert not accepts_gzip("identity")
