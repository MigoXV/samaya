import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, call

import pytest
from fastapi.testclient import TestClient
from openai_codex.errors import JsonRpcError

from samaya.config import Settings
from samaya.runtime import Runtime
from samaya.sessions.models import parent_id
from samaya.store import Store
from samaya.web.app import create_app


def test_receipt_survives_restart_without_replay(tmp_path):
    store = Store(tmp_path)
    assert store.reserve("submission", {"text": "run once"})[0]
    store.close()
    reopened = Store(tmp_path)
    fresh, receipt = reopened.reserve("submission", {"text": "run once"})
    assert not fresh and receipt["state"] == "uncertain"
    with pytest.raises(ValueError):
        reopened.reserve("submission", {"text": "different"})
    reopened.close()


@pytest.mark.asyncio
async def test_browser_disconnect_does_not_cancel_submission(tmp_path):
    store = Store(tmp_path)
    service = Runtime(Settings(data_dir=tmp_path), store)
    started, release = asyncio.Event(), asyncio.Event()

    async def work(action, body):
        started.set()
        await release.wait()
        return {"turn": "one"}

    service.operations.dispatch = AsyncMock(side_effect=work)
    request = asyncio.create_task(
        service.operations.execute(
            "once",
            "send",
            {"threadId": "a", "text": "run once", "expectedTurnId": None},
        )
    )
    await started.wait()
    request.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request
    duplicate = await service.operations.execute(
        "once", "send", {"threadId": "a", "text": "run once", "expectedTurnId": None}
    )
    assert duplicate["state"] == "pending"
    release.set()
    await asyncio.gather(*service.operations.tasks)
    receipt = await service.operations.execute(
        "once", "send", {"threadId": "a", "text": "run once", "expectedTurnId": None}
    )
    assert receipt["state"] == "succeeded"
    assert service.operations.dispatch.await_count == 1
    store.close()


async def test_native_user_message_confirms_send_even_if_rpc_response_is_lost(tmp_path):
    store = Store(tmp_path)
    service = Runtime(Settings(data_dir=tmp_path), store)
    dispatched, release = asyncio.Event(), asyncio.Event()

    async def send(action, body):
        assert action == "send"
        assert body["clientUserMessageId"] == "message-one"
        dispatched.set()
        await release.wait()
        raise ConnectionError("RPC receipt lost")

    service.operations.dispatch = send
    body = {"threadId": "a", "text": "repeatable input", "expectedTurnId": None}
    try:
        assert (
            await service.operations.execute("message-one", "send", body, wait=False)
        )["state"] == "pending"
        await asyncio.wait_for(dispatched.wait(), 1)
        item = {"type": "userMessage", "id": "item-one", "clientId": "message-one"}
        await service.receive(
            {
                "method": "item/started",
                "params": {"threadId": "other", "turnId": "turn", "item": item},
            }
        )
        assert store.receipt("message-one")["state"] == "pending"
        await service.receive(
            {
                "method": "item/started",
                "params": {"threadId": "a", "turnId": "turn", "item": item},
            }
        )
        delivered = store.receipt("message-one")
        assert delivered["state"] == "succeeded"
        assert delivered["result"] == {"turnId": "turn", "userMessageId": "item-one"}
        release.set()
        await asyncio.gather(*service.operations.tasks)
        assert store.receipt("message-one") == delivered
        assert (
            await service.operations.execute("message-one", "send", body) == delivered
        )
    finally:
        await service.operations.close()
        store.close()


def test_native_message_can_confirm_an_unsettled_send_after_restart(tmp_path):
    store = Store(tmp_path)
    store.reserve("previous-send", {"action": "steer"}, input_target=("a", "steer"))
    store.close()
    reopened = Store(tmp_path)
    try:
        assert reopened.receipt("previous-send")["state"] == "uncertain"
        receipt = reopened.confirm_input("previous-send", "a", "turn", "item")
        assert receipt["state"] == "succeeded"
        assert receipt["action"] == "steer"
        assert reopened.confirm_input("previous-send", "a", "turn", "item") is None
    finally:
        reopened.close()


