import asyncio
import json
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from samaya.config import Settings
from samaya.decisions.async_questions import REPLY_TAG, answered_questions, question_id
from samaya.runtime import Runtime
from samaya.store import Store
from samaya.web.app import create_app
from samaya.web.events import scoped_event


def question(item_id, *titles):
    return {
        "id": item_id,
        "type": "agentMessage",
        "delivery": "async",
        "questions": [
            {"title": title, "options": ["保留", "调整"]} for title in titles
        ],
    }


def reply_item(source, index=0):
    body = [
        {
            "questionItemId": question_id(source, index),
            "question": "问题",
            "answer": "保留",
        }
    ]
    text = f"<{REPLY_TAG}>\n{json.dumps(body, ensure_ascii=False)}\n</{REPLY_TAG}>"
    return {
        "id": "reply",
        "type": "userMessage",
        "content": [{"type": "text", "text": text}],
    }


def event(tid, turn_id, item, method="item/completed"):
    return {
        "method": method,
        "params": {"threadId": tid, "turnId": turn_id, "item": item},
    }


@pytest.fixture
def runtime(tmp_path):
    store = Store(tmp_path)
    runtime = Runtime(Settings(data_dir=tmp_path), store)
    runtime.connection.connected = Mock()
    runtime.connection.state = "connected"
    runtime.connection.connection_id = "first"
    runtime.sessions.join = AsyncMock()
    yield runtime
    store.close()


async def test_restore_merges_pages_live_questions_and_external_answers(runtime):
    requested, unblock = asyncio.Event(), asyncio.Event()
    older = question("older", "旧问题", "同名问题")
    newer = question("newer", "同名问题")
    saved = reply_item("older", 0)

    async def page(tid, cursor, *, items_view):
        assert tid == "thread" and items_view == "notLoaded"
        if cursor is None:
            return {
                "data": [{"id": "new", "items": [newer, saved]}],
                "nextCursor": "old",
            }
        requested.set()
        await unblock.wait()
        return {"data": [{"id": "old", "items": [older]}], "nextCursor": None}

    runtime.sessions.turns = AsyncMock(side_effect=page)
    first = asyncio.create_task(runtime.async_questions.snapshot("thread"))
    await requested.wait()
    second = asyncio.create_task(runtime.async_questions.snapshot("thread"))
    latest = event("thread", "new", question("latest", "后来提问"))
    await runtime.receive(latest)
    await runtime.receive(latest)
    await runtime.receive(event("thread", "new", reply_item("newer"), "item/started"))
    await runtime.receive(
        {
            "method": "turn/completed",
            "params": {
                "threadId": "thread",
                "turn": {"id": "new", "status": "completed"},
            },
        }
    )
    unblock.set()
    restored, reloaded = await asyncio.gather(first, second)
    assert restored == reloaded
    assert [q["questionItemId"] for q in restored["data"]] == [
        question_id("older", 1),
        question_id("latest", 0),
    ]
    assert runtime.sessions.turns.await_count == 2
    assert runtime.sessions.join.await_count == 1
    notices = [
        row["data"]
        for row in runtime.store.events(0)
        if row["data"]["method"] == "samaya/asyncQuestionsChanged"
    ]
    assert len(notices) == 1
    assert scoped_event(notices[0], "global", None, None) == notices[0]

    runtime.disconnected()
    runtime.connection.connection_id = "second"
    runtime.sessions.turns = AsyncMock(
        return_value={
            "data": [{"id": "new", "items": [older, saved, newer, reply_item("newer")]}]
        }
    )
    recovered = await runtime.async_questions.snapshot("thread")
    assert [q["questionItemId"] for q in recovered["data"]] == [question_id("older", 1)]


