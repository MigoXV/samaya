"""Versioned command registry. No arbitrary RPC or shell supplied by the browser."""

import asyncio
import json
import time
from importlib.resources import files

from samaya.composer.catalog import InputCatalog
from samaya.composer.models import model_options, model_rows
from samaya.sessions.models import active_turn

_COMMANDS = json.loads(
    files(__package__).joinpath("command-registry.json").read_text(encoding="utf-8")
)
NATIVE = {
    row["name"]: row["description"]
    for row in _COMMANDS
    if row["kind"] == "native" and "alias" not in row
}
UNAVAILABLE = {
    row["name"]: row["description"] for row in _COMMANDS if row["kind"] == "unavailable"
}
ALIASES = {row["name"]: row["alias"] for row in _COMMANDS if "alias" in row}


def registry():
    return [dict(row) for row in _COMMANDS]


def field(name, label, options=None, value="", kind="text"):
    return {
        "name": name,
        "label": label,
        "options": options,
        "value": value,
        "type": kind,
    }


def choices(rows, key="id", label="name"):
    return [{"value": r[key], "label": r.get(label) or r[key]} for r in rows]


def configured_model(rows, configured, thread_model):
    current_model = configured.get("model") or thread_model
    models = model_options(rows, current_model)
    selected = next((m for m in models if m["model"] == current_model), {})
    return models, {
        "model": current_model,
        "reasoningEffort": configured.get("reasoningEffort")
        or selected.get("defaultEffort"),
        "serviceTier": configured.get("serviceTier")
        or selected.get("defaultServiceTier")
        or "default",
    }


