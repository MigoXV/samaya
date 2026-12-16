"""A plan action is bound to the completed native plan, not stale UI state."""

from unittest.mock import AsyncMock

import pytest
from openai_codex.errors import JsonRpcError

from samaya.config import Settings
from samaya.runtime import Runtime
from samaya.store import Store


@pytest.mark.parametrize(
    ("clear", "reject_once"), [(False, False), (True, False), (False, True)]
)
async def test_execute_completed_plan_with_verified_scope(tmp_path, clear, reject_once):
    store = Store(tmp_path)
    runtime = Runtime(Settings(data_dir=tmp_path), store)
    runtime.connection.state = "connected"
    runtime.connection.adapter = object()
    thread = {
        "id": "t",
        "cwd": str(tmp_path),
        "model": "test",
        "turns": [{"id": "last", "status": "completed"}],
        "status": {"type": "idle"},
    }
    runtime.sessions.idle = AsyncMock(return_value=thread)
    runtime.sessions.settings = AsyncMock(
        return_value={
            "model": "test",
            "reasoningEffort": "high",
            "collaborationMode": {"mode": "plan"},
            "activePermissionProfile": {"id": ":workspace"},
            "approvalPolicy": "on-request",
            "approvalsReviewer": "auto_review",
        }
    )
    runtime.sessions.items = AsyncMock(
        return_value={
            "data": [{"item": {"type": "plan", "id": "p", "text": "计划正文"}}],
            "nextCursor": None,
        }
    )
    runtime.catalog.inputs = AsyncMock(return_value=[{"type": "text", "text": "plan"}])

    reject_turn = reject_once

    async def rpc(method, params):
        nonlocal reject_turn
        if method == "thread/start":
            return {"thread": {"id": "new"}}
        if method == "turn/start":
            if reject_turn:
                reject_turn = False
                raise JsonRpcError(-32602, "refused")
            return {"turn": {"id": "started"}}
        return {}

    runtime.connection.rpc = AsyncMock(side_effect=rpc)
    body = {"threadId": "t", "turnId": "last", "planItemId": "p", "clearContext": clear}
    try:
        if reject_once:
            rejected = await runtime.operations.execute(
                "first-attempt", "plan_execute", body
            )
            assert rejected["state"] == "failed"
            assert store.plan_execution(("t", "last", "p")) is None
            assert (
                runtime.connection.rpc.await_args.args[1]["collaborationMode"]["mode"]
                == "plan"
            )
            runtime.connection.rpc.reset_mock()
        result = await runtime.operations.execute("plan", "plan_execute", body)
        assert result["state"] == "succeeded"
        assert result["result"]["threadId"] == ("new" if clear else "t")
        calls = runtime.connection.rpc.call_args_list
        if clear:
            start = next(c.args[1] for c in calls if c.args[0] == "thread/start")
            assert (
                start["permissions"] == ":workspace"
                and start["approvalsReviewer"] == "auto_review"
            )
            assert "计划正文" in runtime.catalog.inputs.await_args.args[1]
        else:
            assert any(c.args[0] == "thread/settings/update" for c in calls)
        assert sum(c.args[0] == "turn/start" for c in calls) == 1
        runtime.connection.rpc.reset_mock()
        duplicate = await runtime.operations.execute(
            "same-plan-other-browser",
            "plan_execute",
            {**body, "clearContext": not clear},
        )
        assert duplicate["state"] == "failed"
        assert "已经启动" in duplicate["result"]["message"]
        assert store.plan_execution(("t", "last", "p")) == "executed"
        runtime.connection.rpc.assert_not_called()
        body["turnId"] = "stale"
        failed = await runtime.operations.execute("stale", "plan_execute", body)
        assert failed["state"] == "failed"
        runtime.connection.rpc.assert_not_called()
    finally:
        await runtime.operations.close()
        store.close()


async def test_latest_plan_only_offers_a_completed_proposal_from_the_current_turn(
    tmp_path,
):
    store = Store(tmp_path)
    runtime = Runtime(Settings(data_dir=tmp_path), store)
    plan = {"type": "plan", "id": "plan", "text": "计划正文"}
    turns = [
        {"id": "current", "status": "inProgress", "items": [plan]},
        {"id": "older", "status": "completed", "items": [plan]},
    ]
    runtime.sessions.turns = AsyncMock(
        return_value={"data": turns, "nextCursor": "past"}
    )
    try:
        assert await runtime.sessions.latest_plan("t") == {
            "latestTurnId": "current",
            "plan": None,
        }
        runtime.sessions.turns.assert_awaited_once_with("t", limit=1)
        runtime.sessions.items = AsyncMock(return_value={"data": [{"item": plan}], "nextCursor": None})
        turns[0]["status"] = "completed"
        assert await runtime.sessions.latest_plan("t") == {
            "latestTurnId": "current",
            "plan": {"turnId": "current", "planItemId": "plan", "execution": None},
        }
        store.reserve("operation", {})
        store.track_plan_execution(("t", "current", "plan"), "operation")
        store.finish("operation", "succeeded", {"turn": {"id": "implementation"}})
        assert (await runtime.sessions.latest_plan("t"))["plan"][
            "execution"
        ] == "executed"
    finally:
        store.close()