@pytest.mark.parametrize("active", [True, False])
async def test_async_reply_uses_current_turn_or_starts_one_and_advances_on_receipt(
    runtime, tmp_path, active
):
    source = question("native-call", "选哪个？")
    runtime.sessions.turns = AsyncMock(
        return_value={"data": [{"id": "origin", "items": [source]}]}
    )
    runtime.sessions.read = AsyncMock(
        return_value={
            "thread": {
                "id": "thread",
                "cwd": str(tmp_path),
                "canAcceptDirectInput": True,
                "turns": [
                    {"id": "latest", "status": "inProgress" if active else "completed"}
                ],
            }
        }
    )
    native = AsyncMock(
        return_value={"turnId": "latest"} if active else {"turn": {"id": "next"}}
    )
    runtime.connection.rpc = native
    body = {
        "threadId": "thread",
        "expectedTurnId": "origin",
        "asyncQuestionReply": {
            "questionItemId": question_id("native-call", 0),
            "answer": " 自己的答案 ",
        },
    }
    first = await runtime.operations.execute("answer-once", "send", body)
    assert first["state"] == "succeeded"
    assert (await runtime.async_questions.snapshot("thread")) == {"data": []}
    # Also cover a reload on another connection before the answer event arrives.
    runtime.async_questions.disconnect()
    assert (await runtime.async_questions.snapshot("thread")) == {"data": []}
    duplicate = await runtime.operations.execute("different-tab", "send", body)
    assert duplicate["state"] == "failed"
    with pytest.raises(ValueError, match="已提交"):
        await runtime.async_questions.skip("thread", question_id("native-call", 0))
    native.assert_awaited_once()
    method, args = native.await_args.args
    assert method == ("turn/steer" if active else "turn/start")
    assert args.get("expectedTurnId") == ("latest" if active else None)
    assert args["clientUserMessageId"] == "answer-once"
    envelope = args["input"][0]["text"]
    assert json.loads(envelope.splitlines()[1]) == [
        {
            "questionItemId": question_id("native-call", 0),
            "question": "选哪个？",
            "answer": "自己的答案",
        }
    ]
    assert answered_questions(f"```xml\n{envelope}\n```") == set()
    assert answered_questions(envelope) == {question_id("native-call", 0)}
    await runtime.receive(event("thread", "next", reply_item("native-call")))
    assert await runtime.async_questions.snapshot("thread") == {"data": []}


async def test_reply_rejection_can_retry_and_transport_failure_keeps_claim(
    runtime, tmp_path
):
    runtime.sessions.turns = AsyncMock(
        return_value={"data": [{"id": "origin", "items": [question("call", "提问")]}]}
    )
    runtime.sessions.read = AsyncMock(
        return_value={"thread": {"id": "t", "cwd": str(tmp_path), "turns": []}}
    )
    native = AsyncMock(
        side_effect=[ValueError("明确拒绝"), ConnectionError("transport closed")]
    )
    runtime.connection.rpc = native
    body = {
        "threadId": "t",
        "expectedTurnId": None,
        "asyncQuestionReply": {
            "questionItemId": question_id("call", 0),
            "answer": "保留",
        },
    }
    assert (await runtime.operations.execute("failed", "send", body))[
        "state"
    ] == "failed"
    assert (await runtime.async_questions.snapshot("t"))["data"][0]["state"] == "open"
    assert (await runtime.operations.execute("uncertain", "send", body))[
        "state"
    ] == "uncertain"
    assert (await runtime.async_questions.snapshot("t"))["data"][0][
        "state"
    ] == "uncertain"
    assert (await runtime.operations.execute("duplicate", "send", body))[
        "state"
    ] == "failed"
    assert await runtime.async_questions.skip("t", question_id("call", 0))
    assert await runtime.async_questions.snapshot("t") == {"data": []}
    assert runtime.store.receipt("uncertain")["state"] == "uncertain"
    assert native.await_count == 2


async def test_skip_is_thread_scoped_and_survives_queue_recovery(runtime):
    source = question("call", "第一题", "第二题")
    first, second = question_id("call", 0), question_id("call", 1)
    runtime.sessions.turns = AsyncMock(
        return_value={"data": [{"id": "origin", "items": [source]}]}
    )
    native = runtime.connection.rpc = AsyncMock()
    with pytest.raises(ValueError, match="不属于当前会话"):
        await runtime.async_questions.skip("thread", question_id("other", 0))
    assert await runtime.async_questions.skip("thread", first)
    assert not await runtime.async_questions.skip("thread", first)
    failure = await runtime.operations.execute(
        "stale-tab",
        "send",
        {
            "threadId": "thread",
            "expectedTurnId": "origin",
            "asyncQuestionReply": {"questionItemId": first, "answer": "保留"},
        },
    )
    assert failure["state"] == "failed"
    assert failure["result"]["message"] == "此问题已跳过"
    native.assert_not_awaited()
    runtime.disconnected()
    runtime.connection.connection_id = "second"
    assert [
        item["questionItemId"]
        for item in (await runtime.async_questions.snapshot("thread"))["data"]
    ] == [second]
    assert [
        item["questionItemId"]
        for item in (await runtime.async_questions.snapshot("another"))["data"]
    ] == [first, second]
    assert await runtime.async_questions.skip("thread", second)
    assert await runtime.async_questions.snapshot("thread") == {"data": []}


