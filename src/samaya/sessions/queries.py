"""Native session/history queries and explicit subscription restoration."""

import asyncio
import hashlib
import json
import logging
import time
from collections.abc import Callable

from openai_codex.errors import JsonRpcError
from openai_codex.generated.v2_all import ThreadSortKey, ThreadSourceKind

from samaya.cache import ReadCache
from samaya.codex.connection import Connection
from samaya.decisions.service import Decisions
from samaya.signals import ChangeSignal
from samaya.store import Store

from .models import HISTORY_UNAVAILABLE, active_turn, is_guardian_thread, normalize

logger = logging.getLogger(__name__)


def missing_rollout(exc: JsonRpcError) -> bool:
    return any(
        message in str(exc)
        for message in ("missing source rollout", "no rollout found for thread id")
    )


class SessionQueries:
    def __init__(self, connection: Connection, store: Store, decisions: Decisions):
        self.connection, self.store, self.decisions = connection, store, decisions
        self.subscription_problems: dict[str, str] = {}
        self.legacy_items: set[str] = set()
        self.legacy_turns: set[tuple[str, str]] = set()
        self.unavailable_history: dict[tuple[str, str], float] = {}
        self.fresh_threads: set[tuple[str, str]] = set()
        self.setting_snapshots: dict[str, tuple[str, int, dict]] = {}
        self.model_setting_events: dict[str, tuple[str, int, dict]] = {}
        self.setting_changed = ChangeSignal()
        self.settings_revision = 0
        self.open_reads = ReadCache(ttl=0)
        self.item_reads = ReadCache(ttl=0)
        self.plan_reads = ReadCache(ttl=30)
        self.join_reads = ReadCache(ttl=0)
        self.join_generation: str | None = None
        self.joined: set[str] = set()
        self.join_versions: dict[str, int] = {}
        self.guardian_threads: set[str] = set()

    def observe_guardian_thread(self, thread: dict) -> bool:
        tid = thread.get("id")
        if is_guardian_thread(thread):
            if tid:
                self.guardian_threads.add(tid)
            return True
        return tid in self.guardian_threads

    def _subscription_generation(self) -> str:
        generation = self.connection.connection_id
        if self.join_generation != generation:
            self.join_generation = generation
            self.joined.clear()
            self.join_versions.clear()
            self.join_reads.invalidate()
        return generation

    def invalidate_subscription(self, tid: str) -> None:
        self._subscription_generation()
        self.joined.discard(tid)
        self.join_versions[tid] = self.join_versions.get(tid, 0) + 1

    async def latest_for_open(self, tid: str) -> dict:
        if self.connection.state != "connected":
            try:
                await asyncio.wait_for(self.connection.ready.wait(), 1.5)
            except asyncio.TimeoutError:
                raise ConnectionError("Codex 尚未就绪，请等待同步") from None
        generation = self.connection.connection_id
        result = await self.open_reads.get(
            (generation, tid),
            lambda: self.read(tid, latest_only=True),
        )
        if (
            self.connection.connection_id != generation
            or self.connection.state != "connected"
        ):
            raise ConnectionError("Codex 连接已变化，请等待同步")
        return {**result, "generation": generation}

    def created(self, result: dict) -> None:
        """A started thread is already subscribed; resume only persisted sessions."""
        tid = result["thread"]["id"]
        generation = self._subscription_generation()
        self.fresh_threads.add((generation, tid))
        self.joined.add(tid)
        self.setting_snapshots[tid] = (
            generation,
            self.settings_revision,
            {
                k: result.get(k)
                for k in (
                    "model",
                    "reasoningEffort",
                    "serviceTier",
                    "collaborationMode",
                    "approvalPolicy",
                    "approvalsReviewer",
                    "activePermissionProfile",
                    "sandbox",
                )
            },
        )

    def is_fresh(self, thread: dict) -> bool:
        key = (self.connection.connection_id, thread["id"])
        if key not in self.fresh_threads:
            return False
        if thread.get("preview") or thread.get("status", {}).get("type") != "idle":
            self.fresh_threads.discard(key)
            return False
        return True

    def observe_settings(self, event: dict) -> None:
        if event.get("method") in (
            "thread/closed",
            "thread/archived",
            "thread/deleted",
            "thread/status/changed",
        ):
            params = event.get("params") or {}
            tid = params.get("threadId")
            if tid and (
                event["method"] != "thread/status/changed"
                or (params.get("status") or {}).get("type") == "notLoaded"
            ):
                self.invalidate_subscription(tid)
        if event.get("method") in ("turn/started", "turn/completed", "thread/started"):
            params = event.get("params", {})
            tid = params.get("threadId") or params.get("thread", {}).get("id")
            key = (self.connection.connection_id, tid)
            self.unavailable_history.pop(key, None)
            self.legacy_turns.discard(key)
            if event.get("method") != "thread/started":
                self.fresh_threads.discard(key)
        if event.get("method") != "thread/settings/updated":
            return
        params = event["params"]
        settings = params.get("threadSettings", {})
        self.settings_revision += 1
        tid = params["threadId"]
        self.setting_snapshots[tid] = (
            self.connection.connection_id,
            self.settings_revision,
            {
                "model": settings.get("model"),
                "reasoningEffort": settings.get("effort"),
                "serviceTier": settings.get("serviceTier"),
                "collaborationMode": settings.get("collaborationMode"),
                "approvalPolicy": settings.get("approvalPolicy"),
                "approvalsReviewer": settings.get("approvalsReviewer"),
                "activePermissionProfile": settings.get("activePermissionProfile"),
                "sandbox": settings.get("sandbox"),
            },
        )
        self.model_setting_events[tid] = (
            self.connection.connection_id,
            self.settings_revision,
            {
                key: settings[native]
                for key, native in (
                    ("model", "model"),
                    ("reasoningEffort", "effort"),
                    ("serviceTier", "serviceTier"),
                )
                if native in settings
            },
        )
        self.setting_changed.notify()

    async def wait_model_settings(
        self,
        tid: str,
        generation: str,
        after: int,
        matches: Callable[[dict], bool],
    ) -> dict | None:
        async def observe():
            while self.connection.connection_id == generation:
                wake = self.setting_changed.event
                latest = self.model_setting_events.get(tid)
                if (
                    latest
                    and latest[0] == generation
                    and latest[1] > after
                    and matches(latest[2])
                ):
                    return latest[2]
                await wake.wait()
            return None

        try:
            return await asyncio.wait_for(observe(), 0.15)
        except asyncio.TimeoutError:
            return None

    async def settings(
        self, tid: str, refresh: bool = False, *, prefer_fresh_cache: bool = True
    ) -> dict:
        generation = self.connection.connection_id
        cached = self.setting_snapshots.get(tid)
        if (
            cached
            and cached[0] == generation
            and (
                not refresh
                or prefer_fresh_cache
                and (generation, tid) in self.fresh_threads
            )
        ):
            return dict(cached[2])
        revision = self.settings_revision
        try:
            result = await self.connection.rpc(
                "thread/resume", {"threadId": tid, "excludeTurns": True}
            )
        except JsonRpcError as exc:
            if not missing_rollout(exc) or not cached or cached[0] != generation:
                raise
            return dict(cached[2])
        latest = self.setting_snapshots.get(tid)
        if latest and latest[0] == generation and latest[1] > revision:
            return dict(latest[2])
        values = {
            k: result.get(k)
            for k in (
                "model",
                "reasoningEffort",
                "serviceTier",
                "collaborationMode",
                "approvalPolicy",
                "approvalsReviewer",
                "activePermissionProfile",
                "sandbox",
            )
        }
        self.setting_snapshots[tid] = (generation, revision, values)
        return dict(values)

    def with_settings(self, thread: dict) -> dict:
        cached = self.setting_snapshots.get(thread["id"])
        if cached and cached[0] == self.connection.connection_id:
            thread.update(cached[2])
        return thread

    async def restore(self) -> None:
        loaded = set((await self.connection.rpc("thread/loaded/list", {}))["data"])
        for tid in self.store.watched():
            if tid in loaded:
                try:
                    await self.join(tid)
                except JsonRpcError:
                    logger.info("Could not resubscribe one watched thread")

    async def threads(
        self,
        archived: bool = False,
        cursor: str | None = None,
        cwd: str | None = None,
    ) -> dict:
        result = await self.connection.connected().sdk.thread_list(
            archived=archived,
            cursor=cursor,
            limit=100,
            source_kinds=list(ThreadSourceKind),
            sort_key=ThreadSortKey.updated_at,
            use_state_db_only=True,
            **({"cwd": cwd} if cwd is not None else {}),
        )
        data = result.model_dump(mode="json", by_alias=True)
        data["data"] = [normalize({**t, "archived": archived}) for t in data["data"]]
        return data

    async def visible_threads(
        self,
        archived: bool = False,
        cursor: str | None = None,
        cwd: str | None = None,
    ) -> dict:
        seen = {cursor}
        while True:
            page = await self.threads(archived=archived, cursor=cursor, cwd=cwd)
            rows = page["data"]
            visible = [row for row in rows if not self.observe_guardian_thread(row)]
            next_cursor = page.get("nextCursor")
            if visible or not rows or not next_cursor:
                return {**page, "data": visible}
            # A native page may contain only approval records.
            if next_cursor in seen:
                raise ValueError("会话目录游标未推进，请刷新重试")
            seen.add(next_cursor)
            cursor = next_cursor

    async def turns(
        self,
        tid: str,
        cursor: str | None = None,
        limit: int = 20,
        *,
        items_view: str = "notLoaded",
    ) -> dict:
        summary = (await self.read(tid, include_turns=False))["thread"]
        if self.is_fresh(summary):
            return {"data": [], "nextCursor": None, "historyAvailable": True}
        if summary.get("historyAvailable") is False:
            return {
                "data": [],
                "nextCursor": None,
                "historyAvailable": False,
                "historyNotice": HISTORY_UNAVAILABLE,
            }
        key = (self.connection.connection_id, tid)
        if key not in self.legacy_turns and not (cursor or "").startswith("legacy:"):
            try:
                return await self.connection.rpc(
                    "thread/turns/list",
                    {
                        "threadId": tid,
                        "cursor": cursor,
                        "limit": limit,
                        "sortDirection": "desc",
                        "itemsView": items_view,
                    },
                )
            except JsonRpcError as exc:
                if "-32601" not in str(exc):
                    raise
                self.legacy_turns.add(key)
        if cursor and not cursor.startswith("legacy:"):
            raise ValueError("历史接口已变化，请重新加载会话")
        offset = int(cursor.split(":", 1)[1]) if cursor else 0
        if offset < 0:
            raise ValueError("无效历史游标")
        result = await self.read(tid)
        if result.get("historyAvailable") is False:
            return {
                "data": [],
                "nextCursor": None,
                "historyAvailable": False,
                "historyNotice": HISTORY_UNAVAILABLE,
            }
        thread = result["thread"]
        rows = list(reversed(thread.get("turns", [])))
        return {
            "data": rows[offset : offset + limit],
            "nextCursor": f"legacy:{offset + limit}"
            if offset + limit < len(rows)
            else None,
            "historyAvailable": True,
        }

    async def latest_plan(self, tid: str) -> dict:
        page = await self.turns(tid, limit=1)
        if page.get("historyAvailable") is False:
            raise ValueError(HISTORY_UNAVAILABLE)
        turn = next(iter(page["data"]), None)
        turn_id = turn["id"] if turn else None
        plan = None
        if turn and turn["status"] == "completed":

            async def find_plan():
                async for entries in self.item_pages(tid, turn["id"]):
                    for entry in entries:
                        candidate = entry["item"]
                        if (
                            candidate["type"] == "plan"
                            and (candidate.get("text") or "").strip()
                        ):
                            return candidate["id"]
                return None

            item = await self.plan_reads.get(
                (self.connection.connection_id, tid, turn_id), find_plan
            )
            if item:
                plan = {
                    "turnId": turn_id,
                    "planItemId": item,
                    "execution": self.store.plan_execution((tid, turn_id, item)),
                }
        return {"latestTurnId": turn_id, "plan": plan}

    async def require_history(self, tid: str) -> None:
        thread = (await self.read(tid))["thread"]
        if thread.get("historyAvailable") is False:
            raise ValueError(HISTORY_UNAVAILABLE)

    async def paged_history(self, tid: str) -> list[dict]:
        """Use the native full turn view when a store cannot serve thread/read history."""
        rows, cursor = [], None
        while True:
            page = await self.connection.rpc(
                "thread/turns/list",
                {
                    "threadId": tid,
                    "cursor": cursor,
                    "limit": 100,
                    "sortDirection": "asc",
                    "itemsView": "full",
                },
            )
            rows.extend(page["data"])
            cursor = page.get("nextCursor")
            if not cursor:
                return rows

    async def item_window(
        self, tid: str, turn_id: str, anchor: str, direction: str, *, radius: int = 20
    ) -> dict:
        """Address an older question without replaying intervening pages."""

        async def page(item_id, order, limit):
            return await self.connection.rpc(
                "thread/items/list",
                {
                    "threadId": tid,
                    "turnId": turn_id,
                    "limit": limit,
                    "sortDirection": order,
                    "cursor": {"type": "item", "itemId": item_id} if item_id else None,
                },
            )

        generation = self.connection.connection_id
        if direction == "around":
            # The native item cursor is exclusive. Read back from one item
            # beyond the desired window so the source is included verbatim.
            after = (await page(anchor, "asc", radius + 1))["data"]
            edge = after[-1]["item"]["id"] if len(after) == radius + 1 else None
            result = await page(edge, "desc", radius * 2 + 1)
            if not any(row["item"]["id"] == anchor for row in result["data"]):
                raise ValueError("无法定位原始记录")
            before, newer = bool(result.get("nextCursor")), bool(edge)
        else:
            result = await page(anchor, "asc" if direction == "newer" else "desc", 41)
            more = bool(result.get("nextCursor"))
            before, newer = (True, more) if direction == "newer" else (more, True)
        if generation != self.connection.connection_id:
            raise ConnectionError("会话连接已变化，请重新读取")
        entries = result["data"]
        return {
            "data": entries if direction == "newer" else entries[::-1],
            "earlier": before,
            "newer": newer,
        }

    async def command_output(self, tid: str, turn_id: str, item_id: str) -> dict:
        try:
            window = await self.item_window(tid, turn_id, item_id, "around", radius=0)
            item = window["data"][0]["item"]
        except JsonRpcError as exc:
            if "-32602" not in str(exc) and "-32601" not in str(exc):
                raise
            # Older servers accept only sequential cursors.
            item = None
            async for entries in self.item_pages(tid, turn_id):
                item = next(
                    (e["item"] for e in entries if e["item"]["id"] == item_id), None
                )
                if item:
                    break
        if (
            not item
            or item["id"] != item_id
            or item["type"] != "commandExecution"
            or not isinstance(item.get("aggregatedOutput"), str)
        ):
            raise ValueError("无法读取该命令的输出")
        return {"aggregatedOutput": item["aggregatedOutput"]}

    async def item_pages(self, tid: str, turn_id: str):
        cursor = None
        seen = set()
        while True:
            page = await self.items(tid, turn_id, cursor, limit=100)
            yield page["data"]
            cursor = page.get("nextCursor")
            if not cursor:
                return
            if cursor in seen:
                raise ConnectionError("历史游标未前进")
            seen.add(cursor)

    async def items(
        self, tid: str, turn_id: str, cursor: str | None = None, limit: int = 50
    ) -> dict:
        generation = self.connection.connection_id
        result = await self.item_reads.get(
            (generation, tid, turn_id, cursor, limit),
            lambda: self._items(tid, turn_id, cursor, limit),
        )
        if generation != self.connection.connection_id:
            raise ConnectionError("会话连接已变化，请重新读取")
        return result

    async def _items(
        self, tid: str, turn_id: str, cursor: str | None, limit: int
    ) -> dict:
        if tid not in self.legacy_items and not (cursor or "").startswith("legacy:"):
            try:
                result = await self.connection.rpc(
                    "thread/items/list",
                    {
                        "threadId": tid,
                        "turnId": turn_id,
                        "cursor": cursor,
                        "limit": limit,
                        "sortDirection": "desc",
                    },
                )
                return {**result, "samayaCursor": self.store.cursor()}
            except JsonRpcError as exc:
                # Verified on one older native thread in this daemon. The fallback is
                # still the official protocol, never Codex's database/history files.
                if "-32601" not in str(exc):
                    raise
                self.legacy_items.add(tid)
        offset = int(cursor.split(":", 1)[1]) if cursor else 0
        if offset < 0:
            raise ValueError("无效历史游标")
        result = await self.read(tid)
        if result.get("historyAvailable") is False:
            raise ValueError(HISTORY_UNAVAILABLE)
        thread = result["thread"]
        turn = next((t for t in thread.get("turns", []) if t["id"] == turn_id), None)
        if turn is None:
            raise ValueError("指定轮次未出现在可恢复历史中")
        rows = list(reversed(turn.get("items", [])))
        return {
            "data": [
                {"turnId": turn_id, "item": i} for i in rows[offset : offset + limit]
            ],
            "nextCursor": f"legacy:{offset + limit}"
            if offset + limit < len(rows)
            else None,
            "samayaCursor": self.store.cursor(),
            "historyNotice": "此旧会话未支持条目分页；通过官方完整历史接口恢复后分段展示。",
        }

    async def join(self, tid: str) -> None:
        generation = self._subscription_generation()
        if tid in self.joined:
            return
        version = self.join_versions.get(tid, 0)

        async def subscribe() -> None:
            subscribed = await self._resume_subscription(tid)
            if (
                subscribed
                and self.connection.connection_id == generation
                and self.join_versions.get(tid, 0) == version
            ):
                self.joined.add(tid)

        await self.join_reads.get((generation, tid, version), subscribe)
        if self.connection.connection_id != generation:
            raise ConnectionError("Codex 连接已变化，请等待同步")
        if self.join_versions.get(tid, 0) != version:
            raise ValueError("会话订阅已变化，请重试")

    async def _resume_subscription(self, tid: str) -> bool:
        try:
            await self.connection.rpc(
                "thread/resume", {"threadId": tid, "excludeTurns": True}
            )
            return True
        except JsonRpcError as exc:
            # 0.160.0 creates paginated threads before their first rollout exists.
            if not missing_rollout(exc):
                raise
            thread = (
                await self.connection.rpc(
                    "thread/read", {"threadId": tid, "includeTurns": False}
                )
            )["thread"]
            if thread.get("preview") or thread.get("status", {}).get("type") != "idle":
                raise
            return False

    async def read(
        self,
        tid: str,
        subscribe: bool = False,
        include_turns: bool = True,
        latest_only: bool = False,
    ) -> dict:
        summary = await self.connection.rpc(
            "thread/read", {"threadId": tid, "includeTurns": False}
        )
        key = (self.connection.connection_id, tid)
        unavailable_until = self.unavailable_history.get(key, 0)
        if unavailable_until and unavailable_until <= time.monotonic():
            self.unavailable_history.pop(key, None)
            self.legacy_turns.discard(key)
        if self.is_fresh(summary["thread"]):
            summary["thread"]["turns"] = []
            if subscribe:
                self.store.watch(tid)
            include_turns = False
        if not include_turns or key in self.unavailable_history:
            summary["thread"] = self.with_settings(normalize(summary["thread"]))
            if key in self.unavailable_history:
                summary["thread"].update(
                    historyAvailable=False,
                    historyNotice=HISTORY_UNAVAILABLE,
                )
                summary.update(
                    historyAvailable=False, historyNotice=HISTORY_UNAVAILABLE
                )
            summary.update(
                cursor=self.store.cursor(),
                pendingRequests=[
                    p
                    for p in self.decisions.pending.values()
                    if p.get("params", {}).get("threadId") == tid
                ],
            )
            return summary
        if latest_only and key not in self.legacy_turns:
            try:
                page = await self.connection.rpc(
                    "thread/turns/list",
                    {
                        "threadId": tid,
                        "cursor": None,
                        "limit": 1,
                        "sortDirection": "desc",
                        "itemsView": "notLoaded",
                    },
                )
                summary["thread"] = self.with_settings(normalize(summary["thread"]))
                summary["thread"]["turns"] = page["data"]
                if page.get("historyAvailable") is False:
                    summary["thread"].update(
                        historyAvailable=False, historyNotice=HISTORY_UNAVAILABLE
                    )
                return summary
            except JsonRpcError as exc:
                if "-32601" not in str(exc):
                    raise
                self.legacy_turns.add(key)
        if subscribe:
            try:
                await self.join(tid)
                self.store.watch(tid)
                self.subscription_problems.pop(tid, None)
            except JsonRpcError as exc:
                self.subscription_problems[tid] = str(exc)
        try:
            result = await self.connection.rpc(
                "thread/read", {"threadId": tid, "includeTurns": True}
            )
        except JsonRpcError as exc:
            if "-32601" in str(exc):
                result = summary
                try:
                    result["thread"]["turns"] = await self.paged_history(tid)
                except JsonRpcError as paged_exc:
                    if "-32601" not in str(paged_exc):
                        raise
                    self.unavailable_history[key] = time.monotonic() + 5
                    result.update(
                        historyAvailable=False, historyNotice=HISTORY_UNAVAILABLE
                    )
                    result["thread"].update(
                        historyAvailable=False,
                        historyNotice=HISTORY_UNAVAILABLE,
                    )
            elif not missing_rollout(exc):
                raise
            else:
                result = summary
                if result["thread"].get("preview"):
                    raise
                result["historyNotice"] = "新会话尚未产生历史记录"

        result["thread"] = self.with_settings(normalize(result["thread"]))
        result["pendingRequests"] = [
            p
            for p in self.decisions.pending.values()
            if p.get("params", {}).get("threadId") == tid
        ]
        result["subscriptionNotice"] = self.subscription_problems.get(tid)
        result["toolProgress"] = {
            item: message
            for (thread, item), message in self.decisions.progress.items()
            if thread == tid
        }
        result["cursor"] = self.store.cursor()
        return result

    async def children(self, tid: str) -> list[dict]:
        rows = []
        for archived in (False, True):
            cursor = None
            while True:
                page = await self.connection.rpc(
                    "thread/list",
                    {
                        "ancestorThreadId": tid,
                        "archived": archived,
                        "sourceKinds": [s.value for s in ThreadSourceKind],
                        "limit": 100,
                        "cursor": cursor,
                        "useStateDbOnly": True,
                    },
                )
                rows.extend(
                    normalize({**t, "archived": archived}) for t in page["data"]
                )
                cursor = page.get("nextCursor")
                if not cursor:
                    break
        return rows

    async def terminals(self, tid: str) -> dict:
        rows, cursor = [], None
        while True:
            page = await self.connection.rpc(
                "thread/backgroundTerminals/list",
                {"threadId": tid, "limit": 100, "cursor": cursor},
            )
            rows.extend(page["data"])
            cursor = page.get("nextCursor")
            if not cursor:
                return {"data": rows}

    async def idle(self, tid: str) -> dict:
        thread = (await self.read(tid, latest_only=True))["thread"]
        if thread.get("historyAvailable") is False:
            raise ValueError(HISTORY_UNAVAILABLE)
        state = thread.get("status", {}).get("type")
        if active_turn(thread) or state == "active":
            raise ValueError("会话正在执行；请等待本轮结束或明确停止当前轮次")
        if state not in ("idle", "notLoaded", "systemError"):
            raise ValueError("无法确认会话状态，暂不执行此操作")
        return thread

    async def preview(self, tid: str) -> dict:
        root = (await self.read(tid))["thread"]
        scope = [root] + await self.children(tid)
        values = [
            {
                "id": t["id"],
                "name": t.get("name") or t.get("preview") or "未命名会话",
                "cwd": t["cwd"],
                "status": t.get("status"),
            }
            for t in scope
        ]
        digest = hashlib.sha256(
            json.dumps(
                sorted((t["id"], t["cwd"], t.get("name") or "") for t in scope)
            ).encode()
        ).hexdigest()
        return {"scope": values, "digest": digest}
