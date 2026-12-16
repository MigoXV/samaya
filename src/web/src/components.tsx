import { InlineQuestions } from "./AsyncQuestionQueue";
import { lazy, Suspense, useContext, useEffect, useRef, useState } from "react";
import { CommandOutputReader } from "./command-output";
import { CopyButton } from "./CopyButton";
import { ToolSummary } from "./ToolSummary";
import { UserMessage } from "./UserMessage";
import { api } from "./api";
import type { Item, Pending } from "./types";
import { McpRequest, McpTool } from "./mcp";
import "./decision.css";

const MarkdownContent = lazy(() =>
  import("./MarkdownContent").then((module) => ({
    default: module.MarkdownContent,
  })),
);

function ReplyContent({ text, threadId }: { text: string; threadId?: string }) {
  return (
    <Suspense
      fallback={
        <div className="markdown" style={{ whiteSpace: "pre-wrap" }}>
          {text}
        </div>
      }
    >
      <MarkdownContent text={text} threadId={threadId} />
    </Suspense>
  );
}

export { Modal } from "./Modal";
export function DirectoryPicker({
  value,
  onChange,
  onValidated,
}: {
  value: string;
  onChange: (v: string) => void;
  onValidated?: (v: string) => void;
}) {
  const initialPath = useRef(value);
  const revision = useRef(0);
  const [listing, setListing] = useState<{
    path?: string | null;
    parent?: string;
    data: { name: string; path: string }[];
  }>({ data: [] });
  const [error, setError] = useState("");
  async function browse(path?: string) {
    const request = ++revision.current;
    onValidated?.("");
    try {
      const result = await api<typeof listing>(
        `/directories${path ? `?path=${encodeURIComponent(path)}` : ""}`,
      );
      if (request !== revision.current) return;
      setListing(result);
      setError("");
      if (path) {
        onChange(result.path || path);
        onValidated?.(result.path || path);
      }
    } catch (e) {
      if (request === revision.current) setError(String(e));
    }
  }
  useEffect(() => {
    void api<typeof listing>("/directories")
      .then(setListing)
      .catch((e) => setError(String(e)));
  }, []);
  useEffect(() => {
    const path = initialPath.current;
    if (!path || !onValidated) return;
    const request = revision.current;
    let alive = true;
    void api<{ path: string }>(`/directories?path=${encodeURIComponent(path)}`)
      .then((result) => {
        if (alive && request === revision.current) onValidated(result.path);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [onValidated]);
  return (
    <div className="directory-picker">
      <label>
        服务器目录
        <input
          autoFocus
          value={value}
          onChange={(e) => {
            revision.current++;
            onValidated?.("");
            onChange(e.target.value);
          }}
          placeholder="/workspace/项目目录"
        />
      </label>
      <div className="actions">
        <button type="button" onClick={() => void browse(value)}>
          浏览目录
        </button>
        {listing.parent && (
          <button type="button" onClick={() => void browse(listing.parent)}>
            上一级
          </button>
        )}
      </div>
      {onValidated && <p>输入目录后点击“浏览目录”确认，再创建任务。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="directory-list">
        {listing.data.map((d) => (
          <button
            type="button"
            className="quiet"
            key={d.path}
            onClick={() => void browse(d.path)}
          >
            {d.name}
            <span aria-hidden> ›</span>
          </button>
        ))}
      </div>
    </div>
  );
}
function AgentReply({
  item,
  threadId,
  turnId,
  showAuthor,
  copyText,
}: {
  item: Item;
  threadId?: string;
  turnId?: string;
  showAuthor: boolean;
  copyText?: string;
}) {
  return (
    <section className="message agent-reply">
      {showAuthor && <div className="sr-only">Codex</div>}
      <div className="agent-reply-body">
        {turnId && Array.isArray(item.questions) && item.questions.length ? (
          <InlineQuestions
            itemId={item.id}
            turnId={turnId}
            questions={item.questions}
            text={item.text || ""}
          >
            {(text) => <ReplyContent text={text} threadId={threadId} />}
          </InlineQuestions>
        ) : (
          <ReplyContent text={item.text || ""} threadId={threadId} />
        )}
        {copyText !== undefined && (
          <div className="response-actions">
            <CopyButton label="复制本轮回复" getText={() => copyText} />
          </div>
        )}
      </div>
    </section>
  );
}

export function ItemView({
  item,
  threadId,
  turnId,
  progress,
  showAgentAuthor = true,
  agentCopyText,
}: {
  item: Item;
  threadId?: string;
  turnId?: string;
  progress?: string;
  showAgentAuthor?: boolean;
  agentCopyText?: string;
}) {
  if (item.type === "mcpToolCall")
    return <McpTool item={item} progress={progress} />;
  if (item.type === "userMessage") return <UserMessage item={item} />;
  if (item.type === "agentMessage")
    return (
      <AgentReply
        item={item}
        threadId={threadId}
        turnId={turnId}
        showAuthor={showAgentAuthor}
        copyText={agentCopyText}
      />
    );
  if (item.type === "reasoning") return null;
  if (item.type === "commandExecution")
    return <CommandRecord item={item} threadId={threadId} turnId={turnId} />;
  if (item.type === "fileChange")
    return (
      <details className="tool">
        <summary>代码变更 · {item.changes?.length || 0} 个文件</summary>
        {item.changes?.map((c) => (
          <div key={c.path}>
            <p>{c.path}</p>
            <pre tabIndex={0}>{c.diff || "服务端未提供结构化差异"}</pre>
          </div>
        ))}
      </details>
    );
  if (item.type === "plan")
    return (
      <details className="tool execution-plan" open>
        <summary>执行计划</summary>
        <ReplyContent text={item.text || ""} threadId={threadId} />
      </details>
    );
  if (/collab|agent/i.test(item.type))
    return (
      <details className="tool">
        <summary>子智能体 · {String(item.status || "执行事件")}</summary>
        <p>
          {String(item.prompt || item.tool || "在详情面板查看关联会话与输出")}
        </p>
      </details>
    );
  return (
    <details className="tool">
      <summary>
        {(
          {
            webSearch: "网页搜索",
            mcpToolCall: "外部工具",
            contextCompaction: "上下文整理",
            imageView: "查看图片",
          } as Record<string, string>
        )[item.type] || "工具活动"}{" "}
        · {item.status || item.type}
      </summary>
      <div className="prose">
        {String(
          item.text || item.query || item.tool || "此事件没有可显示的文本内容",
        )}
      </div>
    </details>
  );
}
export function RequestForm({
  request,
  busy,
  attentionActive = true,
  respond,
}: {
  request: Pending;
  busy: boolean;
  attentionActive?: boolean;
  respond: (response: Record<string, unknown>) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  if (request.method === "mcpServer/elicitation/request")
    return <McpRequest request={request} busy={busy} respond={respond} />;
  const questions = request.params.questions;
  const permissions = request.method === "item/permissions/requestApproval";
  const decisions = request.params.availableDecisions ?? ["accept", "decline"];
  const decisionLabel = (decision: string | Record<string, unknown>) => {
    if (typeof decision === "string")
      return (
        {
          accept: "允许本次",
          acceptForSession: "允许本会话",
          decline: "拒绝",
          cancel: "取消本次操作",
        } as Record<string, string>
      )[decision];
    if ("acceptWithExecpolicyAmendment" in decision)
      return "允许并记住此命令规则";
    if ("applyNetworkPolicyAmendment" in decision) return "应用此网络授权规则";
    return undefined;
  };
  const supported =
    permissions ||
    [
      "item/tool/requestUserInput",
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
    ].includes(request.method);
  return (
    <section
      className={
        questions
          ? `decision-request task-activity task-waiting ${
              attentionActive && !busy && !request.responseState
                ? "task-attention-live"
                : ""
            }`
          : "request-panel"
      }
      aria-label={
        questions?.map((q) => q.question).join("；") || "等待你的输入"
      }
    >
      {!questions && <h3>等待审批</h3>}
      {request.params.reason && <p>{request.params.reason}</p>}
      {request.params.command && <pre>{request.params.command}</pre>}
      {request.params.networkApprovalContext && (
        <pre>
          {JSON.stringify(request.params.networkApprovalContext, null, 2)}
        </pre>
      )}
      {request.params.grantRoot && (
        <p>文件授权范围：{request.params.grantRoot}</p>
      )}
      {request.params.cwd && <p className="muted">{request.params.cwd}</p>}
      {questions ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            respond({
              answers: Object.fromEntries(
                questions.map((q) => [
                  q.id,
                  { answers: [answers[q.id] || ""] },
                ]),
              ),
            });
          }}
        >
          {questions.map((q) => (
            <fieldset key={q.id} disabled={busy}>
              <legend>{q.question}</legend>
              {q.options?.map((o) => (
                <label className="decision-option" key={o.label}>
                  <input
                    type="radio"
                    name={q.id}
                    checked={answers[q.id] === o.label}
                    onChange={() => setAnswers({ ...answers, [q.id]: o.label })}
                  />
                  <img
                    src={
                      answers[q.id] === o.label
                        ? "/figma/decision-check.svg"
                        : "/figma/decision-circle.svg"
                    }
                    alt=""
                  />
                  <span>
                    <span className="decision-label">{o.label}</span>
                    <small>{o.description}</small>
                  </span>
                </label>
              ))}
              <details
                className="decision-custom"
                open={!q.options?.length || q.isSecret}
              >
                <summary>其他回答</summary>
                <label>
                  你的回答
                  <input
                    type={q.isSecret ? "password" : "text"}
                    value={answers[q.id] || ""}
                    onChange={(e) =>
                      setAnswers({ ...answers, [q.id]: e.target.value })
                    }
                    required={!answers[q.id]}
                  />
                </label>
              </details>
            </fieldset>
          ))}
          <button
            className="decision-confirm"
            disabled={busy || questions.some((q) => !answers[q.id]?.trim())}
          >
            确认 →
          </button>
        </form>
      ) : supported ? (
        <>
          <p>
            {permissions
              ? "申请本轮额外权限。请展开核对具体范围。"
              : "允许后会执行上述操作。此决定仅针对当前请求。"}
          </p>
          {permissions && (
            <details>
              <summary>查看申请的权限范围</summary>
              <pre>{JSON.stringify(request.params.permissions, null, 2)}</pre>
            </details>
          )}
          {permissions ? (
            <div className="actions">
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  respond({
                    permissions: request.params.permissions,
                    scope: "turn",
                  })
                }
              >
                允许本次
              </button>
              <button
                disabled={busy}
                onClick={() => respond({ permissions: {}, scope: "turn" })}
              >
                拒绝
              </button>
            </div>
          ) : (
            <div className="approval-options">
              {decisions.map((decision, index) => {
                const label = decisionLabel(decision);
                if (!label) return null;
                return (
                  <div key={index}>
                    {typeof decision !== "string" && (
                      <details>
                        <summary>查看授权规则</summary>
                        <pre>{JSON.stringify(decision, null, 2)}</pre>
                      </details>
                    )}
                    <button
                      className={decision === "accept" ? "primary" : undefined}
                      disabled={busy}
                      onClick={() => respond({ decision })}
                    >
                      {label}
                    </button>
                  </div>
                );
              })}
              {!decisions.some(decisionLabel) && (
                <p role="status">
                  服务端没有提供当前可用的授权选项，请核对请求状态。
                </p>
              )}
            </div>
          )}
        </>
      ) : (
        <p>
          该请求类型尚未适配（{request.method}）。请在 Codex
          客户端处理，或停止当前轮次。
        </p>
      )}
    </section>
  );
}

function DeferredOutput({
  threadId,
  turnId,
  itemId,
}: {
  threadId: string;
  turnId: string;
  itemId: string;
}) {
  const read = useContext(CommandOutputReader);
  const [output, setOutput] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!read) return;
    let active = true;
    const path =
      "/threads/" +
      encodeURIComponent(threadId) +
      "/turns/" +
      encodeURIComponent(turnId) +
      "/command-output?itemId=" +
      encodeURIComponent(itemId);
    void read(path).then(
      (text) => {
        if (active) setOutput(text);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [read, threadId, turnId, itemId, attempt]);
  if (failed)
    return (
      <div role="alert">
        命令输出暂时无法读取{" "}
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            retry((n) => n + 1);
          }}
        >
          重新读取
        </button>
      </div>
    );
  return output === undefined ? (
    <span role="status">正在读取命令输出…</span>
  ) : (
    <pre tabIndex={0} aria-label="命令输出">
      {output}
    </pre>
  );
}