def test_pending_reply_claim_is_restored_on_restart(tmp_path):
    store = Store(tmp_path)
    identity = question_id("call", 0)
    assert store.reserve("pending", {"action": "send"})[0]
    store.claim_question_reply("t", identity, "pending")
    skipped = question_id("call", 1)
    assert store.skip_question("t", skipped)
    store.close()
    store = Store(tmp_path)
    try:
        assert store.question_reply_states("t") == {identity: "uncertain"}
        assert store.question_reply_states("other") == {}
        assert store.skipped_questions("t") == {skipped}
        assert store.skipped_questions("other") == set()
    finally:
        store.close()


def test_thread_question_endpoint_obeys_existing_auth_and_thread_scope(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(Runtime, "start", AsyncMock())
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("Samaya")
    config = Settings(
        data_dir=tmp_path / "data",
        dist=dist,
        token="test-queue-token",
        secure_cookie=False,
    )
    with TestClient(create_app(config)) as client:
        runtime = client.app.state.runtime
        runtime.async_questions.snapshot = AsyncMock(return_value={"data": []})
        runtime.async_questions.skip = AsyncMock(side_effect=[True, False])
        runtime.notify_questions = AsyncMock()
        path = "/api/threads/demo/async-questions"
        skip_path = path + "/skip"
        body = {"questionItemId": question_id("call", 0)}
        assert client.get(path).status_code == 401
        assert client.post(skip_path, json=body).status_code == 401
        login = client.post("/api/login", json={"token": config.token})
        assert login.status_code == 200
        assert client.get(path).json() == {"data": []}
        runtime.async_questions.snapshot.assert_awaited_once_with("demo")
        assert client.post(skip_path, json=body).status_code == 403
        headers = {"x-samaya-csrf": login.json()["csrf"]}
        for _ in range(2):
            assert client.post(skip_path, json=body, headers=headers).json() == {
                "ok": True
            }
        assert runtime.async_questions.skip.await_args.args == (
            "demo",
            body["questionItemId"],
        )
        runtime.notify_questions.assert_awaited_once_with("demo")


async def test_expiration_skip_snapshot_and_recovery(runtime, monkeypatch):
    clock = 200_000_000
    monkeypatch.setattr("samaya.decisions.async_questions.now_ms", lambda: clock)
    runtime.sessions.turns = AsyncMock(
        return_value={
            "data": [
                {"id": "current", "startedAt": clock // 1000},
                {"id": "old", "completedAt": 1},
            ],
            "nextCursor": "old-page",
        }
    )

    async def pages(tid, turn_id):
        assert turn_id == "current"
        yield [
            {"item": question("new", "新", "二"), "startedAtMs": clock - 1000},
            {"item": question("long", "长对话里的旧题"), "startedAtMs": 1},
        ]

    runtime.sessions.item_pages = pages
    service = runtime.async_questions
    data = (await service.snapshot("t"))["data"]
    assert [q["title"] for q in data] == ["新", "二"]
    assert runtime.sessions.turns.await_count == 1
    ids = [q["questionItemId"] for q in data]
    service.observe(
        "item/completed",
        event("t", "current", question("concurrent", "并发"))["params"],
    )
    runtime.store.question_reply_states = Mock(return_value={ids[1]: "uncertain"})
    assert await service.skip_all("t", ids + ["unrelated", ids[0]]) == [ids[0]]
    assert not await service.skip_all("t", ids)
    assert [q["title"] for q in (await service.snapshot("t"))["data"]] == ["二", "并发"]
    clock += 86400001
    assert [q["title"] for q in (await service.snapshot("t"))["data"]] == ["二"]
