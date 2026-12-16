"""Samaya metadata only: receipts, browser event replay and watched IDs.

Execution status remains authoritative in app-server, never in this database.
"""

from __future__ import annotations

import asyncio
import fcntl
import hashlib
import json
import os
import sqlite3
import time
from contextlib import closing
from pathlib import Path


class Store:
    def __init__(self, directory: Path):
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        directory.chmod(0o700)
        self._lock = (directory / "instance.lock").open("a+b")
        try:
            fcntl.flock(self._lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            self._lock.close()
            raise RuntimeError(
                "此 SAMAYA_DATA_DIR 已被另一实例使用；请仅运行一个 worker"
            ) from exc
        self.path = directory / "samaya.sqlite3"
        self.db = sqlite3.connect(self.path)
        os.chmod(directory / "samaya.sqlite3", 0o600)
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, fingerprint TEXT, state TEXT, result TEXT, created REAL);
        CREATE TABLE IF NOT EXISTS input_operations(
            operation_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, action TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS plan_executions(
            thread_id TEXT, turn_id TEXT, item_id TEXT, operation_id TEXT NOT NULL,
            PRIMARY KEY(thread_id, turn_id, item_id)
        );
        CREATE TABLE IF NOT EXISTS async_question_replies(
            thread_id TEXT NOT NULL, question_id TEXT NOT NULL, operation_id TEXT NOT NULL,
            PRIMARY KEY(thread_id, question_id)
        );
        CREATE TABLE IF NOT EXISTS skipped_async_questions(
            thread_id TEXT NOT NULL, question_id TEXT NOT NULL,
            PRIMARY KEY(thread_id, question_id)
        );
        CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT, created REAL);
        CREATE TABLE IF NOT EXISTS event_turns(
            id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, started INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS event_turn_scope ON event_turns(thread_id, turn_id, id);
        CREATE TABLE IF NOT EXISTS thread_order(thread_id TEXT PRIMARY KEY, ordered_at REAL);
        CREATE TABLE IF NOT EXISTS ordering_turns(thread_id TEXT, turn_id TEXT, PRIMARY KEY(thread_id,turn_id));
        CREATE TABLE IF NOT EXISTS thread_activity(thread_id TEXT PRIMARY KEY, event_id INTEGER, observed REAL);
        CREATE TABLE IF NOT EXISTS watched(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS pending_thread_titles(thread_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS token_usage(thread_id TEXT PRIMARY KEY, payload TEXT, observed REAL);
        CREATE TABLE IF NOT EXISTS instance_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)
        self.db.execute(
            "INSERT OR IGNORE INTO instance_settings VALUES ('event_turn_index_from', ?)",
            (str(self.cursor() + 1),),
        )
        self.event_turn_index_from = int(
            self.db.execute(
                "SELECT value FROM instance_settings WHERE key='event_turn_index_from'"
            ).fetchone()[0]
        )
        self.db.execute("UPDATE operations SET state='uncertain' WHERE state='pending'")
        self.db.commit()

    def browser_title(self) -> str:
        row = self.db.execute(
            "SELECT value FROM instance_settings WHERE key='browser_title'"
        ).fetchone()
        return row[0] if row else "Samaya"

    def set_browser_title(self, title: str) -> None:
        with self.db:
            self.db.execute(
                "INSERT INTO instance_settings VALUES ('browser_title', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (title,),
            )

    def reserve(
        self, key: str, body: dict, *, input_target: tuple[str, str] | None = None
    ) -> tuple[bool, dict]:
        fingerprint = hashlib.sha256(
            json.dumps(body, sort_keys=True).encode()
        ).hexdigest()
        row = self.db.execute(
            "SELECT fingerprint,state,result FROM operations WHERE id=?", (key,)
        ).fetchone()
        if row:
            if row[0] != fingerprint:
                raise ValueError("操作编号已用于不同请求")
            return False, {
                "operationId": key,
                "state": row[1],
                "result": json.loads(row[2]) if row[2] else None,
            }
        with self.db:
            self.db.execute(
                "INSERT INTO operations VALUES(?,?,?,?,?)",
                (key, fingerprint, "pending", None, time.time()),
            )
            if input_target:
                self.db.execute(
                    "INSERT INTO input_operations VALUES(?,?,?)", (key, *input_target)
                )
        return True, {}

    def finish(self, key: str, state: str, result: dict) -> dict:
        with self.db:
            updated = self.db.execute(
                "UPDATE operations SET state=?,result=? WHERE id=? "
                "AND (state!='succeeded' OR ?='succeeded')",
                (state, json.dumps(result), key, state),
            )
            if state in ("succeeded", "failed"):
                self.db.execute(
                    "DELETE FROM input_operations WHERE operation_id=?", (key,)
                )
        if not updated.rowcount and (previous := self.receipt(key)) is not None:
            return previous
        return {"operationId": key, "state": state, "result": result}

    def confirm_input(
        self, key: str, tid: str, turn_id: str, item_id: str
    ) -> dict | None:
        row = self.db.execute(
            "SELECT action FROM input_operations WHERE operation_id=? AND thread_id=?",
            (key, tid),
        ).fetchone()
        if row is None:
            return None
        return {
            **self.finish(
                key, "succeeded", {"turnId": turn_id, "userMessageId": item_id}
            ),
            "threadId": tid,
            "action": row[0],
        }

    def receipt(self, key: str) -> dict | None:
        row = self.db.execute(
            "SELECT state,result FROM operations WHERE id=?", (key,)
        ).fetchone()
        return (
            {
                "operationId": key,
                "state": row[0],
                "result": json.loads(row[1]) if row[1] else None,
            }
            if row
            else None
        )

    def plan_execution(self, identity: tuple[str, str, str]) -> str | None:
        row = self.db.execute(
            "SELECT o.state, o.result FROM plan_executions p "
            "JOIN operations o ON o.id=p.operation_id "
            "WHERE p.thread_id=? AND p.turn_id=? AND p.item_id=?",
            identity,
        ).fetchone()
        if not row or row[0] == "failed":
            return None
        if row[0] == "succeeded":
            return "executed" if json.loads(row[1] or "{}").get("turn") else "uncertain"
        return row[0]

    def track_plan_execution(self, identity: tuple[str, str, str], key: str) -> None:
        with self.db:
            self.db.execute(
                "INSERT OR REPLACE INTO plan_executions VALUES (?,?,?,?)",
                (*identity, key),
            )

    def question_reply_states(self, tid: str) -> dict[str, str]:
        return dict(
            self.db.execute(
                "SELECT q.question_id, CASE o.state WHEN 'pending' THEN 'sending' "
                "WHEN 'succeeded' THEN 'sent' ELSE 'uncertain' END "
                "FROM async_question_replies q JOIN operations o ON o.id=q.operation_id "
                "WHERE q.thread_id=? AND o.state!='failed'",
                (tid,),
            )
        )

    def claim_question_reply(self, tid: str, identity: str, operation_id: str) -> None:
        with self.db:
            if self.db.execute(
                "SELECT 1 FROM skipped_async_questions WHERE thread_id=? AND question_id=?",
                (tid, identity),
            ).fetchone():
                raise ValueError("此问题已跳过")
            changed = self.db.execute(
                "INSERT INTO async_question_replies VALUES (?,?,?) "
                "ON CONFLICT(thread_id,question_id) DO UPDATE SET operation_id=excluded.operation_id "
                "WHERE (SELECT state FROM operations WHERE id=async_question_replies.operation_id)='failed'",
                (tid, identity, operation_id),
            )
            if not changed.rowcount:
                raise ValueError("此问题已有答复正在核对")

    def skipped_questions(self, tid: str) -> set[str]:
        return {
            identity
            for (identity,) in self.db.execute(
                "SELECT question_id FROM skipped_async_questions WHERE thread_id=?",
                (tid,),
            )
        }

    def skip_questions(self, tid: str, identities: list[str]) -> None:
        with self.db:
            self.db.executemany(
                "INSERT OR IGNORE INTO skipped_async_questions VALUES (?,?)",
                [(tid, identity) for identity in identities],
            )

    def skip_question(self, tid: str, identity: str) -> bool:
        with self.db:
            return bool(
                self.db.execute(
                    "INSERT OR IGNORE INTO skipped_async_questions VALUES (?,?)",
                    (tid, identity),
                ).rowcount
            )

    def token_usage(self, thread_id: str) -> dict | None:
        row = self.db.execute(
            "SELECT payload,observed FROM token_usage WHERE thread_id=?", (thread_id,)
        ).fetchone()
        return {"usage": json.loads(row[0]), "observedAt": row[1]} if row else None

    def activities(self) -> dict[str, dict]:
        return {
            tid: {"lastActivityId": seq, "lastActivityAt": observed}
            for tid, seq, observed in self.db.execute(
                "SELECT thread_id,event_id,observed FROM thread_activity"
            )
        }

    def event(self, payload: dict, *, activity_thread: str | None = None) -> int:
        seq, _ = self.append_events([(payload, activity_thread)])
        return seq

    def append_events(
        self, entries: list[tuple[dict, str | None]]
    ) -> tuple[int, dict[str, int]]:
        """Journal in order, advancing activity and pruning just once per batch."""
        if not entries:
            raise ValueError("Empty event batch")
        latest: dict[str, int] = {}
        with self.db:
            for payload, tid in entries:
                seq = self._insert_event(payload)
                if tid:
                    latest[tid] = seq
            self.db.executemany(
                "INSERT OR REPLACE INTO thread_activity VALUES(?,?,?)",
                [(tid, last, time.time()) for tid, last in latest.items()],
            )
            self.db.execute("DELETE FROM events WHERE id < ?", (seq - 10000,))
            self.db.execute("DELETE FROM event_turns WHERE id < ?", (seq - 10000,))
        return seq, latest

    def _insert_event(self, payload: dict) -> int:
        if payload.get("method") == "app/list/updated":
            payload = {"method": "samaya/catalogChanged", "params": {}}
        if payload.get("method") == "thread/tokenUsage/updated":
            params = payload.get("params", {})
            if params.get("threadId") and isinstance(params.get("tokenUsage"), dict):
                self.db.execute(
                    "INSERT OR REPLACE INTO token_usage VALUES(?,?,?)",
                    (params["threadId"], json.dumps(params["tokenUsage"]), time.time()),
                )
        cursor = self.db.execute(
            "INSERT INTO events(payload,created) VALUES(?,?)",
            (json.dumps(payload), time.time()),
        )
        seq = cursor.lastrowid or 0
        params = payload.get("params") or {}
        thread_id = params.get("threadId")
        turn_id = params.get("turnId") or (params.get("turn") or {}).get("id")
        if thread_id and turn_id:
            self.db.execute(
                "INSERT INTO event_turns VALUES (?, ?, ?, ?)",
                (seq, thread_id, turn_id, payload.get("method") == "turn/started"),
            )
        return seq

    def events(self, after: int) -> list[dict]:
        return [
            {"id": row[0], "data": json.loads(row[1]), "created": row[2]}
            for row in self.db.execute(
                "SELECT id, CASE WHEN substr(payload,1,100) LIKE ? "
                'THEN \'{"method":"samaya/catalogChanged","params":{}}\' ELSE payload END, created '
                "FROM events WHERE id>? ORDER BY id LIMIT 500",
                ('%"method": "app/list/updated"%', after),
            )
        ]

    def event_floor(self) -> int:
        return self.db.execute("SELECT COALESCE(MIN(id),0) FROM events").fetchone()[0]

    async def first_turn_event(
        self, thread_id: str, turn_id: str, head: int
    ) -> int | None:
        first, started = self.db.execute(
            "SELECT min(id), max(started) FROM event_turns "
            "WHERE thread_id=? AND turn_id=? AND id<=?",
            (thread_id, turn_id, head),
        ).fetchone()
        if started or self.event_floor() >= self.event_turn_index_from:
            return first
        legacy = await asyncio.to_thread(
            self._legacy_turn_event, thread_id, turn_id, head
        )
        return legacy if legacy is not None else first

    def _legacy_turn_event(self, thread_id: str, turn_id: str, head: int) -> int | None:
        # Existing replay data can include large tool output. Keep the one-time
        # compatibility scan off the web loop and outside the indexed range.
        with closing(
            sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True)
        ) as db:
            row = db.execute(
                """
                SELECT id FROM events
                WHERE id <= ? AND instr(payload, ?) > 0
                  AND json_extract(payload, '$.params.threadId') = ?
                  AND coalesce(json_extract(payload, '$.params.turnId'),
                               json_extract(payload, '$.params.turn.id')) = ?
                ORDER BY id LIMIT 1
                """,
                (
                    min(head, self.event_turn_index_from - 1),
                    turn_id,
                    thread_id,
                    turn_id,
                ),
            ).fetchone()
        return row[0] if row else None

    def compact_catalog_events(self, limit: int = 20) -> bool:
        """Bounded upgrade of disposable replay data, preserving cursor identities."""
        with sqlite3.connect(self.path, timeout=5) as db:
            rows = db.execute(
                "SELECT id FROM events WHERE substr(payload,1,100) LIKE ? LIMIT ?",
                ('%"method": "app/list/updated"%', limit),
            ).fetchall()
            if rows:
                db.executemany(
                    "UPDATE events SET payload=? WHERE id=?",
                    [
                        ("{" + '"method":"samaya/catalogChanged","params":{}}', row[0])
                        for row in rows
                    ],
                )
        return bool(rows)

    def cursor(self) -> int:
        return self.db.execute("SELECT COALESCE(MAX(id),0) FROM events").fetchone()[0]

    def watch(self, thread_id: str) -> None:
        self.db.execute("INSERT OR IGNORE INTO watched VALUES(?)", (thread_id,))
        self.db.commit()

    def watched(self) -> list[str]:
        return [row[0] for row in self.db.execute("SELECT id FROM watched")]

    def allow_title(self, thread_id: str) -> None:
        with self.db:
            self.db.execute(
                "INSERT OR IGNORE INTO pending_thread_titles VALUES(?)", (thread_id,)
            )

    def claim_title(self, thread_id: str) -> bool:
        with self.db:
            return (
                self.db.execute(
                    "DELETE FROM pending_thread_titles WHERE thread_id=?", (thread_id,)
                ).rowcount
                == 1
            )

    def close(self) -> None:
        self.db.close()
        self._lock.close()