class CommandService:
    def __init__(self, catalog: InputCatalog, actions):
        self.catalog, self.actions = catalog, actions
        self.connection, self.queries = catalog.connection, catalog.queries

    async def pages(self, method, params=None):
        data, cursor = [], None
        while True:
            r = await self.connection.rpc(
                method, {**(params or {}), "cursor": cursor, "limit": 100}
            )
            data.extend(r.get("data", []))
            cursor = r.get("nextCursor")
            if not cursor:
                return data

    async def model_settings(self, tid, refresh=False, thread=None):
        thread = thread or (await self.queries.read(tid, latest_only=True))["thread"]
        configured, rows = await asyncio.gather(
            self.queries.settings(tid, refresh=refresh), model_rows(self.connection)
        )
        models, current = configured_model(rows, configured, thread.get("model"))
        return {
            "models": models,
            "current": current,
            "expectedTurnId": (thread.get("turns") or [{}])[-1].get("id"),
            "active": bool(active_turn(thread)),
            "editable": thread.get("canAcceptDirectInput") is not False,
        }

    async def confirm_model_settings(self, tid, settings, patch, generation, revision):
        rows = await model_rows(self.connection)
        base_model = settings["current"]["model"]
        desired = {"model": patch.get("model", base_model)}
        for key, native in (
            ("reasoningEffort", "effort"),
            ("serviceTier", "serviceTier"),
        ):
            if native in patch:
                desired[key] = patch[native]

        def matches(configured):
            if not desired.keys() <= configured.keys():
                return False
            _, current = configured_model(rows, configured, base_model)
            # Fast and priority are aliases on different daemon/model versions.
            if current["serviceTier"] in ("fast", "priority") and desired.get(
                "serviceTier"
            ) in ("fast", "priority"):
                current["serviceTier"] = desired["serviceTier"]
            return bool(configured["model"]) and all(
                current[key] == value for key, value in desired.items()
            )

        confirmed = await self.queries.wait_model_settings(
            tid, generation, revision, matches
        )
        if generation != self.connection.connection_id:
            return None
        if confirmed is None:
            confirmed = await asyncio.wait_for(
                self.queries.settings(tid, refresh=True, prefer_fresh_cache=False), 0.75
            )
        if generation != self.connection.connection_id or not matches(confirmed):
            return None
        models, current = configured_model(rows, confirmed, base_model)
        return {**settings, "models": models, "current": current}

    async def context(self, tid, command):
        command = ALIASES.get(command, command)
        if command not in NATIVE:
            raise ValueError(UNAVAILABLE.get(command, "此命令没有原生操作"))
        thread = (await self.queries.read(tid, latest_only=True))["thread"]
        if thread.get("historyAvailable") is False:
            return {
                "command": command,
                "fields": [],
                "readOnly": True,
                "available": False,
                "historyNotice": thread["historyNotice"],
                "description": thread["historyNotice"],
                "data": {"goal": None},
            }
        cwd = str(self.catalog.config.directory(thread["cwd"]))
        result = {
            "command": command,
            "fields": [],
            "readOnly": False,
            "description": NATIVE[command],
            "data": None,
        }
        rpc = self.connection.rpc
        model = thread.get("model")
        if command == "plan":
            configured = await self.queries.settings(tid, refresh=True)
            modes = (await rpc("collaborationMode/list", {}))["data"]
            result["planModel"] = configured.get("model") or thread.get("model")
            result["planEffort"] = configured.get("reasoningEffort")
            result["fields"] = [
                field(
                    "value",
                    "协作模式（下一轮）",
                    choices(modes, "mode"),
                    (configured.get("collaborationMode") or {}).get("mode", "default"),
                )
            ]
        elif command in ("model", "reasoning", "fast"):
            settings = await self.model_settings(tid, thread=thread)
            result["modelSettings"] = settings
            models = settings["models"]
            model = settings["current"]["model"]
            current = next((m for m in models if m["model"] == model), None)
            if command == "model":
                result["fields"] = [
                    field(
                        "value",
                        "模型（从下一轮生效）",
                        choices(models, "model", "displayName"),
                        model or "",
                    )
                ]
            elif command == "reasoning":
                if not current:
                    raise ValueError("当前模型不在目录中，无法确定推理强度")
                result["defaultValue"] = current.get("defaultEffort", "")
                result["fields"] = [
                    field(
                        "value",
                        "推理强度（下一轮）",
                        current["effortOptions"],
                        settings["current"]["reasoningEffort"] or "",
                    )
                ]
            elif command == "fast":
                tiers = (current or {}).get("serviceTiers", [])
                if not tiers:
                    raise ValueError("当前模型目录未提供可切换的服务档位")
                result["fields"] = [
                    field(
                        "value",
                        "服务档位（可能改变用量）",
                        [{"value": "default", "label": "标准"}, *choices(tiers)],
                        settings["current"]["serviceTier"],
                    )
                ]
        elif command == "permissions":
            rows = await self.pages("permissionProfile/list", {"cwd": cwd})
            allowed = {r["id"] for r in rows if r.get("allowed")}
            configured = await self.queries.settings(tid, refresh=True)
            profile = (configured.get("activePermissionProfile") or {}).get("id")
            current = (
                "auto-review"
                if profile == ":workspace"
                and configured.get("approvalsReviewer") == "auto_review"
                else profile
            )
            options = []
            for value, profile_id, label in (
                (":read-only", ":read-only", "只读"),
                (":workspace", ":workspace", "默认权限"),
                ("auto-review", ":workspace", "自动帮我审批"),
                (":danger-full-access", ":danger-full-access", "完全访问"),
            ):
                if profile_id in allowed:
                    options.append({"value": value, "label": label})
            options.extend(
                choices(
                    [
                        r
                        for r in rows
                        if r.get("allowed")
                        and r["id"]
                        not in {":read-only", ":workspace", ":danger-full-access"}
                    ],
                    "id",
                    "description",
                )
            )
            result["fields"] = [
                field(
                    "value",
                    "权限配置",
                    options,
                    current or "",
                )
            ]
        elif command == "memories":
            result["fields"] = [
                field(
                    "value",
                    "此会话记忆模式",
                    [
                        {"value": "enabled", "label": "启用"},
                        {"value": "disabled", "label": "禁用"},
                    ],
                )
            ]
        elif command == "rename":
            result["fields"] = [
                field("value", "新名称", value=thread.get("name") or "")
            ]
        elif command == "goal":
            result["data"] = await rpc("thread/goal/get", {"threadId": tid})
            goal = result["data"].get("goal") or {}
            result["fields"] = [
                field(
                    "operation",
                    "目标操作",
                    [
                        {"value": a, "label": b}
                        for a, b in [
                            ("set", "设置／编辑"),
                            ("pause", "暂停"),
                            ("resume", "继续"),
                            ("clear", "清除"),
                        ]
                    ],
                ),
                field("objective", "目标", value=goal.get("objective", "")),
                field("tokenBudget", "Token 预算（可留空）", kind="number"),
            ]
        elif command == "review":
            result["fields"] = [
                field(
                    "target",
                    "审查范围",
                    [
                        {"value": "uncommittedChanges", "label": "未提交改动"},
                        {"value": "baseBranch", "label": "与基础分支比较"},
                        {"value": "commit", "label": "指定提交"},
                    ],
                ),
                field("value", "分支名或提交 ID（按范围填写）"),
            ]
        elif command in ("status", "usage", "ps", "hooks", "plugins", "diff"):
            result["readOnly"] = True
            if command == "status":
                settings = await self.queries.settings(tid, refresh=True)
                try:
                    limits = await rpc("account/rateLimits/read", {})
                    limits_error = None
                except Exception as exc:  # noqa: BLE001 - status remains useful without quota service
                    limits, limits_error = None, str(exc)
                result["data"] = {
                    "threadId": tid,
                    "cwd": cwd,
                    "model": settings.get("model") or thread.get("model"),
                    "reasoningEffort": settings.get("reasoningEffort"),
                    "serviceTier": settings.get("serviceTier"),
                    "tokenUsage": self.actions.store.token_usage(tid),
                    "rateLimits": limits,
                    "rateLimitsError": limits_error,
                    "observedAt": time.time(),
                }
            elif command == "usage":
                result["data"] = await rpc("account/rateLimits/read", {})
            elif command == "ps":
                result["data"] = await self.queries.terminals(tid)
            elif command == "hooks":
                result["data"] = await rpc("hooks/list", {"cwds": [cwd]})
            elif command == "plugins":
                data = await self.catalog.discover(tid)
                result["data"] = {
                    "plugins": sorted(
                        {
                            r["source"]
                            for r in data["references"]
                            if r["source"]
                            not in ("app", "repo", "user", "system", "admin", "local")
                        }
                    ),
                    "notice": "显示当前可发现的插件技能来源；安装与卸载接口仍在开发中。",
                    "errors": data["errors"],
                }
            else:
                result["data"] = await self.diff(cwd)
        elif command == "mcp":
            rows = await self.pages(
                "mcpServerStatus/list", {"detail": "toolsAndAuthOnly"}
            )
            result["data"] = rows
            oauth = [r for r in rows if r.get("authStatus") == "notLoggedIn"]
            result["readOnly"] = not oauth
            if oauth:
                result["fields"] = [
                    field("server", "打开外部授权", choices(oauth, "name"))
                ]
        elif command == "feedback":
            result["fields"] = [
                field("reason", "反馈内容"),
                field("includeLogs", "包含日志（可能含工作内容）", kind="checkbox"),
            ]
            result["description"] = "提交给 OpenAI；仅明确勾选后附带日志"
        elif command in ("compact", "review", "fork", "side", "stop"):
            result["description"] += "；执行前会核对当前轮次"
        result["expectedTurnId"] = (thread.get("turns") or [{}])[-1].get("id")
        result["active"] = bool(active_turn(thread))
        if not result["readOnly"] and thread.get("canAcceptDirectInput") is False:
            raise ValueError("此子任务不接受直接操作，请在所属任务中处理")
        return result

    @staticmethod
    async def diff(cwd):
        async def git(*args):
            proc = await asyncio.create_subprocess_exec(
                "git",
                "-C",
                cwd,
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                out, err = await asyncio.wait_for(proc.communicate(), 10)
            except BaseException:
                proc.kill()
                await proc.wait()
                raise
            if proc.returncode:
                raise ValueError(
                    err.decode(errors="replace")[:500] or "无法读取 Git 差异"
                )
            return out.decode(errors="replace")[:200000]

        return {
            "diff": await git("diff", "--no-ext-diff", "--no-textconv", "HEAD", "--"),
            "untracked": await git("ls-files", "--others", "--exclude-standard"),
            "notice": "工作区差异，不表示所有改动都属于当前任务；长输出最多展示 200 KB。",
        }

    async def execute(self, b):
        tid, cmd = b["threadId"], ALIASES.get(b["command"], b["command"])
        args = b.get("args") or {}
        if not isinstance(args, dict):
            raise ValueError("无效命令参数")  # noqa: TRY004 - definite operation rejection
        context = await self.context(tid, cmd)
        if context.get("available") is False:
            raise ValueError(context["historyNotice"])
        if context["readOnly"]:
            raise ValueError("只读命令不需要执行")
        # These settings affect subsequent turns, so a new turn doesn't stale
        # the selection. Keep model/capability checks below for real conflicts.
        if (
            cmd not in ("model", "reasoning", "fast", "permissions")
            and b.get("expectedTurnId") != context["expectedTurnId"]
        ):
            raise ValueError("轮次已变化，请重新打开命令")
        settings = context.get("modelSettings")
        if (
            settings
            and "expectedModel" in b
            and b["expectedModel"] != settings["current"]["model"]
        ):
            raise ValueError("模型已被其他客户端改变，请重新读取设置")
        for f in context["fields"]:
            if f["options"] is not None and args.get(f["name"]) not in {
                x["value"] for x in f["options"]
            }:
                raise ValueError("选项已变化，请重新选择")
        rpc = self.connection.rpc
        if cmd in ("compact", "review", "fork", "side") and context["active"]:
            raise ValueError("请等待当前轮次结束；此命令未排队")
        if cmd in ("model", "reasoning", "fast", "plan", "permissions"):
            value = args.get("value")
            patch = {"threadId": tid}
            if cmd == "plan":
                current_mode = context["fields"][0]["value"]
                if "expectedMode" in b and b["expectedMode"] != current_mode:
                    raise ValueError("计划模式已被其他客户端改变，请重新读取设置")
                patch["collaborationMode"] = {
                    "mode": value,
                    "settings": {
                        "model": context["planModel"],
                        "reasoning_effort": context["planEffort"],
                        "developer_instructions": None,
                    },
                }
            elif cmd == "permissions":
                patch.update(
                    {
                        "permissions": ":workspace"
                        if value == "auto-review"
                        else value,
                        "approvalPolicy": "never"
                        if value == ":danger-full-access"
                        else "on-request",
                        "approvalsReviewer": "auto_review"
                        if value == "auto-review"
                        else "user",
                    }
                )
            else:
                patch[
                    {
                        "model": "model",
                        "reasoning": "effort",
                        "fast": "serviceTier",
                        "permissions": "permissions",
                    }[cmd]
                ] = value if cmd == "fast" else None if value == "default" else value
                if cmd == "model":
                    target = next(m for m in settings["models"] if m["model"] == value)
                    efforts = {o["value"] for o in target["effortOptions"]}
                    old = settings["current"]
                    patch["effort"] = (
                        old["reasoningEffort"]
                        if old["reasoningEffort"] in efforts
                        else target["defaultEffort"]
                        if efforts
                        else None
                    )
                    tiers = {t["id"] for t in target["serviceTiers"]}
                    patch["serviceTier"] = (
                        old["serviceTier"]
                        if old["serviceTier"] in tiers
                        or old["serviceTier"] == "default"
                        else "default"
                    )
            generation = self.connection.connection_id if settings else ""
            revision = self.queries.settings_revision if settings else 0
            result = await rpc("thread/settings/update", patch)
            if cmd == "plan":
                try:
                    confirmed = await self.queries.settings(tid, refresh=True)
                    actual = (confirmed.get("collaborationMode") or {}).get(
                        "mode", "default"
                    )
                    return {
                        **result,
                        "mode": actual,
                        "settingsPending": actual != value,
                    }
                except Exception:  # noqa: BLE001 - write acknowledged; do not invite replay
                    return {**result, "settingsPending": True}
            if cmd == "permissions":
                try:
                    confirmed = await self.queries.settings(tid, refresh=True)
                    profile = (confirmed.get("activePermissionProfile") or {}).get("id")
                    return {
                        **result,
                        "settingsPending": profile != patch["permissions"]
                        or confirmed.get("approvalPolicy") != patch["approvalPolicy"]
                        or confirmed.get("approvalsReviewer")
                        != patch["approvalsReviewer"],
                    }
                except Exception:  # noqa: BLE001 - the write may already have succeeded
                    return {**result, "settingsPending": True}
            if cmd in ("model", "reasoning", "fast"):
                try:
                    confirmed = await self.confirm_model_settings(
                        tid, settings, patch, generation, revision
                    )
                    if confirmed is not None:
                        return {**result, "modelSettings": confirmed}
                except Exception:  # noqa: BLE001 - write acknowledged; read failure must not invite replay
                    return {**result, "settingsPending": True}
                return {**result, "settingsPending": True}
            return result
        if cmd == "memories":
            return await rpc(
                "thread/memoryMode/set", {"threadId": tid, "mode": args["value"]}
            )
        if cmd == "rename":
            name = str(args.get("value", "")).strip()
            if not name or len(name) > 200:
                raise ValueError("名称需为 1–200 字")
            return await rpc("thread/name/set", {"threadId": tid, "name": name})
        if cmd == "compact":
            return await rpc("thread/compact/start", {"threadId": tid})
        if cmd in ("fork", "side"):
            r = await rpc(
                "thread/fork",
                {
                    "threadId": tid,
                    "ephemeral": cmd == "side",
                    "excludeTurns": True,
                    **({"deferGoalContinuation": True} if cmd == "fork" else {}),
                },
            )
            self.actions.store.watch(r["thread"]["id"])
            return {"threadId": r["thread"]["id"], "ephemeral": cmd == "side"}
        if cmd == "review":
            target = {"type": args["target"]}
            if target["type"] != "uncommittedChanges":
                if not str(args.get("value", "")).strip():
                    raise ValueError("请填写基础分支或提交 ID")
                target["branch" if target["type"] == "baseBranch" else "sha"] = args[
                    "value"
                ]
            return await rpc(
                "review/start",
                {"threadId": tid, "target": target, "delivery": "inline"},
            )
        if cmd == "goal":
            op = args["operation"]
            if op == "clear":
                return await rpc("thread/goal/clear", {"threadId": tid})
            params = {"threadId": tid}
            if op == "set":
                objective = str(args.get("objective", "")).strip()
                if not objective:
                    raise ValueError("目标不能为空")
                params["objective"] = objective
                if args.get("tokenBudget") not in (None, ""):
                    budget = int(args["tokenBudget"])
                    if budget <= 0:
                        raise ValueError("预算必须大于零")
                    params["tokenBudget"] = budget
            else:
                params["status"] = "paused" if op == "pause" else "active"
            return await rpc("thread/goal/set", params)
        if cmd == "stop":
            return await rpc("thread/backgroundTerminals/clean", {"threadId": tid})
        if cmd == "mcp":
            return await rpc("mcpServer/oauth/login", {"name": args["server"]})
        if cmd == "feedback":
            reason = str(args.get("reason", "")).strip()
            if not reason:
                raise ValueError("请填写反馈内容")
            return await rpc(
                "feedback/upload",
                {
                    "threadId": tid,
                    "classification": "other",
                    "reason": reason,
                    "includeLogs": args.get("includeLogs") is True,
                },
            )
        raise ValueError("此命令未接入执行")