async def test_async_acceptance_and_interrupt_do_not_wait_for_send(tmp_path):
    store = Store(tmp_path)
    service = Runtime(Settings(data_dir=tmp_path), store)
    started, release = asyncio.Event(), asyncio.Event()

    async def dispatch(action, body):
        if action == "send":
            started.set()
            await release.wait()
        return {"action": action}

    service.operations.dispatch = AsyncMock(side_effect=dispatch)
    try:
        accepted = await service.operations.execute(
            "async-send",
            "send",
            {"threadId": "a", "text": "hello", "expectedTurnId": None},
            wait=False,
        )
        assert accepted["state"] == "pending"
        await asyncio.wait_for(started.wait(), 1)
        stopped = await asyncio.wait_for(
            service.operations.execute(
                "stop", "interrupt", {"threadId": "a", "turnId": "turn"}
            ),
            1,
        )
        assert stopped["state"] == "succeeded"
        duplicate = await service.operations.execute(
            "async-send",
            "send",
            {"threadId": "a", "text": "hello", "expectedTurnId": None},
            wait=False,
        )
        assert duplicate["state"] == "pending"
        release.set()
        await asyncio.gather(*service.operations.tasks)
        assert store.receipt("async-send")["state"] == "succeeded"
        assert service.operations.dispatch.await_count == 2
    finally:
        await service.operations.close()
        store.close()


@pytest.mark.asyncio
async def test_interrupt_rejects_stale_turn_without_touching_others(tmp_path):
    store = Store(tmp_path)
    service = Runtime(Settings(data_dir=tmp_path), store)
    service.connection.state = "connected"
    service.connection.adapter = object()
    service.sessions.read = AsyncMock(
        return_value={"thread": {"turns": [{"id": "new", "status": "inProgress"}]}}
    )
    service.connection.rpc = AsyncMock()
    result = await service.operations.execute(
        "stale", "interrupt", {"threadId": "only-a", "turnId": "old"}
    )
    assert result["state"] == "failed"
    service.connection.rpc.assert_not_called()
    store.close()


def test_directory_outside_shortcuts_and_relationship(tmp_path):
    allowed = tmp_path / "root"
    allowed.mkdir()
    outside = tmp_path / "private"
    outside.mkdir()
    (allowed / "link").symlink_to(outside)
    config = Settings(roots=[allowed])
    assert config.directory(str(allowed / "link")) == outside
    assert config.directory(str(outside)) == outside
    with pytest.raises(ValueError, match="目录不存在或不是文件夹"):
        config.directory(str(outside / "missing"))
    file = outside / "file.txt"
    file.write_text("text")
    with pytest.raises(ValueError, match="目录不存在或不是文件夹"):
        config.directory(str(file))
    assert (
        parent_id(
            {"source": {"subAgent": {"thread_spawn": {"parent_thread_id": "parent"}}}}
        )
        == "parent"
    )
    assert parent_id({"forkedFromId": "source", "source": "cli"}) is None


@pytest.fixture
def web(tmp_path, monkeypatch):
    monkeypatch.setattr(Runtime, "start", AsyncMock())
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>Samaya</html>")
    (dist / "assets").mkdir()
    (dist / "assets/app.js").write_text("export const samaya = true")
    config = Settings(data_dir=tmp_path / "data", dist=dist, roots=[tmp_path])
    return config


def test_spa_api_and_actual_assets(web):
    with TestClient(create_app(web)) as client:
        assert (
            "font-src 'self' data:"
            in client.get("/").headers["Content-Security-Policy"]
        )
        for path in ["/", "/sessions", "/settings/deep"]:
            assert (
                client.get(path, headers={"Accept": "text/html"}).text
                == "<html>Samaya</html>"
            )
        assert client.get("/assets/app.js").status_code == 200
        assert client.get("/assets/no.js").status_code == 404
        assert client.get("/openapi.json").json()["info"]["title"] == "Samaya"
        for accept in ["text/html", "application/json"]:
            r = client.get("/api/unknown", headers={"Accept": accept})
            assert r.status_code == 404 and r.headers["content-type"].startswith(
                "application/json"
            )
        assert client.post("/api/logout").status_code == 403
        csrf = client.get("/api/auth").json()["csrf"]
        assert (
            client.post("/api/logout", headers={"X-Samaya-CSRF": csrf}).status_code
            == 200
        )
        assert (
            client.get("/api/status", headers={"Host": "attacker.example"}).status_code
            == 403
        )