function CommandRecord({
  item,
  threadId,
  turnId,
}: {
  item: Item;
  threadId?: string;
  turnId?: string;
}) {
  const key = "samaya.tool." + item.id;
  const [open, setOpen] = useState(
    () =>
      sessionStorage.getItem(key) === "open" ||
      (item.source === "userShell" && sessionStorage.getItem(key) !== "closed"),
  );
  return (
    <details
      className="tool command-record"
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        setOpen(next);
        sessionStorage.setItem(key, next ? "open" : "closed");
      }}
    >
      <summary>
        <ToolSummary
          item={item}
          label={item.command?.replace(/\s+/g, " ").trim() || "命令执行"}
        />
      </summary>
      <div className="tool-output">
        <pre tabIndex={0} className="command-source" aria-label="完整命令">
          {item.command || "服务端未提供命令"}
        </pre>
        {item.cwd && <p className="muted">启动目录：{item.cwd}</p>}
        {item.samayaOutputDeferred && threadId && turnId ? (
          open && (
            <DeferredOutput
              key={item.id}
              itemId={item.id}
              threadId={threadId}
              turnId={turnId}
            />
          )
        ) : (
          <pre tabIndex={0} aria-label="命令输出">
            {item.aggregatedOutput || "尚无可用输出"}
          </pre>
        )}
      </div>
    </details>
  );
}
