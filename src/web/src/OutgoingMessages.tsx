import { LoaderCircle } from "lucide-react";
import { useLayoutEffect } from "react";
import { pendingOperations } from "./api";
import { recoverInputs, useInputDeliveries } from "./input-delivery";
import { UserMessage } from "./UserMessage";

export function OutgoingMessages({ tid }: { tid: string }) {
  const rows = useInputDeliveries(tid);
  useLayoutEffect(() => recoverInputs(tid, pendingOperations()), [tid]);
  return rows.map(
    ({ operationId, text, state, draft, attachmentCount, error }) => (
      <div
        className="outgoing-message"
        key={operationId}
        data-outgoing={operationId}
      >
        <UserMessage
          item={{
            id: operationId,
            type: "userMessage",
            text,
            content: draft?.images.map(({ url }) => ({ type: "image", url })),
          }}
          localFiles={draft?.files ?? []}
        />
        {!draft && attachmentCount > 0 && (
          <p className="muted">{attachmentCount} 个附件</p>
        )}
        {(state === "sending" || state === "pending") && (
          <div role="status" className="outgoing-progress">
            <LoaderCircle size={16} aria-hidden="true" />
            <span className="sr-only">
              {state === "sending" ? "发送中" : "等待接收"}
            </span>
          </div>
        )}
        {(state === "failed" || state === "uncertain") && (
          <div className="outgoing-problem" role={error ? "alert" : "status"}>
            <span>{error || "发送结果待核对"}</span>
            <button
              className="quiet"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent("samaya:review-input", {
                    detail: { threadId: tid, operationId, state },
                  }),
                )
              }
            >
              {error ? "恢复编辑" : "查看回执"}
            </button>
          </div>
        )}
      </div>
    ),
  );
}