def test_versioned_assets_negotiate_precompressed_representations(web):
    import gzip

    filename = "app-abcd1234.js"
    content = b"export const value = true;\n" * 100
    (web.dist / "assets" / filename).write_bytes(content)
    compressed = gzip.compress(content)
    (web.dist / "assets" / (filename + ".gz")).write_bytes(compressed)
    (web.dist / "assets" / (filename + ".br")).write_bytes(b"test sidecar")
    with TestClient(create_app(web)) as client:
        asset = "/assets/" + filename
        encoded = client.get(asset, headers={"Accept-Encoding": "gzip"})
        identity = client.get(asset, headers={"Accept-Encoding": "gzip;q=0"})
        assert encoded.content == identity.content == content
        assert encoded.headers["Content-Encoding"] == "gzip"
        assert int(encoded.headers["Content-Length"]) == len(compressed)
        assert encoded.headers["Content-Type"].startswith("text/javascript")
        assert "Content-Encoding" not in identity.headers
        assert identity.headers["Vary"] == encoded.headers["Vary"] == "Accept-Encoding"
        assert "immutable" in encoded.headers["Cache-Control"]
        assert identity.headers["ETag"] != encoded.headers["ETag"]
        assert (
            client.head(asset, headers={"Accept-Encoding": "gzip, br"}).headers[
                "Content-Encoding"
            ]
            == "br"
        )
        assert (
            client.head(asset, headers={"Accept-Encoding": "br;q=0.2, gzip"}).headers[
                "Content-Encoding"
            ]
            == "gzip"
        )
        assert (
            client.head(asset, headers={"Accept-Encoding": "gzip"}).headers[
                "Content-Length"
            ]
            == encoded.headers["Content-Length"]
        )
        cached = client.get(
            asset,
            headers={
                "Accept-Encoding": "gzip",
                "If-None-Match": encoded.headers["ETag"],
            },
        )
        assert cached.status_code == 304
        assert cached.headers["Vary"] == "Accept-Encoding"
        entry = client.get("/settings/deep", headers={"Accept": "text/html"})
        assert entry.headers["Cache-Control"] == "no-cache"


def test_async_operation_http_acknowledges_before_completion(web):
    with TestClient(create_app(web)) as client:
        operations = client.app.state.runtime.operations
        operations.execute = AsyncMock(
            return_value={
                "operationId": "async-operation-123",
                "state": "pending",
                "result": None,
            }
        )
        csrf = client.get("/api/auth").json()["csrf"]
        response = client.post(
            "/api/operations",
            headers={"X-Samaya-CSRF": csrf, "Prefer": "respond-async"},
            json={
                "operationId": "async-operation-123",
                "action": "send",
                "body": {"threadId": "t", "expectedTurnId": None, "text": "hello"},
            },
        )
        assert response.status_code == 202
        assert response.json()["state"] == "pending"
        assert operations.execute.await_args.kwargs == {"wait": False, "grace": 0}


def test_fast_settings_can_return_confirmed_receipt_in_the_post(web):
    async def dispatch(action, body):
        if body["args"]["value"] == "ultrafast":
            await asyncio.sleep(0.25)
        return {"modelSettings": {"current": body["args"]["value"]}}

    with TestClient(create_app(web)) as client:
        runtime = client.app.state.runtime
        runtime.operations.dispatch = dispatch
        csrf = client.get("/api/auth").json()["csrf"]
        for tier, code in (("priority", 200), ("ultrafast", 202)):
            response = client.post(
                "/api/operations",
                headers={"X-Samaya-CSRF": csrf, "Prefer": "respond-async"},
                json={
                    "operationId": "speed-change-test-" + tier,
                    "action": "command",
                    "body": {
                        "threadId": "t",
                        "command": "fast",
                        "args": {"value": tier},
                    },
                },
            )
            assert response.status_code == code
            if code == 200:
                assert response.json()["result"]["modelSettings"]["current"] == tier


