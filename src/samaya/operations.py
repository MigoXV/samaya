"""Durable operation identities, per-thread serialization and HTTP-independent work."""

import asyncio
import json
import logging
import time
from collections import defaultdict
from collections.abc import Awaitable, Callable

from openai_codex.errors import JsonRpcError

from samaya.composer.files import file_ids
from samaya.composer.images import message_inputs
from samaya.decisions.async_questions import native_question_id
from samaya.input_timing import input_phases
from samaya.store import Store

logger = logging.getLogger(__name__)

QUEUE_TIMEOUT = 15
DISPATCH_TIMEOUT = 120


class Operations:
    def __init__(
        self,
        store: Store,
        dispatch: Callable[[str, dict], Awaitable[dict]],
        publish: Callable[[dict], Awaitable[None]],
    ):
        self.store, self.dispatch, self.publish = store, dispatch, publish
        self.locks: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self.tasks: set[asyncio.Task] = set()

    async def close(self) -> None:
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    @staticmethod
    def validate_action(action: str, body: dict) -> None:
        required = {
            "command": ["threadId", "command"],
            "shell": ["threadId", "command", "expectedCwd"],
            "create": ["cwd"],
            "send": ["threadId"],
            "steer": ["threadId", "expectedTurnId"],
            "interrupt": ["threadId", "turnId"],
            "workspace": ["threadId", "cwd", "expectedCwd"],
            "terminate": ["threadId", "processId"],
            "archive": ["threadId", "digest"],
            "delete": ["threadId", "digest"],
            "unarchive": ["threadId"],
            "respond": ["threadId", "requestKey"],
            "plan_execute": ["threadId", "turnId", "planItemId"],
        }
        if action not in required:
            raise ValueError("不支持的操作")
        for field in required[action]:
            if not isinstance(body.get(field), str) or not body[field].strip():
                raise ValueError(f"缺少有效参数：{field}")
        if action == "shell" and any(
            body.get(key) for key in ("images", "files", "references")
        ):
            raise ValueError("Shell 命令不能同时附带图片、文件或引用")
        if action == "respond" and not isinstance(body.get("response"), dict):
            raise ValueError("无效的输入响应")
        if action == "plan_execute" and not isinstance(body.get("clearContext"), bool):
            raise ValueError("缺少计划执行方式")
        if "asyncQuestionReply" in body:
            reply = body["asyncQuestionReply"]
            if (
                action != "send"
                or not isinstance(reply, dict)
                or not native_question_id(reply.get("questionItemId"))
                or not isinstance(reply.get("answer"), str)
                or not reply["answer"].strip()
                or any(
                    body.get(key) for key in ("text", "images", "files", "references")
                )
            ):
                raise ValueError("无效的异步问题答复")
        elif action in ("send", "steer"):
            uploaded = file_ids(body.get("files", []))
            message_inputs(
                body.get("text", ""), body.get("images", []), allow_empty=bool(uploaded)
            )
        if action == "send" and "expectedTurnId" not in body:
            raise ValueError("缺少会话版本，请刷新")

    async def execute(
        self, key: str, action: str, body: dict, *, wait: bool = True, grace: float = 0
    ) -> dict:
        arrival = time.perf_counter()
        self.validate_action(action, body)
        input_target = (
            (body["threadId"], action) if action in ("send", "steer") else None
        )
        fresh, receipt = self.store.reserve(
            key, {"action": action, "body": body}, input_target=input_target
        )
        if not fresh:
            return receipt
        # Retain task independently of HTTP disconnect/cancellation.
        task = asyncio.create_task(
            self._execute(key, action, body, arrival, time.perf_counter())
        )
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        pending = {"operationId": key, "state": "pending", "result": None}
        if wait:
            return await asyncio.shield(task)
        if grace:
            try:
                return await asyncio.wait_for(asyncio.shield(task), grace)
            except asyncio.TimeoutError:
                return pending
        return pending

    async def observe_input(self, params: dict) -> None:
        item = params.get("item") or {}
        key, tid = item.get("clientId"), params.get("threadId")
        turn_id, item_id = params.get("turnId"), item.get("id")
        if item.get("type") != "userMessage" or not all((key, tid, turn_id, item_id)):
            return
        receipt = self.store.confirm_input(key, tid, turn_id, item_id)
        if receipt:
            await self.publish({"method": "samaya/operation", "params": receipt})

    async def _execute(
        self, key: str, action: str, body: dict, arrival: float, reserved: float
    ) -> dict:
        dispatched = False
        phases = (
            {"accept": round((reserved - arrival) * 1000, 1)}
            if action in ("send", "steer")
            else None
        )

        async def dispatch() -> dict:
            nonlocal dispatched
            if action == "plan_execute":
                identity = (body["threadId"], body["turnId"], body["planItemId"])
                state = self.store.plan_execution(identity)
                if state == "executed":
                    raise ValueError("此计划已经启动")
                if state:
                    raise ValueError("此计划的执行结果待确认，请查看操作回执")
                self.store.track_plan_execution(identity, key)
            dispatched = True
            logger.info(
                "operation dispatch action=%s id=%s thread=%s",
                action,
                key,
                body.get("threadId", "-"),
            )
            if phases is None:
                return await asyncio.wait_for(
                    self.dispatch(action, body), DISPATCH_TIMEOUT
                )
            phases["queue"] = round((time.perf_counter() - reserved) * 1000, 1)
            token = input_phases.set(phases)
            try:
                return await asyncio.wait_for(
                    self.dispatch(action, {**body, "clientUserMessageId": key}),
                    DISPATCH_TIMEOUT,
                )
            finally:
                input_phases.reset(token)

        try:
            if action in ("respond", "interrupt"):
                result = await dispatch()
            else:
                lock = self.locks[body.get("threadId", "create")]
                await asyncio.wait_for(lock.acquire(), QUEUE_TIMEOUT)
                try:
                    result = await dispatch()
                finally:
                    lock.release()
            receipt = self.store.finish(key, "succeeded", result)
        except asyncio.TimeoutError:
            receipt = self.store.finish(
                key,
                "uncertain" if dispatched else "failed",
                {
                    "message": "操作结果超时未确认，请核对会话；不会自动重发。"
                    if dispatched
                    else "此会话的前一操作仍未完成，本次操作未执行，请稍后重试。"
                },
            )
        except asyncio.CancelledError:
            self.store.finish(
                key,
                "uncertain" if dispatched else "failed",
                {
                    "message": "服务已停止，操作结果待确认。"
                    if dispatched
                    else "服务已停止，本次排队操作未执行。",
                },
            )
            raise
        except (ValueError, FileNotFoundError) as exc:
            receipt = self.store.finish(key, "failed", {"message": str(exc)})
        except Exception as exc:  # noqa: BLE001 - contain transport failures and uncertain submissions
            # A protocol rejection is definite. Transport failure may have followed execution.
            definite = isinstance(exc, JsonRpcError)
            receipt = self.store.finish(
                key, "failed" if definite else "uncertain", {"message": str(exc)[:1500]}
            )
        logger.info(
            "operation action=%s id=%s thread=%s state=%s",
            action,
            key,
            body.get("threadId") or (receipt.get("result") or {}).get("threadId", "-"),
            receipt["state"],
        )
        if phases is not None:
            phases.setdefault(
                "queue", round((time.perf_counter() - reserved) * 1000, 1)
            )
            phases["receipt"] = round((time.perf_counter() - arrival) * 1000, 1)
            result = receipt.get("result") or {}
            native_turn = result.get("turn")
            turn = (
                native_turn.get("id") if isinstance(native_turn, dict) else None
            ) or result.get("turnId")
            logger.info(
                "input receipt id=%s thread=%s turn=%s state=%s ms=%s",
                key,
                body["threadId"],
                turn or "-",
                receipt["state"],
                json.dumps(phases),
            )
        await self.publish(
            {
                "method": "samaya/operation",
                "params": {
                    **receipt,
                    "threadId": body.get("threadId")
                    or receipt.get("result", {}).get("threadId"),
                    "action": action,
                    **(
                        {
                            "asyncQuestionItemId": body["asyncQuestionReply"][
                                "questionItemId"
                            ]
                        }
                        if "asyncQuestionReply" in body
                        else {}
                    ),
                },
            }
        )
        return receipt
