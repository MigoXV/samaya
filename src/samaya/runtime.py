"""Composition and lifecycle only; business operations belong to their services."""

import asyncio
import logging

from samaya.codex.connection import Connection
from samaya.codex.title_generation import is_title_thread
from samaya.composer.catalog import InputCatalog
from samaya.composer.commands import CommandService
from samaya.config import Settings
from samaya.decisions import mcp
from samaya.decisions.async_questions import AsyncQuestions
from samaya.decisions.service import Decisions
from samaya.input_timing import elapsed_ms, is_user_message_start, wall_ms
from samaya.monitoring.activity import activity_thread
from samaya.monitoring.service import Monitor
from samaya.operations import Operations
from samaya.sessions.actions import SessionActions
from samaya.sessions.queries import SessionQueries
from samaya.sessions.titles import SessionTitles
from samaya.signals import ChangeSignal
from samaya.store import Store

logger = logging.getLogger(__name__)


class Runtime:
    def __init__(self, config: Settings, store: Store):
        self.maintenance: asyncio.Task | None = None
        self.store = store
        self.changed = ChangeSignal()
        self.connection = Connection(
            config, self.receive, self.restore, self.disconnected
        )
        self.decisions = Decisions(self.connection, self.publish)
        self.sessions = SessionQueries(self.connection, store, self.decisions)
        self.async_questions = AsyncQuestions(self.sessions, store)
        self.catalog = InputCatalog(config, self.connection, self.sessions)
        self.operations = Operations(store, self.dispatch, self.publish)
        self.monitor = Monitor(
            self.connection, self.sessions, self.decisions, store, self.changed
        )
        self.hidden_title_threads: dict[str, None] = {}
        self.titles = SessionTitles(
            config.socket,
            store,
            lambda tid: self.operations.locks[tid],
            self.monitor.is_thread_removed,
            self.monitor.request_name_refresh,
            self.hide_title_thread,
        )
        self.actions = SessionActions(
            config, self.connection, store, self.sessions, self.titles
        )
        self.actions.catalog = self.catalog
        self.commands = CommandService(self.catalog, self.actions)

    async def start(self) -> None:
        await self.connection.start()
        self.monitor.start()
        self.titles.start()
        self.maintenance = asyncio.create_task(self.compact_replay())

    async def compact_replay(self) -> None:
        while await asyncio.to_thread(self.store.compact_catalog_events):
            await asyncio.sleep(0.1)

    async def close(self) -> None:
        if self.maintenance:
            self.maintenance.cancel()
            await asyncio.gather(self.maintenance, return_exceptions=True)
        await self.titles.close()
        await self.monitor.close()
        await self.async_questions.close()
        await self.connection.close()
        await self.operations.close()

    def status(self) -> dict:
        return {**self.connection.status(), "cursor": self.store.cursor()}

    async def restore(self) -> None:
        await self.sessions.restore()

    def disconnected(self) -> None:
        # Capture unknown pending counts before discarding connection-scoped prompts.
        self.monitor.event({"method": "samaya/connection", "params": self.status()})
        self.decisions.disconnect()
        self.async_questions.disconnect()

    def hide_title_thread(self, tid: str) -> None:
        self.hidden_title_threads[tid] = None
        if len(self.hidden_title_threads) > 256:
            del self.hidden_title_threads[next(iter(self.hidden_title_threads))]

    async def receive(self, event: dict | list[dict]) -> None:
        if isinstance(event, list):
            # Only streamed text, plans and command output use this transport.
            # None changes approvals, question state or turn ordering.
            entries = []
            for delta in event:
                tid = activity_thread(delta)
                if (
                    tid in self.hidden_title_threads
                    or tid in self.sessions.guardian_threads
                ):
                    continue
                self.monitor.event(delta)
                entries.append((delta, tid))
            if entries:
                _, latest = self.store.append_events(entries)
                for tid, seq in latest.items():
                    self.monitor.activity(tid, seq)
                self.changed.notify()
            return
        bridge_at = event.pop("_samayaBridgeAtMs", None)
        dequeued_at = event.pop("_samayaDequeuedAtMs", None)
        received_at = wall_ms() if is_user_message_start(event) else None
        method, params = event.get("method"), event.get("params", {})
        thread = params.get("thread") or {}
        tid = params.get("threadId") or thread.get("id")
        if tid and is_title_thread(thread):
            self.hide_title_thread(tid)
        if tid in self.hidden_title_threads:
            return
        if thread:
            self.sessions.observe_guardian_thread(thread)
        if tid in self.sessions.guardian_threads:
            self.monitor.discard_guardian_thread(tid)
            self.decisions.observe(event)
            return
        if tid and (
            method in ("thread/archived", "thread/deleted")
            or (method == "thread/name/updated" and params.get("threadName"))
        ):
            self.titles.supersede(tid)
        self.sessions.observe_settings(event)
        if event.get("method") == "skills/changed":
            self.catalog.invalidate("skills")
        elif event.get("method") == "app/list/updated":
            self.catalog.observe_apps(event.get("params", {}))
        self.decisions.observe(event)
        question_changed = self.async_questions.observe(method, params)
        if event.get("method") == "samaya/connection":
            event = {**event, "params": self.status()}
        await self.publish(
            event, bridge_at=bridge_at, dequeued_at=dequeued_at, received_at=received_at
        )
        if method in ("item/started", "item/completed"):
            await self.operations.observe_input(params)
        if question_changed:
            await self.notify_questions(tid)

    async def notify_questions(self, tid: str) -> None:
        await self.publish(
            {"method": "samaya/asyncQuestionsChanged", "params": {"threadId": tid}}
        )

    async def dispatch(self, action: str, body: dict) -> dict:
        if action == "command":
            return await self.commands.execute(body)
        if action == "respond":
            return await self.decisions.respond(body)
        if action == "send" and "asyncQuestionReply" in body:
            tid = body["threadId"]
            text = await self.async_questions.prepare_reply(
                tid, body["asyncQuestionReply"], body["clientUserMessageId"]
            )
            await self.notify_questions(tid)
            body = {**body, "text": text, "reconcileLatest": True}
        return await self.actions.execute(action, body)

    async def publish(
        self,
        event: dict,
        *,
        bridge_at: float | None = None,
        dequeued_at: float | None = None,
        received_at: float | None = None,
    ) -> None:
        self.monitor.event(event)
        active_thread = activity_thread(event)
        if event.get("method") == "turn/diff/updated":
            # Large disposable diff observations are read on demand, not retained
            # in the durable journal or broadcast to every global monitor.
            event = {
                "method": "samaya/turnSummaryChanged",
                "params": {k: event["params"][k] for k in ("threadId", "turnId")},
            }
        if event.get("method") == mcp.METHOD:
            # Live prompts can contain authorization URLs and private defaults.
            # Browsers obtain them from the in-memory snapshot, never the journal.
            event = {
                "method": "samaya/requestChanged",
                "params": {"threadId": event.get("params", {}).get("threadId")},
            }
        journal_at = wall_ms() if received_at is not None else None
        seq = self.store.event(event, activity_thread=active_thread)
        if active_thread:
            self.monitor.activity(active_thread, seq)
        self.changed.notify()
        if received_at is not None:
            params = event["params"]
            logger.info(
                "input event seq=%s thread=%s turn=%s item=%s "
                "native_emit_ms=%s native_to_bridge_ms=%s bridge_to_receive_ms=%s "
                "receive_to_journal_ms=%s bridge_to_dequeue_ms=%s "
                "dequeue_to_receive_ms=%s journal_write_ms=%s",
                seq,
                params.get("threadId"),
                params.get("turnId"),
                params["item"].get("id"),
                elapsed_ms(params.get("startedAtMs"), event.get("emittedAtMs")),
                elapsed_ms(event.get("emittedAtMs"), bridge_at),
                elapsed_ms(bridge_at, received_at),
                elapsed_ms(received_at, wall_ms()),
                elapsed_ms(bridge_at, dequeued_at),
                elapsed_ms(dequeued_at, received_at),
                elapsed_ms(journal_at, wall_ms()),
            )