def test_more_than_five_screenshots_can_pass_http_operation_limit(web):
    import base64

    image = (
        "data:image/png;base64,"
        + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 300000).decode()
    )
    with TestClient(create_app(web)) as client:
        operations = client.app.state.runtime.operations
        operations.execute = AsyncMock(return_value={"state": "succeeded"})
        csrf = client.get("/api/auth").json()["csrf"]
        body = {
            "threadId": "t",
            "text": "检查八张截图",
            "images": [{"url": image}] * 8,
            "expectedTurnId": "turn",
        }
        for action in ("send", "steer"):
            response = client.post(
                "/api/operations",
                headers={"X-Samaya-CSRF": csrf},
                json={
                    "operationId": "screenshot-limit-test",
                    "action": action,
                    "body": body,
                },
            )
            assert response.status_code == 200
            operations.execute.assert_awaited_with(
                "screenshot-limit-test", action, body
            )
        body["text"] = "x" * 200001
        response = client.post(
            "/api/operations",
            headers={"X-Samaya-CSRF": csrf},
            json={
                "operationId": "screenshot-limit-test",
                "action": "send",
                "body": body,
            },
        )
        assert response.status_code == 413
        body["text"] = ""
        body["images"] = [{"url": "x" * (15 * 1024 * 1024)}]
        response = client.post(
            "/api/operations",
            headers={"X-Samaya-CSRF": csrf},
            json={
                "operationId": "screenshot-limit-test",
                "action": "send",
                "body": body,
            },
        )
        assert response.status_code == 413


def test_auth_csrf_and_cross_site(web):
    web.token = "test-only-long-token"
    with TestClient(create_app(web)) as client:
        assert client.get("/api/status").status_code == 401
        assert client.get("/openapi.json").status_code == 401
        assert client.post("/api/login", json={"token": "wrong"}).status_code == 401
        r = client.post("/api/login", json={"token": web.token})
        assert r.status_code == 200 and "HttpOnly" in r.headers["set-cookie"]
        csrf = r.json()["csrf"]
        assert client.get("/api/status").status_code == 200
        assert (
            client.post(
                "/api/logout",
                headers={"Origin": "https://evil.example", "X-Samaya-CSRF": csrf},
            ).status_code
            == 403
        )
        assert (
            client.post("/api/logout", headers={"X-Samaya-CSRF": csrf}).status_code
            == 200
        )
        assert client.get("/api/status").status_code == 401


def test_missing_dist_has_actionable_error(web):
    (web.dist / "index.html").unlink()
    with (
        pytest.raises(RuntimeError, match="pnpm --dir src/web run build"),
        TestClient(create_app(web)),
    ):
        pass


def test_debug_config():
    import json

    launch = json.loads(Path(".vscode/launch.json").read_text())["configurations"]
    task = json.loads(Path(".vscode/tasks.json").read_text())["tasks"][0]
    assert task["label"] == "web: build" and task["options"]["cwd"].endswith("/src/web")
    for item in launch:
        assert item["envFile"] == "${workspaceFolder}/.env"
        assert ("preLaunchTask" in item) == (item["name"] == "backend")


@pytest.mark.asyncio
async def test_archived_history_stays_readable_when_subscription_rejected(tmp_path):
    from openai_codex.errors import InvalidRequestError

    store = Store(tmp_path)
    service = Runtime(Settings(data_dir=tmp_path), store)
    service.sessions.join = AsyncMock(
        side_effect=InvalidRequestError(-32600, "thread is archived")
    )
    service.connection.rpc = AsyncMock(
        return_value={
            "thread": {
                "id": "archived",
                "preview": "history",
                "source": "cli",
                "turns": [{"id": "past", "status": "completed", "items": []}],
            }
        }
    )
    result = await service.sessions.read("archived", subscribe=True)
    assert result["thread"]["turns"][0]["id"] == "past"
    assert "archived" in result["subscriptionNotice"]
    store.close()


def test_second_instance_cannot_reclassify_live_receipts(tmp_path):
    store = Store(tmp_path)
    store.reserve("inflight", {"action": "send"})
    with pytest.raises(RuntimeError, match="一个 worker"):
        Store(tmp_path)
    assert store.receipt("inflight")["state"] == "pending"
    store.close()


@pytest.mark.asyncio
async def test_created_thread_identity_survives_optional_setup_failure(tmp_path):
    from types import SimpleNamespace

    from openai_codex.errors import InvalidRequestError

    store = Store(tmp_path)
    service = Runtime(Settings(data_dir=tmp_path, roots=[tmp_path]), store)
    service.connection.state = "connected"
    service.connection.adapter = SimpleNamespace(
        sdk=SimpleNamespace(
            thread_start=AsyncMock(return_value=SimpleNamespace(id="created-once"))
        )
    )
    service.connection.rpc = AsyncMock(
        side_effect=[
            {"thread": {"id": "created-once", "historyMode": "paginated"}},
            InvalidRequestError(-32600, "settings unavailable"),
        ]
    )
    result = await service.operations.execute(
        "create-once", "create", {"cwd": str(tmp_path), "name": "test"}
    )
    assert result["state"] == "succeeded"
    assert result["result"]["threadId"] == "created-once"
    assert result["result"]["warning"]
    assert (
        service.connection.rpc.call_args_list[0].args[1]["historyMode"] == "paginated"
    )
    store.close()


