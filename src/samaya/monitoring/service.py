"""A bounded, disposable view of native Codex threads. No task model or database.

Polling repairs missed events. Revisions order *our observations*, not Codex work.
Request bodies remain in Decisions.pending and are never journaled here.
"""

from __future__ import annotations

import asyncio
import time
from collections import defaultdict, deque

from samaya.codex.connection import Connection
from samaya.codex.title_generation import is_title_thread
from samaya.decisions.service import Decisions
from samaya.sessions.models import normalize
from samaya.sessions.queries import SessionQueries
from samaya.signals import ChangeSignal
from samaya.store import Store

from .ordering import TurnOrdering
from .projection import Projection

OBSERVATION_TIMES = (
    "confirmedAt",
    "progressAt",
    "eventAt",
    "lastActivityAt",
    "lastActivityId",
)


def merge_record_fields(record: dict, fields: dict) -> dict:
    merged = {**record, **fields}
    for key in ("thread", "turn"):
        if isinstance(record.get(key), dict) and isinstance(fields.get(key), dict):
            merged[key] = {**record[key], **fields[key]}
    return merged


class CompactPatches:
    """Keep the current projection and the bounded wire deltas for browsers."""

    def __init__(self):
        self.records: dict[str, dict] = {}
        self.times_due: dict[str, dict] = {}
        self.changes: list | None = None
        self.sent_times_at = 0.0
        self.generation: str | None = None
        self.patches: deque[dict] = deque(maxlen=64)

    def append(self, snapshot: dict, now: float) -> None:
        generation = snapshot["generation"]
        if self.generation != generation:
            self.generation = generation
            self.records.clear()
            self.times_due.clear()
            self.changes = None
            self.patches.clear()
        records, fields = [], {}
        for record in snapshot["records"]:
            tid = record["thread"]["id"]
            previous = self.records.get(tid)
            self.records[tid] = record
            if (
                previous is None
                or previous.keys() - record.keys() - set(OBSERVATION_TIMES)
                or previous["thread"].keys() - record["thread"].keys()
                or (previous.get("turn") is None) != (record.get("turn") is None)
                or (
                    isinstance(previous.get("turn"), dict)
                    and isinstance(record.get("turn"), dict)
                    and previous["turn"].keys() - record["turn"].keys()
                )
            ):
                records.append(record)
                self.times_due.pop(tid, None)
                continue
            update = {
                key: value
                for key, value in record.items()
                if key not in OBSERVATION_TIMES
                and (key not in previous or value != previous[key])
            }
            for key in ("thread", "turn"):
                if isinstance(previous.get(key), dict) and isinstance(
                    update.get(key), dict
                ):
                    update[key] = {
                        k: v
                        for k, v in update[key].items()
                        if k not in previous[key] or v != previous[key][k]
                    }
            times = {
                key: record.get(key)
                for key in OBSERVATION_TIMES
                if record.get(key) != previous.get(key)
            }
            if update:
                fields[tid] = {**self.times_due.pop(tid, {}), **times, **update}
            elif times:
                self.times_due.setdefault(tid, {}).update(times)
        for tid in snapshot["removed"]:
            self.records.pop(tid, None)
            self.times_due.pop(tid, None)
        patch = {**snapshot, "records": records}
        if fields:
            patch["recordFields"] = fields
        if self.changes == patch["changes"]:
            del patch["changes"]
        else:
            self.changes = patch["changes"]
        if now - self.sent_times_at >= 1:
            patch["recordTimes"], self.times_due = self.times_due, {}
            self.sent_times_at = now
        self.patches.append(patch)

    def after(self, revision: int) -> dict | None:
        patches = [p for p in self.patches if p["revision"] > revision]
        if not patches:
            return None
        records: dict[str, dict] = {}
        fields: dict[str, dict] = {}
        times: dict[str, dict] = {}
        removed: set[str] = set()
        changes = {}
        for patch in patches:
            for record in patch["records"]:
                tid = record["thread"]["id"]
                records[tid] = record
                fields.pop(tid, None)
                times.pop(tid, None)
                removed.discard(tid)
            for tid, update in patch.get("recordFields", {}).items():
                if tid in records:
                    records[tid] = merge_record_fields(records[tid], update)
                else:
                    fields[tid] = merge_record_fields(fields.get(tid, {}), update)
                if tid in times:
                    times[tid] = {
                        k: v for k, v in times[tid].items() if k not in update
                    }
            for tid, update in patch.get("recordTimes", {}).items():
                if tid in records:
                    records[tid] = {**records[tid], **update}
                else:
                    times.setdefault(tid, {}).update(update)
            for tid in patch["removed"]:
                records.pop(tid, None)
                fields.pop(tid, None)
                times.pop(tid, None)
                removed.add(tid)
            if "changes" in patch:
                changes = {"changes": patch["changes"]}
        return {
            **patches[-1],
            **changes,
            "baseRevision": patches[0]["revision"] - 1,
            "records": list(records.values()),
            "recordFields": fields,
            "recordTimes": times,
            "removed": sorted(removed),
        }


