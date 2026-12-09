"""Native thread identity and turn helpers shared by session consumers."""

HISTORY_UNAVAILABLE = "历史暂时不可用，将自动重试；会话及已有消息已保留。"


def is_guardian_thread(thread: dict) -> bool:
    source = thread.get("source")
    agent = source.get("subAgent") if isinstance(source, dict) else None
    return isinstance(agent, dict) and agent.get("other") == "guardian"


def parent_id(thread: dict) -> str | None:
    source = thread.get("source")
    spawn = (
        source.get("subAgent", {}).get("thread_spawn", {})
        if isinstance(source, dict)
        else {}
    )
    return thread.get("parentThreadId") or spawn.get("parent_thread_id")


def normalize(thread: dict) -> dict:
    thread["parentThreadId"] = parent_id(thread)
    return thread


def active_turn(thread: dict) -> dict | None:
    return next(
        (
            t
            for t in reversed(thread.get("turns", []))
            if t.get("status") == "inProgress"
        ),
        None,
    )