def test_moved_routes_keep_monitor_history_and_operation_contracts(web):
    with TestClient(create_app(web)) as client:
        runtime = client.app.state.runtime
        snapshot = client.get("/api/monitor").json()
        assert snapshot["initialized"] is False
        assert snapshot["records"] == []
        runtime.sessions.read = AsyncMock(return_value={"thread": {"id": "one"}})
        runtime.sessions.turns = AsyncMock(return_value={"data": [{"id": "turn"}]})
        runtime.sessions.items = AsyncMock(
            return_value={"data": [], "nextCursor": None}
        )
        assert client.get("/api/threads/one").json() == {"thread": {"id": "one"}}
        assert client.get("/api/threads/one/turns").json()["data"] == [{"id": "turn"}]
        assert client.get("/api/threads/one/turns/turn/items").json()["data"] == []
        assert client.get("/api/threads/one/turns?limit=1").status_code == 200
        runtime.sessions.turns.assert_awaited_with("one", None, 1)
        assert (
            client.get(
                "/api/threads/one/turns/turn/items?limit=20&cursor=older"
            ).status_code
            == 200
        )
        runtime.sessions.items.assert_awaited_with("one", "turn", "older", 20)
        large = {
            "data": [
                {
                    "item": {
                        "type": "commandExecution",
                        "aggregatedOutput": "长日志" * 10000,
                    }
                }
            ],
            "nextCursor": "next",
        }
        runtime.sessions.items.return_value = large
        runtime.sessions.item_window = AsyncMock(return_value=large)
        for path in ["items", "item-window?anchor=source"]:
            url = "/api/threads/one/turns/turn/" + path
            compressed = client.get(url, headers={"Accept-Encoding": "gzip"})
            plain = client.get(url, headers={"Accept-Encoding": "gzip;q=0"})
            assert compressed.headers["content-encoding"] == "gzip"
            assert "content-encoding" not in plain.headers
            assert "Accept-Encoding" in compressed.headers["vary"]
            assert compressed.json() == plain.json() == large
        raw = large["data"][0]["item"]
        raw.update({"status": "completed", "id": "cmd"})
        paged = client.get("/api/threads/one/turns/turn/items?deferOutput=true").json()
        assert paged["nextCursor"] == "next"
        assert paged["data"][0]["item"]["samayaOutputDeferred"]
        assert paged["data"][0]["item"]["aggregatedOutput"] is None
        assert raw["aggregatedOutput"] == "长日志" * 10000
        assert client.get(
            "/api/threads/one/turns/turn/command-output?itemId=cmd"
        ).json() == {"aggregatedOutput": raw["aggregatedOutput"]}
        assert (
            client.get(
                "/api/threads/one/turns/turn/command-output?itemId=other"
            ).status_code
            == 409
        )
        assert client.get("/api/threads/one/turns/turn/items").json() == large
        assert client.get("/api/threads/one/turns?limit=0").status_code == 422
        assert (
            client.get("/api/threads/one/turns/turn/items?limit=101").status_code == 422
        )
        summary = client.get("/api/threads/one/turns/turn/summary").json()
        assert summary["threadId"] == "one" and summary["turnId"] == "turn"
        csrf = client.get("/api/auth").json()["csrf"]
        runtime.operations.dispatch = AsyncMock(return_value={"threadId": "one"})
        body = {
            "operationId": "test-operation-identity",
            "action": "send",
            "body": {"threadId": "one", "text": "once", "expectedTurnId": None},
        }
        first = client.post(
            "/api/operations", json=body, headers={"X-Samaya-CSRF": csrf}
        )
        again = client.post(
            "/api/operations", json=body, headers={"X-Samaya-CSRF": csrf}
        )
        assert first.json() == again.json()
        assert first.json()["state"] == "succeeded"
        assert (
            client.get("/api/operations/test-operation-identity").json() == first.json()
        )
        runtime.operations.dispatch.assert_awaited_once()


