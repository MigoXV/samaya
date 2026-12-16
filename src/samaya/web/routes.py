"""HTTP endpoints; native Codex protocol stays behind services."""

import gzip
import json
import time

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from openai_codex.errors import JsonRpcError
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from samaya.codex.usage import read_usage_account
from samaya.composer.commands import registry
from samaya.composer.files import UploadTooLarge, save_upload
from samaya.composer.images import MAX_TOTAL_IMAGE_BYTES
from samaya.composer.models import draft_settings
from samaya.config import Settings
from samaya.runtime import Runtime

from .assets import accepts_gzip
from .downloads import download_response


def defer_command_output(page: dict) -> dict:
    # Pages can be shared by concurrent full reads. Only replace entries in
    # the reader's response, never the native objects or the cursor.
    rows = []
    for entry in page["data"]:
        item = entry["item"]
        if (
            item.get("type") == "commandExecution"
            and item.get("status") in {"completed", "failed", "interrupted"}
            and item.get("id")
            and item.get("source") != "userShell"
            and isinstance(item.get("aggregatedOutput"), str)
            and len(item["aggregatedOutput"]) > 4096
        ):
            entry = {
                **entry,
                "item": {
                    **item,
                    "aggregatedOutput": None,
                    "samayaOutputDeferred": True,
                },
            }
        rows.append(entry)
    return {**page, "data": rows}