class Monitor:
    def __init__(
        self,
        connection: Connection,
        queries: SessionQueries,
        decisions: Decisions,
        store: Store,
        changed: ChangeSignal,
    ):
        self.connection, self.queries, self.decisions, self.store, self.changed = (
            connection,
            queries,
            decisions,
            store,
            changed,
        )
        self.revision = 0
        self.catalog_at = 0.0
        self.catalog_error: str | None = None
        self.initialized = False
        self.loaded: set[str] = set()
        self.tasks: list[asyncio.Task] = []
        self.generation = 0
        self.patches: deque[dict] = deque(maxlen=64)
        self.compact_patches = CompactPatches()
        self.semaphore = asyncio.Semaphore(4)
        self.read_locks = defaultdict(asyncio.Lock)
        self.wake = asyncio.Event()

        self.projection = Projection()
        self.activities = store.activities()
        self.ordering = TurnOrdering(store)
        self.stopping = False

    def event(self, event: dict) -> None:
        if event.get("method") == "turn/started":
            self.ordering.seed(self.projection.records.values())
        ordered = self.ordering.event(event)
        if ordered:
            self.projection.dirty.add(ordered)
        self.projection.event(
            event,
            connection_state=self.connection.state,
            connection_id=self.connection.connection_id,
            pending=self.decisions.pending,
        )
        if self.projection.refresh_queue:
            self.wake.set()

    def activity(self, tid: str, seq: int):
        self.activities[tid] = {"lastActivityId": seq, "lastActivityAt": time.time()}
        # Reuse the bounded patch cadence without scheduling a native read per delta.
        self.projection.dirty.add(tid)

    def turn_summary(self, tid: str, turn_id: str) -> dict:
        return self.projection.turn_summary(tid, turn_id)

    def is_thread_removed(self, tid: str) -> bool:
        return (
            tid in self.projection.deleted
            or tid in self.projection.archived
            or tid in self.queries.guardian_threads
        )

    def discard_guardian_thread(self, tid: str) -> None:
        self.loaded.discard(tid)
        self.projection.dirty.discard(tid)
        self.projection.refresh_queue.discard(tid)
        if self.projection.records.pop(tid, None) is not None:
            self.projection.removed.add(tid)

    def visible_requests(self) -> dict[str, dict]:
        return {
            key: request
            for key, request in self.decisions.pending.items()
            if request.get("params", {}).get("threadId")
            not in self.queries.guardian_threads
        }

    def request_name_refresh(self, tid: str) -> None:
        if not self.is_thread_removed(tid):
            self.projection.touch(tid)
            self.projection.refresh_queue.add(tid)
            self.wake.set()

    def prioritize_unconfirmed(self, tid: str) -> None:
        record = self.projection.records.get(tid)
        lock = self.read_locks.get(tid)
        if record and not record.get("confirmedAt") and not (lock and lock.locked()):
            self.projection.refresh_queue.add(tid)
            self.wake.set()

    def start(self):
        self.tasks = [
            asyncio.create_task(self.poll()),
            asyncio.create_task(self.flush()),
            asyncio.create_task(self.refresh_events()),
        ]

    async def close(self):
        self.stopping = True
        self.wake.set()
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    def snapshot(self, records=None):
        self.ordering.seed(self.projection.records.values())
        return {
            "records": [
                {
                    **self.projection.summary_record(r),
                    **self.activities.get(r["thread"]["id"], {}),
                    "orderAt": self.ordering.values.get(r["thread"]["id"], 0),
                }
                for r in (
                    self.projection.records.values() if records is None else records
                )
                if r["thread"]["id"] not in self.queries.guardian_threads
            ],
            "revision": self.revision,
            "generation": self.connection.connection_id,
            "cursor": self.store.cursor(),
            "connection": self.connection.state,
            "initialized": self.initialized,
            "catalogAt": self.catalog_at,
            "catalogError": self.catalog_error,
            "pendingRequests": list(self.visible_requests().values()),
            "changes": [
                change
                for change in self.projection.changes
                if change["threadId"] not in self.queries.guardian_threads
            ],
            "requestCoverage": "live-connection-only",
        }

    async def bootstrap(self, tid: str) -> dict | None:
        if tid in self.queries.guardian_threads:
            return None
        opened = await self.queries.latest_for_open(tid)
        thread = opened["thread"]
        if self.queries.observe_guardian_thread(thread):
            self.discard_guardian_thread(tid)
            return None
        if (
            self.is_thread_removed(tid)
            or thread.get("archived")
            or is_title_thread(thread)
        ):
            return None

        def belongs_to_thread(target: str | None) -> bool:
            seen = set()
            while target and target not in seen:
                if target == tid:
                    return True
                seen.add(target)
                target = (
                    self.projection.records.get(target, {})
                    .get("thread", {})
                    .get("parentThreadId")
                )
            return False

        observed = self.projection.records.get(tid, {})
        turn = (thread.get("turns") or [None])[-1]
        record = {
            "thread": thread,
            "turn": {**turn, "items": []} if turn else None,
            "confirmedAt": time.time(),
            "progressAt": observed.get("progressAt") or (turn or {}).get("startedAt"),
            "terminals": [],
            "requestsUnknown": observed.get("requestsUnknown", 0),
            "error": None,
        }
        return {
            "record": self.projection.summary_record(record),
            "pendingRequests": [
                request
                for request in self.visible_requests().values()
                if belongs_to_thread(request.get("params", {}).get("threadId"))
            ],
            "generation": opened["generation"],
            "connection": self.connection.state,
        }

    async def loaded_ids(self) -> set[str]:
        loaded, cursor = set(), None
        while True:
            page = await self.connection.rpc("thread/loaded/list", {"cursor": cursor})
            loaded.update(page["data"])
            cursor = page.get("nextCursor")
            if not cursor:
                return loaded

    async def catalog(self):
        found, cursor = {}, None
        while True:
            page = await self.queries.visible_threads(cursor=cursor)
            found.update((t["id"], t) for t in page["data"])
            cursor = page.get("nextCursor")
            if not cursor:
                break
        loaded = {
            tid for tid in await self.loaded_ids() if not self.is_thread_removed(tid)
        }
        found = {
            tid: thread
            for tid, thread in found.items()
            if not self.is_thread_removed(tid)
        }
        self.loaded = loaded
        for tid, thread in found.items():
            if tid not in self.projection.records:
                self.projection.records[tid] = {
                    "thread": thread,
                    "turn": None,
                    "confirmedAt": None,
                    "progressAt": None,
                    "terminals": [],
                    "error": "正在核对当前状态",
                }
                self.projection.touch(tid)
            elif any(
                thread.get(key) != self.projection.records[tid]["thread"].get(key)
                for key in ("updatedAt", "recencyAt")
            ):
                self.projection.touch(tid)
        for tid in set(self.projection.records) - set(found) - loaded:
            del self.projection.records[tid]
            self.projection.removed.add(tid)
        self.catalog_at = time.time()
        self.catalog_error = None
        self.initialized = True
        return set(found) | loaded

    async def refresh(self, tid: str):
        async with self.read_locks[tid], self.semaphore:
            if self.is_thread_removed(tid):
                return
            generation, version = (
                self.connection.generation,
                self.projection.versions.get(tid, 0),
            )
            try:
                # Only subscribe to already loaded sessions; monitoring never loads history into execution.
                thread = (
                    await self.connection.rpc(
                        "thread/read", {"threadId": tid, "includeTurns": False}
                    )
                )["thread"]
                if self.queries.observe_guardian_thread(thread):
                    self.discard_guardian_thread(tid)
                    return
                # The daemon lists in-memory helpers among loaded IDs.
                if is_title_thread(thread):
                    return
                thread = self.queries.with_settings(normalize(thread))
                page = await self.queries.turns(tid, limit=1)
                if self.is_thread_removed(tid):
                    return
                if page.get("historyAvailable") is False:
                    thread.update(
                        historyAvailable=False,
                        historyNotice=page["historyNotice"],
                    )
                    if (
                        generation != self.connection.generation
                        or version != self.projection.versions.get(tid, 0)
                    ):
                        return
                    previous = self.projection.records.get(tid, {})
                    self.projection.records[tid] = {
                        **previous,
                        "thread": thread,
                        "turn": previous.get("turn"),
                        "terminals": previous.get("terminals", []),
                        "confirmedAt": time.time(),
                        "progressAt": previous.get("progressAt"),
                        "historyAvailable": False,
                        "historyNotice": thread["historyNotice"],
                        "error": None,
                    }
                    self.projection.dirty.add(tid)
                    return
                if tid in self.loaded:
                    await self.queries.join(tid)
                if self.is_thread_removed(tid):
                    return
                if tid not in self.projection.records:
                    self.projection.records[tid] = {
                        "thread": thread,
                        "turn": None,
                        "terminals": [],
                        "confirmedAt": None,
                        "progressAt": None,
                        "error": "正在核对历史",
                    }
                turn = self.projection.compact(next(iter(page.get("data", [])), None))
                item_times = []
                if turn:
                    items = await self.queries.items(tid, turn["id"], limit=12)
                    item_times = [
                        entry[key] / 1000
                        for entry in items["data"]
                        for key in ("startedAtMs", "completedAtMs")
                        if isinstance(entry.get(key), (int, float))
                    ]
                    turn = self.projection.compact(
                        {
                            **turn,
                            "items": [
                                entry["item"] for entry in reversed(items["data"])
                            ],
                        }
                    )
                terminals = (
                    (await self.queries.terminals(tid))["data"]
                    if tid in self.loaded
                    else []
                )
                if (
                    generation != self.connection.generation
                    or version != self.projection.versions.get(tid, 0)
                    or self.is_thread_removed(tid)
                ):
                    return
                previous = self.projection.records.get(tid, {})
                changed = previous.get("turn") != turn
                native_times = item_times + (
                    [
                        t
                        for t in (turn.get("startedAt"), turn.get("completedAt"))
                        if isinstance(t, (int, float))
                    ]
                    if turn
                    else []
                )
                progress_at = (
                    max(native_times) if native_times else previous.get("progressAt")
                )
                if (
                    changed
                    and previous.get("confirmedAt")
                    and turn
                    and turn["status"] == "inProgress"
                ):
                    progress_at = time.time()
                if (
                    turn
                    and turn.get("status") in ("completed", "interrupted", "failed")
                    and (previous.get("turn") or {}).get("status") == "inProgress"
                ):
                    change_id = f"{self.connection.connection_id}:{tid}:{turn['id']}"
                    if not any(c["id"] == change_id for c in self.projection.changes):
                        self.projection.changes.append(
                            {
                                "id": change_id,
                                "threadId": tid,
                                "at": time.time(),
                                "kind": turn["status"],
                            }
                        )
                self.projection.records[tid] = {
                    "thread": thread,
                    "turn": turn,
                    "terminals": terminals,
                    "confirmedAt": time.time(),
                    "progressAt": progress_at,
                    "plan": self.turn_summary(tid, turn["id"]).get("plan")
                    if turn
                    else None,
                    "error": None,
                    "requestsUnknown": previous.get("requestsUnknown", 0)
                    if thread.get("status", {}).get("activeFlags")
                    else 0,
                }
                self.projection.dirty.add(tid)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - isolate individual protocol/transport failures
                if tid in self.projection.records:
                    self.projection.records[tid] = {
                        **self.projection.records[tid],
                        "error": f"状态核对失败（{type(exc).__name__}）；保留最后确认结果",
                    }
                    self.projection.dirty.add(tid)

    async def poll(self):
        while not self.stopping:
            try:
                if self.connection.state == "connected":
                    reset = self.generation != self.connection.generation
                    if reset:
                        self.generation = self.connection.generation
                    if reset or time.time() - self.catalog_at >= 30:
                        ids = await self.catalog()
                        targets = ids
                    else:
                        self.loaded = {
                            tid
                            for tid in await self.loaded_ids()
                            if not self.is_thread_removed(tid)
                        }
                        targets = self.loaded | {
                            tid
                            for tid in self.projection.dirty
                            if tid in self.projection.records
                        }
                    # Do not put the whole catalog ahead of urgent event reconciliation.
                    ordered = list(targets)
                    for index in range(0, len(ordered), 4):
                        await asyncio.gather(
                            *(self.refresh(tid) for tid in ordered[index : index + 4])
                        )
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - isolate individual protocol/transport failures
                self.catalog_error = f"无法完成全局核对（{type(exc).__name__}）"
            await asyncio.sleep(5)

    async def refresh_events(self):
        while not self.stopping:
            await self.wake.wait()
            if self.stopping:
                return
            self.wake.clear()
            targets, self.projection.refresh_queue = (
                self.projection.refresh_queue,
                set(),
            )
            if self.connection.state != "connected":
                continue
            for tid in targets:
                await self.refresh(tid)

    async def flush(self):
        previous = None
        while not self.stopping:
            await asyncio.sleep(0.25)
            for tid in self.queries.guardian_threads & self.projection.records.keys():
                self.discard_guardian_thread(tid)
            now = time.monotonic()
            pending = self.visible_requests()
            state = (
                self.connection.state,
                self.catalog_error,
                self.initialized,
                tuple((k, p.get("responseState")) for k, p in pending.items()),
            )
            if (
                not self.projection.dirty
                and not self.projection.removed
                and state == previous
                and not (
                    self.compact_patches.times_due
                    and now - self.compact_patches.sent_times_at >= 1
                )
            ):
                continue
            previous = state
            self.revision += 1
            snapshot = self.snapshot(
                self.projection.records[t]
                for t in self.projection.dirty
                if t in self.projection.records
            )
            # Request bodies/URLs stay memory-only. Browsers refetch these on a key change.
            snapshot.pop("pendingRequests")
            snapshot["requestKeys"] = list(pending)
            snapshot["requestStates"] = [
                f"{k}:{p.get('responseState', '')}" for k, p in pending.items()
            ]
            snapshot["removed"] = list(self.projection.removed)
            self.projection.dirty.clear()
            self.projection.removed.clear()
            self.patches.append(snapshot)
            self.compact_patches.append(snapshot, now)
            self.changed.notify()