def test_directory_browse_above_shortcuts(web, monkeypatch):
    from pathlib import Path

    with TestClient(create_app(web)) as client:
        shortcut = web.roots[0]
        response = client.get("/api/directories", params={"path": str(shortcut)})
        assert response.status_code == 200
        assert response.json()["parent"] == str(shortcut.parent)
        response = client.get("/api/directories", params={"path": str(shortcut.parent)})
        assert response.status_code == 200
        response = client.get("/api/directories", params={"path": "/"})
        assert response.json()["parent"] is None
        original = Path.iterdir

        def denied(path):
            if path == shortcut:
                raise PermissionError("denied")
            return original(path)

        monkeypatch.setattr(Path, "iterdir", denied)
        response = client.get("/api/directories", params={"path": str(shortcut)})
        assert response.status_code == 403


def test_usage_reads_account_limits_without_thread_or_mutation(web):
    payload = {
        "rateLimits": {"planType": "pro", "primary": {"usedPercent": 32}},
        "rateLimitsByLimitId": {"codex": {"primary": {"usedPercent": 32}}},
        "rateLimitResetCredits": {"availableCount": 0},
    }
    app = create_app(web)
    with TestClient(app) as client:
        app.state.runtime.connection.rpc = AsyncMock(return_value=payload)
        result = client.get("/api/usage")
        assert result.status_code == 200
        data = result.json()
        assert {key: data[key] for key in payload} == payload
        assert data["updatedAt"] > 0
        app.state.runtime.connection.rpc.assert_awaited_once_with(
            "account/rateLimits/read", {}
        )
        app.state.runtime.connection.rpc.side_effect = ConnectionError("连接已断开")
        assert client.get("/api/usage").status_code == 503


def test_usage_history_reads_account_scope_and_handles_older_daemons(web):
    history = {
        "summary": {"lifetimeTokens": 17, "peakDailyTokens": None},
        "dailyUsageBuckets": [{"startDate": "2026-11-24", "tokens": 0}],
        "threadUsage": {"unrequested": True},
    }
    app = create_app(web)
    with TestClient(app) as client:
        rpc = app.state.runtime.connection.rpc = AsyncMock(return_value=history)
        response = client.get("/api/usage/history")
        assert response.status_code == 200
        data = response.json()
        assert data.pop("updatedAt") > 0
        assert data == {
            "summary": history["summary"],
            "dailyUsageBuckets": history["dailyUsageBuckets"],
        }
        rpc.assert_awaited_once_with("account/usage/read", {})
        rpc.side_effect = JsonRpcError(-32601, "method not found")
        assert client.get("/api/usage/history").status_code == 501


@pytest.mark.parametrize("active_user", ["current", "different", None])
def test_usage_account_only_includes_matching_profile(web, active_user):
    async def read(method, params):
        if method == "account/read":
            assert params == {"refreshToken": False}
            return {
                "account": {
                    "type": "chatgpt",
                    "email": "active@example.com",
                    "planType": "pro",
                },
                "userId": "current",
            }
        assert method == "accountSession/list"
        assert params == {"refreshWorkspaceMetadata": False}
        if active_user is None:
            raise JsonRpcError(-32601, "method not found")
        return {
            "activeSessionId": "active",
            "sessions": [
                {"sessionId": "other", "isActive": False, "email": "other@example.com"},
                {
                    "sessionId": "active",
                    "isActive": True,
                    "userId": active_user,
                    "email": "active@example.com",
                    "displayName": "当前账号",
                    "username": "active",
                },
            ],
        }

    with TestClient(create_app(web)) as client:
        client.app.state.runtime.connection.rpc = AsyncMock(side_effect=read)
        response = client.get("/api/usage/account")
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        assert response.json() == {
            "account": {
                "type": "chatgpt",
                "email": "active@example.com",
                "planType": "pro",
                "displayName": "当前账号" if active_user == "current" else None,
                "username": "active" if active_user == "current" else None,
            }
        }


@pytest.mark.parametrize(
    "path", ["/api/usage", "/api/usage/account", "/api/usage/history"]
)
def test_usage_requires_authentication(web, path):
    web.token = "test-only-long-token"
    app = create_app(web)
    with TestClient(app) as client:
        app.state.runtime.connection.rpc = AsyncMock()
        assert client.get(path).status_code == 401
        app.state.runtime.connection.rpc.assert_not_called()