class Operation(BaseModel):
    operationId: str = Field(min_length=16, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")
    action: str = Field(max_length=30)
    body: dict


class BrowserTitle(BaseModel):
    browserTitle: str = Field(max_length=80)


class AsyncQuestionsSkip(BaseModel):
    questionItemIds: list[str] = Field(min_length=1, max_length=10000)


class AsyncQuestionSkip(BaseModel):
    questionItemId: str = Field(min_length=1, max_length=1024)


def register_routes(application: FastAPI, config: Settings) -> None:
    def service() -> Runtime:
        return application.state.runtime

    @application.get("/api/settings/browser-title", response_model=BrowserTitle)
    async def get_browser_title():
        return BrowserTitle(browserTitle=application.state.store.browser_title())

    @application.put("/api/settings/browser-title", response_model=BrowserTitle)
    async def set_browser_title(body: BrowserTitle):
        title = body.browserTitle.strip() or "Samaya"
        application.state.store.set_browser_title(title)
        return BrowserTitle(browserTitle=title)

    @application.api_route("/api/threads/{tid}/files/download", methods=["GET", "HEAD"])
    async def download(tid: str, path: str = Query(min_length=1, max_length=8192)):
        directory = config.directory(await service().catalog.directory(tid, None))
        return await run_in_threadpool(download_response, directory, path)

    @application.api_route("/api/threads/{tid}/files/preview", methods=["GET", "HEAD"])
    async def image_preview(tid: str, path: str = Query(min_length=1, max_length=8192)):
        directory = config.directory(await service().catalog.directory(tid, None))
        return await run_in_threadpool(download_response, directory, path, True)

    @application.post("/api/uploads")
    async def upload(
        request: Request,
        filename: str,
        cwd: str | None = None,
        threadId: str | None = None,
    ):
        directory = config.directory(await service().catalog.directory(threadId, cwd))
        if cwd is not None and config.directory(cwd) != directory:
            raise ValueError("工作目录已变化，请重新上传文件")
        try:
            return await save_upload(directory, filename, request.stream())
        except UploadTooLarge as exc:
            raise HTTPException(413, str(exc)) from exc

    @application.get("/api/input-catalog")
    async def input_catalog(
        threadId: str | None = None,
        cwd: str | None = None,
        refresh: bool = False,
        includeApps: bool = True,
    ):
        return {
            **await service().catalog.discover(
                threadId, cwd, refresh, include_apps=includeApps
            ),
            "commands": registry(),
        }

    @application.get("/api/threads/{tid}/command-context")
    async def command_context(tid: str, command: str):
        return await service().commands.context(tid, command)

    @application.get("/api/threads/{tid}/model-settings")
    async def model_settings(tid: str):
        runtime = service()
        thread = (await runtime.sessions.latest_for_open(tid))["thread"]
        return await runtime.commands.model_settings(tid, refresh=True, thread=thread)

    @application.get("/api/threads/{tid}/bootstrap")
    async def thread_bootstrap(tid: str):
        result = await service().monitor.bootstrap(tid)
        if result is None:
            raise HTTPException(404, "会话已归档或不可用")
        return result

    @application.get("/api/model-settings")
    async def workspace_model_settings(cwd: str):
        return await draft_settings(service().connection, str(config.directory(cwd)))

    @application.get("/api/collaboration-modes")
    async def collaboration_modes():
        return await service().connection.rpc("collaborationMode/list", {})

    @application.get("/api/threads/{tid}/mode-settings")
    async def mode_settings(tid: str):
        context = await service().commands.context(tid, "plan")
        field = context["fields"][0]
        return {
            "current": field["value"],
            "modes": field["options"],
            "expectedTurnId": context["expectedTurnId"],
            "editable": not context["readOnly"],
        }

    @application.get("/api/status")
    async def status():
        return service().status()

    @application.get("/api/usage")
    async def usage():
        return {
            **await service().connection.rpc("account/rateLimits/read", {}),
            "updatedAt": time.time(),
        }

    @application.get("/api/usage/account")
    async def usage_account():
        return await read_usage_account(service().connection)

    @application.get("/api/usage/history")
    async def usage_history():
        try:
            history = await service().connection.rpc("account/usage/read", {})
        except JsonRpcError as exc:
            if exc.code == -32601:
                raise HTTPException(501, "当前 Codex 服务不支持读取历史用量") from exc
            raise HTTPException(502, "暂时无法读取历史用量") from exc
        return {
            "summary": history.get("summary"),
            "dailyUsageBuckets": history.get("dailyUsageBuckets"),
            "updatedAt": time.time(),
        }

    @application.get("/api/directories")
    async def directories(path: str | None = None):
        if path is None:
            return {
                "path": None,
                "parent": None,
                "data": [{"name": str(p), "path": str(p)} for p in config.roots],
            }
        try:
            directory = config.directory(path)
            entries = []
            for item in sorted(directory.iterdir(), key=lambda p: p.name.lower()):
                if item.name.startswith("."):
                    continue
                try:
                    checked = config.directory(str(item))
                    entries.append({"name": item.name, "path": str(checked)})
                except (ValueError, OSError):
                    continue
                if len(entries) >= 200:
                    break
            parent = str(directory.parent) if directory.parent != directory else None
            return {"path": str(directory), "parent": parent, "data": entries}
        except PermissionError:
            raise HTTPException(403, "没有权限读取目录")

    async def json_page(request: Request, data: dict):
        # Native history can contain megabytes of tool output. Keep both JSON
        # encoding and compression out of the connection's event loop.
        response = await run_in_threadpool(
            JSONResponse, data, headers={"Vary": "Accept-Encoding"}
        )
        if len(response.body) < 1024 or not accepts_gzip(
            request.headers.get("Accept-Encoding", "")
        ):
            return response
        compressed = await run_in_threadpool(gzip.compress, response.body, 3)
        return Response(
            compressed,
            media_type=response.media_type,
            headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
        )

    @application.get("/api/monitor")
    async def monitor(request: Request):
        return await json_page(request, service().monitor.snapshot())

    @application.get("/api/threads/{tid}/latest-plan")
    async def latest_plan(tid: str):
        return await service().sessions.latest_plan(tid)

    @application.get("/api/threads/{tid}/turns")
    async def turns(
        request: Request,
        tid: str,
        cursor: str | None = None,
        limit: int = Query(20, ge=1, le=100),
    ):
        runtime = service()
        result = await runtime.sessions.turns(tid, cursor, limit)
        if cursor is None and result.get("historyAvailable") is not False:
            runtime.monitor.prioritize_unconfirmed(tid)
        return await json_page(request, result)

    @application.get("/api/threads/{tid}/turns/{turn_id}/items")
    async def turn_items(
        request: Request,
        tid: str,
        turn_id: str,
        cursor: str | None = None,
        limit: int = Query(50, ge=1, le=100),
        deferOutput: bool = False,
    ):
        page = await service().sessions.items(tid, turn_id, cursor, limit)
        return await json_page(
            request, defer_command_output(page) if deferOutput else page
        )

    @application.get("/api/threads/{tid}/turns/{turn_id}/command-output")
    async def command_output(
        request: Request,
        tid: str,
        turn_id: str,
        itemId: str = Query(min_length=1, max_length=1024),
    ):
        return await json_page(
            request, await service().sessions.command_output(tid, turn_id, itemId)
        )

    @application.get("/api/threads/{tid}/turns/{turn_id}/item-window")
    async def turn_item_window(
        request: Request,
        tid: str,
        turn_id: str,
        anchor: str = Query(min_length=1, max_length=1024),
        direction: str = Query("around", pattern="^(around|earlier|newer)$"),
    ):
        return await json_page(
            request,
            defer_command_output(
                await service().sessions.item_window(tid, turn_id, anchor, direction)
            ),
        )

    @application.get("/api/threads/{tid}/turns/{turn_id}/summary")
    async def turn_summary(tid: str, turn_id: str):
        return service().monitor.turn_summary(tid, turn_id)

    @application.get("/api/workspaces/threads")
    async def workspace_threads(
        cwd: str = Query(min_length=1),
        archived: bool = False,
        cursor: str | None = None,
    ):
        if not cwd.strip():
            raise HTTPException(422, "必须指定工作区目录")
        return await service().sessions.visible_threads(
            archived=archived, cursor=cursor, cwd=cwd
        )

    @application.get("/api/threads/{tid}")
    async def thread(tid: str, subscribe: bool = False):
        return await service().sessions.read(tid, subscribe)

    @application.get("/api/threads/{tid}/children")
    async def children(tid: str):
        queries = service().sessions
        return {
            "data": [
                thread
                for thread in await queries.children(tid)
                if not queries.observe_guardian_thread(thread)
            ]
        }

    @application.get("/api/threads/{tid}/async-questions")
    async def async_questions(tid: str):
        return await service().async_questions.snapshot(tid)

    @application.post("/api/threads/{tid}/async-questions/skip-all")
    async def skip_all_async_questions(tid: str, body: AsyncQuestionsSkip):
        runtime = service()
        skipped = await runtime.async_questions.skip_all(tid, body.questionItemIds)
        if skipped:
            await runtime.notify_questions(tid)
        return {"skipped": skipped}

    @application.post("/api/threads/{tid}/async-questions/skip")
    async def skip_async_question(tid: str, body: AsyncQuestionSkip):
        runtime = service()
        if await runtime.async_questions.skip(tid, body.questionItemId):
            await runtime.notify_questions(tid)
        return {"ok": True}

    @application.get("/api/threads/{tid}/terminals")
    async def terminals(tid: str):
        return await service().sessions.terminals(tid)

    @application.get("/api/threads/{tid}/cleanup-preview")
    async def preview(tid: str):
        return await service().sessions.preview(tid)

    @application.post("/api/operations")
    async def operation(body: Operation, request: Request):
        # Bound message/request size independently of frontend controls.
        envelope = body.body
        if body.action in ("send", "steer") and body.body.get("images"):
            envelope = {
                key: value for key, value in body.body.items() if key != "images"
            }
            images = body.body["images"]
            if not isinstance(images, list):
                raise HTTPException(422, "无效的图片列表")
            total = 0
            for image in images:
                if not isinstance(image, dict) or not isinstance(image.get("url"), str):
                    raise HTTPException(422, "无效的图片地址")
                url = image["url"]
                separator = url.find(",", 0, 64)
                padding = 2 if url.endswith("==") else int(url.endswith("="))
                total += max(0, (len(url) - separator - 1) * 3 // 4 - padding)
                if total > MAX_TOTAL_IMAGE_BYTES:
                    raise HTTPException(413, "图片消息过大，图片总大小不能超过 10 MB")
        if len(json.dumps(envelope)) > 200000:
            raise HTTPException(413, "请求过大")
        if "respond-async" in request.headers.get("prefer", ""):
            quick_settings = body.action == "command" and body.body.get("command") in (
                "model",
                "reasoning",
                "fast",
            )
            receipt = await service().operations.execute(
                body.operationId,
                body.action,
                body.body,
                wait=False,
                grace=0.075 if quick_settings else 0,
            )
            return JSONResponse(
                receipt, status_code=202 if receipt["state"] == "pending" else 200
            )
        return await service().operations.execute(
            body.operationId, body.action, body.body
        )

    @application.get("/api/operations/{key}")
    async def receipt(key: str):
        result = application.state.store.receipt(key)
        if result is None:
            raise HTTPException(404, "尚未找到此请求；请核查会话，不会自动重复提交")
        return result
