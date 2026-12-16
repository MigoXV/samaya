"""Open async questions projected from Codex history and native item events."""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from samaya.cache import ReadCache

if TYPE_CHECKING:
    from samaya.sessions.queries import SessionQueries
    from samaya.store import Store

QUESTION_TTL_MS = 24 * 3600 * 1000


def now_ms() -> int:
    return int(time.time() * 1000)


TOOL = "request_user_input_async"
REPLY_TAG = "send_user_message_question_reply"
REPLIES = re.compile(
    rf"^<{REPLY_TAG}>\s*(.*?)\s*</{REPLY_TAG}>[ \t]*(?=\r?$|\n)",
    re.MULTILINE | re.DOTALL,
)
FENCES = re.compile(r"^ {0,3}(`{3,}|~{3,})[^\n]*$", re.MULTILINE)


def question_id(item_id: str, index: int) -> str:
    return json.dumps([TOOL, item_id, index], ensure_ascii=False, separators=(",", ":"))


def native_question_id(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        parts = json.loads(value)
    except (ValueError, RecursionError):
        return None
    if (
        isinstance(parts, list)
        and len(parts) == 3
        and parts[0] == TOOL
        and isinstance(parts[1], str)
        and parts[1]
        and type(parts[2]) is int
        and parts[2] >= 0
    ):
        return question_id(parts[1], parts[2])
    return None


def answered_questions(text: str) -> set[str]:
    if f"<{REPLY_TAG}>" not in text:
        return set()
    ids: set[str] = set()
    matches = iter(FENCES.finditer(text))
    next_fence = next(matches, None)
    fence = ""
    for match in REPLIES.finditer(text):
        while next_fence and next_fence.start() < match.start():
            marker = next_fence[1]
            if not fence:
                fence = marker
            elif marker[0] == fence[0] and len(marker) >= len(fence):
                fence = ""
            next_fence = next(matches, None)
        if fence:
            continue
        try:
            replies = json.loads(match[1])
        except (ValueError, RecursionError):
            continue
        if not isinstance(replies, list) or not all(
            isinstance(reply, dict)
            and isinstance(reply.get("question"), str)
            and isinstance(reply.get("answer"), str)
            and (
                "questionItemId" not in reply
                or isinstance(reply["questionItemId"], str)
            )
            for reply in replies
        ):
            continue
        ids.update(
            identity
            for reply in replies
            if (identity := native_question_id(reply.get("questionItemId")))
        )
    return ids


@dataclass
class QuestionQueue:
    questions: dict[str, dict] = field(default_factory=dict)
    answered: set[str] = field(default_factory=set)
    ready: bool = False

    def observe(self, turn_id: str, item: dict, at: int | None = None) -> bool:
        if item.get("type") == "userMessage":
            text = item.get("text")
            if not isinstance(text, str) or not text:
                text = "\n".join(
                    part["text"]
                    for part in item.get("content") or []
                    if isinstance(part, dict)
                    and part.get("type") == "text"
                    and isinstance(part.get("text"), str)
                )
            answers = answered_questions(text) - self.answered
            self.answered.update(answers)
            return any(identity in self.questions for identity in answers)
        item_id, questions = item.get("id"), item.get("questions")
        if (
            item.get("type") != "agentMessage"
            or not isinstance(item_id, str)
            or not isinstance(questions, list)
        ):
            return False
        changed = False
        for index, question in enumerate(questions):
            title = question.get("title") if isinstance(question, dict) else None
            if not isinstance(title, str) or not title.strip():
                continue
            identity = question_id(item_id, index)
            options = question.get("options")
            created = item.get("startedAtMs") or at or item.get("completedAtMs")
            expiry = (
                int(created) + QUESTION_TTL_MS
                if created
                else self.questions.get(identity, {}).get(
                    "expiresAtMs", now_ms() + QUESTION_TTL_MS
                )
            )
            entry = {
                "expiresAtMs": expiry,
                "questionItemId": identity,
                "sourceItemId": item_id,
                "turnId": turn_id,
                "title": title,
                "options": list(
                    dict.fromkeys(
                        option
                        for option in options
                        if isinstance(option, str) and option.strip()
                    )
                )
                if isinstance(options, list)
                else [],
            }
            if identity not in self.answered and self.questions.get(identity) != entry:
                changed = True
            self.questions[identity] = entry
        return changed


class AsyncQuestions:
    def __init__(self, sessions: SessionQueries, store: Store):
        self.sessions, self.store = sessions, store
        self.queues: OrderedDict[str, QuestionQueue] = OrderedDict()
        self.loads = ReadCache(ttl=0)

    def disconnect(self) -> None:
        self.queues.clear()
        self.loads.invalidate()

    async def close(self) -> None:
        tasks = list(self.loads.pending.values())
        self.disconnect()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def observe(self, method: str, params: dict) -> bool:
        tid = params.get("threadId")
        if method in ("thread/archived", "thread/deleted"):
            return self.queues.pop(tid, None) is not None
        if not tid or method not in ("item/started", "item/completed"):
            return False
        # Started user messages are authoritative inputs too. Only completed
        # agent items carry the final, structured question data.
        item = params.get("item") or {}
        if item.get("type") != "userMessage" and not (
            method == "item/completed" and item.get("questions")
        ):
            return False
        queue = self.queues.get(tid)
        if queue is not None:
            return queue.observe(
                params.get("turnId") or "",
                item,
                params.get("startedAtMs") or params.get("completedAtMs"),
            )
        # An open browser can outlive its cached queue. Notify it to recover
        # history when an async item arrives for an uncached thread.
        latest = QuestionQueue()
        return latest.observe(
            params.get("turnId") or "",
            item,
            params.get("startedAtMs") or params.get("completedAtMs"),
        ) or bool(latest.answered)

    async def _queue(self, tid: str) -> QuestionQueue:
        connection = self.sessions.connection
        connection.connected()
        generation = connection.connection_id
        queue = self.queues.setdefault(tid, QuestionQueue())
        self.queues.move_to_end(tid)
        if queue.ready:
            return queue

        async def restore() -> None:
            await self.sessions.join(tid)
            # The native API pages turns newest first. Retain only questions and
            # answer IDs while loading, then merge events received during recovery.
            known = QuestionQueue()
            pages = []
            cutoff = now_ms() - QUESTION_TTL_MS
            pending = {
                key
                for key, state in self.store.question_reply_states(tid).items()
                if state in ("sending", "uncertain")
            }

            # Never age out an unresolved send, even after a service restart.
            async def collect(turn):
                if turn.get("items"):
                    yield [{"item": item} for item in turn["items"]]
                    return
                async for entries in self.sessions.item_pages(tid, turn["id"]):
                    yield reversed(entries)

            seen = {None}
            cursor = None
            while True:
                page = await self.sessions.turns(tid, cursor, items_view="notLoaded")
                if page.get("historyAvailable") is False:
                    raise ConnectionError("待答问题历史暂时不可用")
                reached_cutoff = False
                for turn in page["data"]:
                    end = (turn.get("completedAt") or 0) * 1000
                    if end and end <= cutoff and not pending:
                        reached_cutoff = True
                        continue
                    fallback = end or (turn.get("startedAt") or 0) * 1000
                    async for entries in collect(turn):
                        part = QuestionQueue()
                        for entry in entries:
                            item = entry["item"]
                            if (
                                item.get("questions")
                                or item.get("type") == "userMessage"
                            ):
                                part.observe(
                                    turn["id"],
                                    item,
                                    entry.get("startedAtMs")
                                    or entry.get("completedAtMs")
                                    or item.get("completedAtMs")
                                    or fallback,
                                )
                        if part.questions:
                            pages.append(part.questions)
                            pending.difference_update(part.questions)
                        known.answered.update(part.answered)
                if reached_cutoff and not pending:
                    break
                cursor = page.get("nextCursor")
                if not cursor:
                    break
                if cursor in seen:
                    raise ConnectionError("待答问题历史游标未推进")
                seen.add(cursor)
            if (
                connection.connection_id != generation
                or self.queues.get(tid) is not queue
            ):
                raise ConnectionError("会话连接已变化，请重新核对待答问题")
            for page_questions in reversed(pages):
                known.questions.update(page_questions)
            known.questions.update(queue.questions)
            queue.questions = known.questions
            queue.answered.update(known.answered)
            queue.ready = True
            while len(self.queues) > self.loads.limit:
                victim = next(
                    (
                        key
                        for key, value in self.queues.items()
                        if key != tid and value.ready
                    ),
                    None,
                )
                if victim is None:
                    break
                del self.queues[victim]

        try:
            await self.loads.get((generation, tid), restore)
        except Exception:
            if self.queues.get(tid) is queue:
                self.queues.pop(tid)
            raise
        return queue

    async def snapshot(self, tid: str) -> dict:
        queue = await self._queue(tid)
        operations = self.store.question_reply_states(tid)
        hidden = queue.answered | self.store.skipped_questions(tid)
        # A successful start/steer already owns this answer. The native
        # userMessage can arrive much later and still reconciles independently.
        hidden.update(key for key, state in operations.items() if state == "sent")
        now = now_ms()
        return {
            "data": [
                {**entry, "state": operations.get(identity, "open")}
                for identity, entry in queue.questions.items()
                if identity not in hidden
                and (
                    entry["expiresAtMs"] > now
                    or operations.get(identity) in ("sending", "uncertain")
                )
            ]
        }

    async def skip_all(self, tid: str, identities: list[str]) -> list[str]:
        # Intersect a client snapshot with live, unanswered IDs. New questions,
        # in-flight claims and uncertain receipts must survive a concurrent click.
        requested = {native_question_id(value) for value in identities}
        queue = await self._queue(tid)
        protected = queue.answered | self.store.question_reply_states(tid).keys()
        protected.update(self.store.skipped_questions(tid))
        skipped = [
            key for key in queue.questions if key in requested and key not in protected
        ]
        self.store.skip_questions(tid, skipped)
        return skipped

    async def skip(self, tid: str, question_item_id: str) -> bool:
        identity = native_question_id(question_item_id)
        if not identity:
            raise ValueError("无效的异步提问编号")
        queue = await self._queue(tid)
        if identity not in queue.questions:
            raise ValueError("此问题不属于当前会话")
        if identity in queue.answered or identity in self.store.skipped_questions(tid):
            return False
        if self.store.question_reply_states(tid).get(identity) in ("sending", "sent"):
            raise ValueError("此问题的答复已提交")
        return self.store.skip_question(tid, identity)

    async def prepare_reply(self, tid: str, reply: dict, operation_id: str) -> str:
        queue = await self._queue(tid)
        identity = native_question_id(reply["questionItemId"])
        question = queue.questions.get(identity) if identity else None
        if question is None or identity in queue.answered:
            raise ValueError("此问题已回答或不属于当前会话")
        self.store.claim_question_reply(tid, identity, operation_id)
        answer = [
            {
                "questionItemId": identity,
                "question": question["title"],
                "answer": reply["answer"].strip(),
            }
        ]
        return (
            f"<{REPLY_TAG}>\n{json.dumps(answer, ensure_ascii=False)}\n</{REPLY_TAG}>"
        )