@pytest.mark.parametrize(
    "params, include_apps", [({}, True), ({"includeApps": "false"}, False)]
)
def test_input_catalog_can_skip_app_discovery(web, params, include_apps):
    with TestClient(create_app(web)) as client:
        catalog = client.app.state.runtime.catalog
        catalog.discover = AsyncMock(
            return_value={"cwd": "/demo", "references": [], "prompts": [], "errors": []}
        )
        response = client.get(
            "/api/input-catalog", params={"threadId": "demo", **params}
        )
        assert response.status_code == 200
        assert any(row["name"] == "fork" for row in response.json()["commands"])
        catalog.discover.assert_awaited_once_with(
            "demo", None, False, include_apps=include_apps
        )


def test_workspace_management_list_passes_exact_scope_and_cursor(web):
    with TestClient(create_app(web)) as client:
        runtime = client.app.state.runtime
        runtime.sessions.threads = AsyncMock(
            return_value={"data": [], "nextCursor": None}
        )
        assert client.get("/api/threads").status_code == 404
        assert client.get("/api/workspaces/threads").status_code == 422
        assert (
            client.get("/api/workspaces/threads", params={"cwd": " "}).status_code
            == 422
        )
        runtime.sessions.threads.assert_not_awaited()
        response = client.get(
            "/api/workspaces/threads",
            params={"cwd": "/demo/Laya", "archived": "true", "cursor": "next-page"},
        )
        assert response.status_code == 200
        runtime.sessions.threads.assert_awaited_once_with(
            archived=True, cursor="next-page", cwd="/demo/Laya"
        )


def test_workspace_listing_continues_past_guardian_pages(web):
    guardian = {
        "id": "review",
        "name": "审批记录",
        "source": {"subAgent": {"other": "guardian"}},
    }
    user = {"id": "user", "name": "Guardian review", "source": "cli"}
    child = {"id": "child", "source": {"subAgent": {"other": "worker"}}}
    with TestClient(create_app(web)) as client:
        queries = client.app.state.runtime.sessions
        queries.threads = AsyncMock(
            side_effect=[
                {"data": [guardian], "nextCursor": "page2"},
                {"data": [user, child, guardian], "nextCursor": "page3"},
            ]
        )
        response = client.get(
            "/api/workspaces/threads", params={"cwd": "/demo/Laya", "archived": True}
        )
        assert response.status_code == 200
        assert response.json() == {"data": [user, child], "nextCursor": "page3"}
        assert queries.threads.await_args_list == [
            call(archived=True, cursor=None, cwd="/demo/Laya"),
            call(archived=True, cursor="page2", cwd="/demo/Laya"),
        ]
        queries.children = AsyncMock(return_value=[child, {"id": guardian["id"]}])
        assert client.get("/api/threads/user/children").json() == {"data": [child]}


@pytest.mark.asyncio
async def test_workspace_filter_is_native_before_pagination(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import Mock

    store = Store(tmp_path)
    service = Runtime(Settings(data_dir=tmp_path), store)
    service.connection.state = "connected"
    native = AsyncMock(
        return_value=Mock(
            model_dump=Mock(return_value={"data": [], "nextCursor": "next"})
        )
    )
    service.connection.adapter = SimpleNamespace(
        sdk=SimpleNamespace(thread_list=native)
    )
    result = await service.sessions.threads(cwd="/demo/Laya", cursor="before")
    assert result["nextCursor"] == "next"
    assert native.call_args.kwargs["cwd"] == "/demo/Laya"
    assert native.call_args.kwargs["cursor"] == "before"
    store.close()


def test_browser_title_is_an_authenticated_instance_setting(web):
    web.token = "test-browser-title-token"
    path = "/api/settings/browser-title"
    with TestClient(create_app(web)) as client:
        assert client.get(path).status_code == 401
        login = client.post("/api/login", json={"token": web.token}).json()
        headers = {"X-Samaya-CSRF": login["csrf"]}
        assert client.get(path).json() == {"browserTitle": "Samaya"}
        assert client.put(path, json={"browserTitle": "实例 A"}).status_code == 403
        assert client.put(
            path, headers=headers, json={"browserTitle": "  实例 A "}
        ).json() == {"browserTitle": "实例 A"}
        assert (
            client.put(
                path, headers=headers, json={"browserTitle": "x" * 81}
            ).status_code
            == 422
        )
    with TestClient(create_app(web)) as client:
        login = client.post("/api/login", json={"token": web.token}).json()
        assert client.get(path).json() == {"browserTitle": "实例 A"}
        assert client.put(
            path,
            headers={"X-Samaya-CSRF": login["csrf"]},
            json={"browserTitle": " "},
        ).json() == {"browserTitle": "Samaya"}
